import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, mutation, query } from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";

const WATCH_WINDOW_MS = 5 * 60_000;
const MAX_OBSERVATION_AGE_MS = 45_000;
const RELEASE_TIMEOUT_MS = 60_000;
const QUEUE_BODY_TTL_MS = 24 * 60 * 60_000;
const MAX_QUEUE_LENGTH = 10;
const MAX_NEW_SESSIONS = 30;
const sessionRef = { sessionId: v.id("sessions"), secret: v.string() };
const watchRef = { sessionId: v.id("sessions"), watchRevision: v.number() };
const claimedJobRef = { sessionId: v.id("sessions"), queueId: v.id("queue"), checkpoint: v.number() };

function fail(message: string): never {
  throw new ConvexError(message);
}

async function authorizedSession(
  ctx: QueryCtx | MutationCtx,
  { sessionId, secret }: { sessionId: Id<"sessions">; secret: string },
) {
  const session = await ctx.db.get(sessionId);
  if (!session || session.secret !== secret) fail("Session credentials are invalid.");
  return session;
}

function verifiedObservation(session: Doc<"sessions">, now: number) {
  return session.watchExpiresAt !== undefined && session.watchExpiresAt > now &&
    session.watchVerifiedRevision === session.watchRevision && !session.watchError &&
    session.observedAt !== undefined && now - session.observedAt <= MAX_OBSERVATION_AGE_MS;
}

function sessionStatus(session: Doc<"sessions">, now: number): "idle" | "watching" | "held" | "ready" {
  if (!session.tokenId) return "idle";
  if (session.checkpoint === 0) {
    return session.watchExpiresAt && session.watchExpiresAt > now && !session.watchError ? "watching" : "held";
  }
  if (!verifiedObservation(session, now) || !session.active || !session.authorityKey ||
      (session.checkpoint > 1 && session.approvedCheckpoint !== session.checkpoint)) return "held";
  return "ready";
}

function publicSession(session: Doc<"sessions">, now: number) {
  const {
    secret: _secret,
    reviewerSecret: _reviewerSecret,
    dispatcherSecret: _dispatcherSecret,
    ...details
  } = session;
  return { ...details, status: sessionStatus(session, now) };
}

export const createSession = mutation({
  args: { secret: v.string(), reviewerSecret: v.string(), dispatcherSecret: v.string() },
  handler: async (ctx, args) => {
    const credentials = [args.secret, args.reviewerSecret, args.dispatcherSecret];
    if (new Set(credentials).size !== credentials.length ||
        credentials.some((credential) => !/^[A-Za-z0-9_-]{32,128}$/.test(credential))) {
      fail("Use three independent random session credentials.");
    }
    const recentSessions = await ctx.db.query("sessions")
      .withIndex("by_creation_time", (q) => q.gt("_creationTime", Date.now() - WATCH_WINDOW_MS))
      .take(MAX_NEW_SESSIONS);
    if (recentSessions.length >= MAX_NEW_SESSIONS) fail("The demo is busy. Try opening a session again shortly.");
    const sessionId = await ctx.db.insert("sessions", { ...args, checkpoint: 0, watchRevision: 0 });
    return { sessionId };
  },
});

export const getSession = query({
  args: sessionRef,
  handler: async (ctx, args) => {
    const session = await ctx.db.get(args.sessionId);
    if (!session || session.secret !== args.secret) return null;
    const jobs = await ctx.db.query("queue")
      .withIndex("by_session", (q) => q.eq("sessionId", session._id))
      .order("desc")
      .take(MAX_QUEUE_LENGTH);
    const queue = jobs.map(({ encryptedBody: _encryptedBody, sendAttempt: _sendAttempt, ...job }) => job);
    return { session: publicSession(session, Date.now()), queue };
  },
});

