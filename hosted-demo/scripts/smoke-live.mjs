import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { AccountAddress } from '@concordium/web-sdk';
import { ConvexHttpClient } from 'convex/browser';
import { makeFunctionReference } from 'convex/server';
import { compactVerify } from 'jose';

const localConvex = 'http://127.0.0.1:3210';
const localSupplier = 'http://127.0.0.1:3211';
const chainId = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const usage = 'Usage: node scripts/smoke-live.mjs [CONVEX_URL [TOKEN_ID [SUPPLIER_ORIGIN]]]';

const api = {
  createSession: makeFunctionReference('sessions:createSession'),
  getSession: makeFunctionReference('sessions:getSession'),
  startWatch: makeFunctionReference('monitor:startWatch'),
  enqueue: makeFunctionReference('monitor:enqueue'),
  approve: makeFunctionReference('monitor:approve'),
  dispatch: makeFunctionReference('monitor:dispatch'),
};

async function waitForReady(readSession) {
  const deadline = Date.now() + 120_000;
  let lastStatus;
  do {
    const { session } = await readSession();
    lastStatus = session.watchError ?? session.status;
    if (session.status === 'ready') return session;
    await setTimeout(1_000);
  } while (Date.now() < deadline);
  throw new Error(`No eligible finalized authority after two minutes. Last watch status was ${lastStatus}.`);
}

async function assertSupplierReceipt(delivery, authority, expected, dispatchStartedAt) {
  assert.equal(typeof delivery.receipt, 'string', 'Released ticket is missing its signed receipt');
  assert.ok(Buffer.byteLength(delivery.receipt) <= 8 * 1024, 'Supplier receipt exceeds 8 KiB');
  const key = await crypto.subtle.importKey('raw', Buffer.from(authority.authorityKey, 'hex'), 'Ed25519', false, ['verify']);
  const { payload, protectedHeader } = await compactVerify(delivery.receipt, key, { algorithms: ['Ed25519'] });
  assert.deepEqual(protectedHeader, { alg: 'Ed25519', typ: 'daleel-supplier-receipt+jws' });
  const receipt = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload));
  assert.deepEqual(Object.keys(receipt).sort(), ['challenge', 'envelopeSha256', 'receiptId', 'version']);
  assert.equal(receipt.version, 1);
  assert.match(receipt.receiptId, /^[A-Za-z0-9._:-]{1,128}$/);
  assert.equal(receipt.receiptId, delivery.receiptId);
  // The public queue hides the original envelope. Its digest is verified against the envelope by the relay.
  assert.match(receipt.envelopeSha256, /^[a-f0-9]{64}$/);
  const { challengeId, expiresAt, ...scope } = receipt.challenge;
  assert.match(challengeId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  assert.ok(Number.isSafeInteger(expiresAt) && expiresAt > dispatchStartedAt && expiresAt <= Date.now() + 60_000);
  assert.deepEqual(scope, {
    tenantId: 'daleel-judging', routeId: 'support-triage', action: 'triage', chainId,
    requestId: delivery._id, tokenId: expected.tokenId, origin: expected.origin,
    owner: authority.authorityOwner, custodyEpoch: authority.custodyEpoch, bindingRevision: authority.bindingRevision,
  });
}

async function smoke(convexUrl, tokenId, origin) {
  assert.match(tokenId, /^(0|[1-9]\d{0,19})$/, 'Expected a numeric Concordium Testnet token ID');
  assert.ok(BigInt(tokenId) <= 0xffffffffffffffffn, 'Testnet token ID exceeds uint64');
  const supplier = new URL(origin);
  assert.ok(supplier.origin === origin && (supplier.protocol === 'https:' ||
    (convexUrl === localConvex && origin === localSupplier)), 'Expected a canonical HTTPS supplier origin');

  const client = new ConvexHttpClient(convexUrl);
  const newSecret = () => randomBytes(32).toString('base64url');
  const secret = newSecret();
  const reviewerSecret = newSecret();
  const dispatcherSecret = newSecret();
  const { sessionId } = await client.mutation(api.createSession, { secret, reviewerSecret, dispatcherSecret });
  const context = { sessionId, secret };
  const readSession = async () => {
    const result = await client.query(api.getSession, context);
    assert.ok(result, 'Convex session was not found');
    return result;
  };

  await client.action(api.startWatch, { ...context, tokenId });
  const authority = await waitForReady(readSession);
  assert.equal(authority.tokenId, tokenId);
  assert.equal(authority.active, true);
  AccountAddress.fromBase58(authority.authorityOwner);
  assert.match(authority.authorityKey, /^[a-f0-9]{64}$/);
  assert.match(authority.blockHash, /^[a-f0-9]{64}$/);
  assert.match(authority.blockHeight, /^(0|[1-9]\d*)$/);
  assert.ok(authority.custodyEpoch && authority.bindingRevision && authority.checkpoint > 0);
  assert.ok(Date.now() - authority.blockTimeMs <= 90_000, 'Finalized observation is stale');
  console.log(`Observed active Testnet token ${tokenId}, owner ${authority.authorityOwner}, finalized block ${authority.blockHeight}.`);

  const { queueId } = await client.action(api.enqueue, {
    ...context, subject: 'Smoke ticket: duplicate invoice', body: 'Synthetic ticket. Verify the duplicate billing charge.',
  });
  const { queueId: heldId } = await client.action(api.enqueue, {
    ...context, subject: 'Smoke ticket: stays queued', body: 'Synthetic ticket. This one must not be sent.',
  });
  const release = { ...context, checkpoint: authority.checkpoint, origin };
  await assert.rejects(
    client.action(api.dispatch, { ...release, queueId, roleSecret: dispatcherSecret }),
    /Release is on hold until the latest finalized authority is approved/,
  );
  await assert.rejects(
    client.action(api.approve, { ...release, roleSecret: dispatcherSecret }), /Reviewer credentials are invalid/,
  );
  await client.action(api.approve, { ...release, roleSecret: reviewerSecret });
  await assert.rejects(
    client.action(api.dispatch, { ...release, queueId, roleSecret: reviewerSecret }), /Dispatcher credentials are invalid/,
  );
  const approved = await readSession();
  assert.equal(approved.session.approvedCheckpoint, authority.checkpoint);
  assert.equal(approved.session.approvedOrigin, origin);
  assert.equal(approved.queue.length, 2);
  assert.ok(approved.queue.every(({ status }) => status === 'queued'), 'Denied actions must leave both tickets queued');

  const dispatchStartedAt = Date.now();
  await client.action(api.dispatch, { ...release, queueId, roleSecret: dispatcherSecret });
  const { queue } = await readSession();
  const delivered = queue.find(({ _id }) => _id === queueId);
  const held = queue.find(({ _id }) => _id === heldId);
  assert.equal(delivered?.status, 'released', `Dispatch ended as ${delivered?.status}: ${delivered?.error ?? 'no error reported'}`);
  assert.equal(held?.status, 'queued');
  assert.equal(held.receipt, undefined);
  await assertSupplierReceipt(delivered, authority, { tokenId, origin }, dispatchStartedAt);
  console.log(`Verified receipt ${delivered.receiptId}. The second synthetic ticket remains queued.`);
}

const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log(usage);
} else {
  const [convexUrl = localConvex, tokenId = '2045', origin = convexUrl === localConvex ? localSupplier : undefined] = args;
  try {
    if (!origin || args.length > 3) throw new Error(usage);
    await smoke(convexUrl, tokenId, origin);
  } catch (error) {
    console.error(`Live smoke failed. ${error.message}`);
    process.exitCode = 1;
  }
}
