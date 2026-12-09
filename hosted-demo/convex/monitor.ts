"use node";

import { ConvexError, v } from 'convex/values';
import { TESTNET_CHAIN_ID } from '../convex-core/concordium.js';
import { internal } from './_generated/api';
import type { Doc, Id } from './_generated/dataModel';
import { action, internalAction, type ActionCtx } from './_generated/server';
import { liveAuthority, validAgentId, type LiveAuthority } from './chain';
import { deliverLiveJob, probeLiveSupplier, supplierAccessToken, type DeliveryAuthority } from './delivery';
import { decryptBody, encryptBody } from './payload';

const sessionRef = { sessionId: v.id('sessions'), secret: v.string() };
const watchInterval = 20_000;
const routeFields = { chainId: TESTNET_CHAIN_ID, tenantId: 'daleel-judging', routeId: 'support-triage', action: 'triage' };
type WatchSession = Pick<Doc<'sessions'>, '_id' | 'watchRevision' | 'watchExpiresAt' | 'tokenId' | 'active' |
  'authorityOwner' | 'authorityKey' | 'authorityReferenceKey' | 'blockHash' | 'blockHeight' | 'blockTimeMs' |
  'custodyEpoch' | 'bindingRevision' | 'transactionHash'>;

function publicError(message: string): never {
  throw new ConvexError(message);
}

function storedCursor(session: WatchSession): LiveAuthority | undefined {
  if (!session.authorityOwner || session.blockHeight === undefined || !session.blockHash ||
      session.blockTimeMs === undefined || !session.custodyEpoch || !session.bindingRevision) return;
  return {
    checkpoint: { hash: session.blockHash, height: session.blockHeight, timeMs: session.blockTimeMs },
    owner: session.authorityOwner, keyHex: session.authorityKey || null,
    referenceKeyHex: session.authorityReferenceKey === undefined ? undefined : session.authorityReferenceKey || null,
    active: session.active === true, custodyEpoch: session.custodyEpoch, bindingRevision: session.bindingRevision,
    transactionHash: session.transactionHash,
  };
}

async function observe(ctx: ActionCtx, session: WatchSession) {
  if (!session.tokenId || (session.watchExpiresAt ?? 0) <= Date.now()) publicError('Start a new five-minute watch first.');
  const authority = await liveAuthority(session.tokenId, storedCursor(session));
  const update = await ctx.runMutation(internal.sessions.recordObservation, {
    sessionId: session._id, watchRevision: session.watchRevision,
    authorityOwner: authority.owner, authorityKey: authority.keyHex ?? '',
    authorityReferenceKey: authority.referenceKeyHex ?? '', active: authority.active,
    blockHash: authority.checkpoint.hash, blockHeight: authority.checkpoint.height, blockTimeMs: authority.checkpoint.timeMs,
    custodyEpoch: authority.custodyEpoch, bindingRevision: authority.bindingRevision,
    ...(authority.transactionHash ? { transactionHash: authority.transactionHash } : {}), observedAt: Date.now(),
  });
  if (!update) publicError('The finalized checkpoint changed. Refresh and review the current binding.');
  return { authority, checkpoint: update.checkpoint };
}

async function activeSession(ctx: ActionCtx, sessionId: Id<'sessions'>, secret: string) {
  const session = await ctx.runQuery(internal.sessions.getWatch, { sessionId, secret });
  if (!session?.tokenId || (session.watchExpiresAt ?? 0) <= Date.now()) publicError('Start a five-minute Testnet watch first.');
  return { ...session, tokenId: session.tokenId };
}

function resolveOrigin(input: string): string {
  const origin = input.trim() || process.env.DALEEL_STAGING_SUPPLIER_ORIGIN;
  if (!origin) publicError('Choose an approved supplier HTTPS endpoint.');
  try { supplierAccessToken(origin); }
  catch { publicError('This supplier origin is not enrolled in the staging deployment.'); }
  return origin;
}

function readyAuthority(authority: LiveAuthority): DeliveryAuthority {
  if (!authority.active || !authority.keyHex) publicError('Wait for a finalized and verified CIS-8 runtime key.');
  return { ...authority, keyHex: authority.keyHex };
}

export const startWatch = action({
  args: { ...sessionRef, tokenId: v.string() },
  handler: async (ctx, args): Promise<{ watchExpiresAt: number }> => {
    if (!validAgentId(args.tokenId)) publicError('Enter a numeric Concordium Testnet agent ID.');
    const result = await ctx.runMutation(internal.sessions.startWatch, args);
    if (result.started) await ctx.scheduler.runAfter(0, internal.monitor.poll, { sessionId: args.sessionId, watchRevision: result.watchRevision });
    return { watchExpiresAt: result.watchExpiresAt };
  },
});