export const enqueue = internalMutation({
  args: { ...sessionRef, subject: v.string(), encryptedBody: v.string() },
  handler: async (ctx, args) => {
    const session = await authorizedSession(ctx, args);
    const subject = args.subject.trim();
    if (!subject || subject.length > 160 || /[\u0000-\u001f\u007f]/.test(subject)) {
      fail("Enter a synthetic ticket subject of 1–160 printable characters.");
    }
    if (!/^[A-Za-z0-9_-]{39,12000}$/.test(args.encryptedBody)) {
      fail("The encrypted ticket body is missing or too long.");
    }
    const jobs = await ctx.db.query("queue")
      .withIndex("by_session", (q) => q.eq("sessionId", session._id))
      .take(MAX_QUEUE_LENGTH);
    if (jobs.length >= MAX_QUEUE_LENGTH) fail("This demo session has reached its ticket limit.");
    const queueId = await ctx.db.insert("queue", {
      sessionId: session._id, subject, encryptedBody: args.encryptedBody, status: "queued",
    });
    await ctx.scheduler.runAfter(QUEUE_BODY_TTL_MS, internal.sessions.expireQueueBody, { queueId });
    return { queueId };
  },
});

export const expireQueueBody = internalMutation({
  args: { queueId: v.id("queue") },
  returns: v.null(),
  handler: async (ctx, { queueId }) => {
    const job = await ctx.db.get(queueId);
    if (job?.status === "queued") {
      await ctx.db.patch(queueId, {
        status: "failed",
        encryptedBody: undefined,
        error: "The staged ticket expired after 24 hours.",
        finishedAt: Date.now(),
      });
    }
    return null;
  },
});

export const startWatch = internalMutation({
  args: { ...sessionRef, tokenId: v.string() },
  handler: async (ctx, args) => {
    const session = await authorizedSession(ctx, args);
    if (!args.tokenId || args.tokenId.length > 128) fail("The registry token ID is invalid.");
    if (session.tokenId && session.tokenId !== args.tokenId) fail("This session already watches a different token.");
    const now = Date.now();
    if (session.watchExpiresAt !== undefined && session.watchExpiresAt > now) {
      return { watchRevision: session.watchRevision, watchExpiresAt: session.watchExpiresAt, started: false };
    }
    const watchRevision = session.watchRevision + 1;
    const watchExpiresAt = now + WATCH_WINDOW_MS;
    await ctx.db.patch(session._id, { tokenId: args.tokenId, watchRevision, watchExpiresAt, watchError: undefined });
    await ctx.scheduler.runAt(watchExpiresAt, internal.sessions.expireWatch, { sessionId: session._id, watchRevision });
    return { watchRevision, watchExpiresAt, started: true };
  },
});

export const expireWatch = internalMutation({
  args: watchRef,
  returns: v.null(),
  handler: async (ctx, { sessionId, watchRevision }) => {
    const session = await ctx.db.get(sessionId);
    if (session?.watchRevision === watchRevision && session.watchExpiresAt && session.watchExpiresAt <= Date.now()) {
      await ctx.db.patch(session._id, {
        watchVerifiedRevision: undefined,
        watchError: "The five-minute watch has ended.",
      });
    }
    return null;
  },
});

export const getWatch = internalQuery({
  args: { sessionId: v.id("sessions"), secret: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const session = await ctx.db.get(args.sessionId);
    if (!session || (args.secret !== undefined && session.secret !== args.secret)) return null;
    return publicSession(session, Date.now());
  },
});

export const recordObservation = internalMutation({
  args: {
    ...watchRef,
    authorityOwner: v.string(),
    authorityKey: v.string(),
    authorityReferenceKey: v.optional(v.string()),
    blockHeight: v.string(),
    blockHash: v.string(),
    blockTimeMs: v.number(),
    custodyEpoch: v.string(),
    bindingRevision: v.string(),
    active: v.optional(v.boolean()),
    transactionHash: v.optional(v.string()),
    observedAt: v.number(),
  },
  handler: async (ctx, { sessionId, watchRevision, ...observation }) => {
    const session = await ctx.db.get(sessionId);
    if (!session?.watchExpiresAt || session.watchRevision !== watchRevision ||
        Date.now() >= session.watchExpiresAt) return null;
    const {
      blockHeight, blockHash, blockTimeMs, authorityOwner, authorityKey, authorityReferenceKey,
      custodyEpoch, bindingRevision, observedAt,
    } = observation;
    const active = observation.active ?? Boolean(authorityKey);
    if (!/^(0|[1-9][0-9]{0,19})$/.test(blockHeight) || !/^[a-f0-9]{64}$/i.test(blockHash) ||
        !Number.isSafeInteger(blockTimeMs) || blockTimeMs < 0 || !authorityOwner ||
        !custodyEpoch || !bindingRevision ||
        !Number.isSafeInteger(observedAt) || observedAt > Date.now()) {
      fail("The finalized authority observation is invalid.");
    }
    const firstObservation = session.checkpoint === 0;
    const changed = active !== session.active || authorityOwner !== session.authorityOwner || authorityKey !== session.authorityKey ||
      authorityReferenceKey !== session.authorityReferenceKey || custodyEpoch !== session.custodyEpoch ||
      bindingRevision !== session.bindingRevision;
    if (session.blockHeight !== undefined) {
      if (BigInt(blockHeight) < BigInt(session.blockHeight) ||
          (session.observedAt !== undefined && observedAt < session.observedAt)) return null;
      if (blockHeight === session.blockHeight && (blockHash !== session.blockHash || blockTimeMs !== session.blockTimeMs || changed)) {
        await ctx.db.patch(session._id, { watchError: "Finalized authority observations disagree." });
        return null;
      }
    }
    const checkpoint = changed ? session.checkpoint + 1 : session.checkpoint;
    await ctx.db.patch(session._id, {
      ...observation,
      active,
      transactionHash: (changed || !session.transactionHash) ? observation.transactionHash : session.transactionHash,
      checkpoint,
      watchVerifiedRevision: watchRevision,
      watchError: undefined,
    });
    return { checkpoint, changed: changed && !firstObservation };
  },
});

export const recordWatchError = internalMutation({
  args: { ...watchRef, error: v.string() },
  handler: async (ctx, { sessionId, watchRevision, error }) => {
    const session = await ctx.db.get(sessionId);
    if (session?.watchRevision === watchRevision && session.watchExpiresAt && session.watchExpiresAt > Date.now()) {
      await ctx.db.patch(session._id, { watchError: error.slice(0, 240) || "Finalized authority is unavailable." });
    }
  },
});

export const approve = internalMutation({
  args: { ...sessionRef, roleSecret: v.string(), checkpoint: v.number(), origin: v.string() },
  handler: async (ctx, args) => {
    const session = await authorizedSession(ctx, args);
    if (session.reviewerSecret !== args.roleSecret) fail("Reviewer credentials are invalid.");
    if (!verifiedObservation(session, Date.now()) || !session.active || !session.authorityKey ||
        args.checkpoint !== session.checkpoint) {
      fail("Refresh finalized authority before approving this checkpoint.");
    }
    const localTestOrigin = process.env.DALEEL_ALLOW_LOOPBACK_TEST === "1" && args.origin === "http://127.0.0.1:3211";
    const httpsOrigin = args.origin.length <= 255 &&
      /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z](?:[a-z0-9-]*[a-z0-9])?$/.test(args.origin);
    if (!localTestOrigin && !httpsOrigin) {
      fail("Use the configured HTTPS origin for this supplier.");
    }
    if (session.approvedCheckpoint !== session.checkpoint || session.approvedOrigin !== args.origin) {
      await ctx.db.patch(session._id, {
        approvedCheckpoint: session.checkpoint,
        approvedAt: Date.now(),
        approvedOrigin: args.origin,
        approvalRevision: (session.approvalRevision ?? 0) + 1,
      });
    }
    return null;
  },
});

export const claimRelease = internalMutation({
  args: { ...sessionRef, queueId: v.id("queue"), roleSecret: v.string(), checkpoint: v.number(), origin: v.string() },
  handler: async (ctx, args) => {
    const session = await authorizedSession(ctx, args);
    if (session.dispatcherSecret !== args.roleSecret) fail("Dispatcher credentials are invalid.");
    if (sessionStatus(session, Date.now()) !== "ready" || args.checkpoint !== session.checkpoint ||
        session.approvedCheckpoint !== session.checkpoint) {
      fail("Release is on hold until the latest finalized authority is approved.");
    }
    if (session.approvedOrigin !== args.origin) {
      fail("The release origin differs from the approved route.");
    }
    const job = await ctx.db.get(args.queueId);
    if (!job || job.sessionId !== session._id || job.status !== "queued" || !job.encryptedBody ||
        Date.now() - job._creationTime >= QUEUE_BODY_TTL_MS) fail("This ticket is unavailable for release.");
    const inFlight = await ctx.db.query("queue")
      .withIndex("by_session_status", (q) => q.eq("sessionId", session._id).eq("status", "releasing"))
      .first();
    if (inFlight) fail("This session already has a ticket being released.");
    const claimedAt = Date.now();
    const claim = {
      status: "releasing" as const, checkpoint: args.checkpoint, origin: args.origin,
      approvalRevision: session.approvalRevision, claimedAt,
    };
    await ctx.db.patch(job._id, claim);
    await ctx.scheduler.runAfter(RELEASE_TIMEOUT_MS, internal.sessions.expireRelease, {
      sessionId: session._id, queueId: job._id, checkpoint: args.checkpoint,
    });
    return { session: publicSession(session, claimedAt), job: { ...job, ...claim, encryptedBody: job.encryptedBody } };
  },
});