export const poll = internalAction({
  args: { sessionId: v.id('sessions'), watchRevision: v.number() },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const session = await ctx.runQuery(internal.sessions.getWatch, { sessionId: args.sessionId });
    if (!session || session.watchRevision !== args.watchRevision || (session.watchExpiresAt ?? 0) <= Date.now()) return null;
    try {
      await observe(ctx, session);
    } catch (error) {
      console.warn('Testnet watch:', error instanceof Error ? error.message : 'read failed');
      await ctx.runMutation(internal.sessions.recordWatchError, { ...args, error: 'Testnet authority could not be verified. The queue is held while Daleel retries.' });
    } finally {
      if ((session.watchExpiresAt ?? 0) > Date.now() + watchInterval) await ctx.scheduler.runAfter(watchInterval, internal.monitor.poll, args);
    }
    return null;
  },
});

export const enqueue = action({
  args: { ...sessionRef, subject: v.string(), body: v.string() },
  handler: async (ctx, { body, ...args }): Promise<{ queueId: Id<'queue'> }> => {
    if (!body.trim() || Buffer.byteLength(body, 'utf8') > 4000) publicError('Enter a synthetic ticket body of 1–4,000 bytes.');
    return ctx.runMutation(internal.sessions.enqueue, { ...args, encryptedBody: encryptBody(body, args.sessionId) });
  },
});

export const approve = action({
  args: { ...sessionRef, roleSecret: v.string(), checkpoint: v.number(), origin: v.string() },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const origin = resolveOrigin(args.origin);
    const session = await activeSession(ctx, args.sessionId, args.secret);
    const before = await observe(ctx, session);
    if (before.checkpoint !== args.checkpoint) publicError('Review the updated finalized authority before approving.');
    const route = { ...routeFields, tokenId: session.tokenId, origin };
    try { await probeLiveSupplier(route, readyAuthority(before.authority)); }
    catch { publicError('The supplier could not prove control of the finalized runtime key.'); }
    const after = await observe(ctx, await activeSession(ctx, args.sessionId, args.secret));
    if (after.checkpoint !== before.checkpoint) publicError('The authority changed during the supplier proof. Review it again.');
    await ctx.runMutation(internal.sessions.approve, { ...args, origin });
    return null;
  },
});

export const dispatch = action({
  args: { ...sessionRef, roleSecret: v.string(), queueId: v.id('queue'), checkpoint: v.number(), origin: v.string() },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const origin = resolveOrigin(args.origin);
    const session = await activeSession(ctx, args.sessionId, args.secret);
    const latest = await observe(ctx, session);
    if (latest.checkpoint !== args.checkpoint) publicError('The authority changed. The reviewer must approve the latest binding.');
    readyAuthority(latest.authority);
    const { job } = await ctx.runMutation(internal.sessions.claimRelease, { ...args, origin });
    const receiptRef = { sessionId: args.sessionId, queueId: args.queueId, checkpoint: args.checkpoint };
    let body: string;
    try { body = decryptBody(job.encryptedBody, args.sessionId); }
    catch {
      await ctx.runMutation(internal.sessions.updateReceipt, { ...receiptRef, status: 'failed', error: 'The encrypted ticket could not be opened.' });
      return null;
    }
    const outcome = await deliverLiveJob({
      route: { ...routeFields, tokenId: session.tokenId, origin },
      requestId: args.queueId, job: { subject: job.subject, body },
      readAuthority: async () => {
        const current = await observe(ctx, await activeSession(ctx, args.sessionId, args.secret));
        if (current.checkpoint !== args.checkpoint) publicError('Finalized authority changed during release.');
        return readyAuthority(current.authority);
      },
      recordSendAttempt: (checkpoint, attempt) => ctx.runMutation(internal.sessions.recordSendAttempt, {
        ...receiptRef, blockHeight: checkpoint.height, blockHash: checkpoint.hash, authorityKey: attempt.keyHex,
        envelopeSha256: attempt.envelopeSha256, challengeJson: JSON.stringify(attempt.challenge),
      }),
    });
    await ctx.runMutation(internal.sessions.updateReceipt, outcome.status === 'delivered'
      ? { ...receiptRef, status: 'released', receipt: outcome.signedReceipt, receiptId: outcome.receiptId }
      : { ...receiptRef, status: outcome.status === 'uncertain' ? 'ambiguous' : 'failed', error: outcome.reason });
    return null;
  },
});