export const recordSendAttempt = internalMutation({
  args: {
    ...claimedJobRef,
    blockHeight: v.string(),
    blockHash: v.string(),
    authorityKey: v.string(),
    envelopeSha256: v.string(),
    challengeJson: v.string(),
  },
  returns: v.boolean(),
  handler: async (ctx, { sessionId, queueId, checkpoint, ...attempt }) => {
    const [session, job] = await Promise.all([ctx.db.get(sessionId), ctx.db.get(queueId)]);
    const now = Date.now();
    if (!session || !job || job.sessionId !== sessionId || job.status !== "releasing" ||
        job.checkpoint !== checkpoint || job.sendAttempt || session.checkpoint !== checkpoint ||
        session.approvedCheckpoint !== checkpoint || session.approvalRevision !== job.approvalRevision ||
        session.approvedOrigin !== job.origin || session.authorityKey !== attempt.authorityKey ||
        sessionStatus(session, now) !== "ready" || job.claimedAt === undefined ||
        now - job.claimedAt >= RELEASE_TIMEOUT_MS) return false;
    if (!/^(0|[1-9][0-9]{0,19})$/.test(attempt.blockHeight) || !/^[a-f0-9]{64}$/i.test(attempt.blockHash) ||
        !session.blockHeight || BigInt(attempt.blockHeight) < BigInt(session.blockHeight) ||
        (attempt.blockHeight === session.blockHeight && attempt.blockHash !== session.blockHash) ||
        !/^[a-f0-9]{64}$/i.test(attempt.envelopeSha256) || !attempt.challengeJson || attempt.challengeJson.length > 8192) {
      return false;
    }
    await ctx.db.patch(queueId, { sendAttempt: { ...attempt, recordedAt: now } });
    return true;
  },
});

export const expireRelease = internalMutation({
  args: claimedJobRef,
  returns: v.null(),
  handler: async (ctx, args) => {
    const job = await ctx.db.get(args.queueId);
    if (job?.sessionId === args.sessionId && job.checkpoint === args.checkpoint && job.status === "releasing") {
      await ctx.db.patch(job._id, {
        status: "ambiguous",
        encryptedBody: undefined,
        finishedAt: Date.now(),
        error: "The release timed out before its signed receipt was recorded.",
      });
    }
    return null;
  },
});

export const updateReceipt = internalMutation({
  args: {
    ...claimedJobRef,
    status: v.union(v.literal("released"), v.literal("ambiguous"), v.literal("failed")),
    receipt: v.optional(v.string()),
    receiptId: v.optional(v.string()),
    error: v.optional(v.string()),
  },
  handler: async (ctx, { sessionId, queueId, checkpoint, status, receipt, receiptId, error }) => {
    const job = await ctx.db.get(queueId);
    if (!job || job.sessionId !== sessionId || job.checkpoint !== checkpoint) return null;
    if (job.status !== "releasing" && !(job.status === "ambiguous" && status === "released")) return null;
    if (status === "released") {
      if (!job.sendAttempt || !receipt || receipt.length > 8192 || !receiptId || !/^[A-Za-z0-9._:-]{1,128}$/.test(receiptId)) {
        fail("A verified signed supplier receipt is required to record this release.");
      }
      await ctx.db.patch(queueId, {
        status, encryptedBody: undefined, receipt, receiptId, error: undefined, finishedAt: Date.now(),
      });
    } else {
      await ctx.db.patch(queueId, {
        status: job.sendAttempt ? "ambiguous" : status,
        encryptedBody: undefined,
        error: error?.slice(0, 240),
        finishedAt: Date.now(),
      });
    }
    return null;
  },
});
