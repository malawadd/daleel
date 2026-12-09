import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';
import { AccountAddress } from '@concordium/web-sdk';
import { ConvexHttpClient } from 'convex/browser';
import { makeFunctionReference } from 'convex/server';
import { compactVerify } from 'jose';

const usage = 'Usage: node scripts/smoke-handover.mjs --execute-testnet [CONVEX_URL [SUPPLIER_ORIGIN [REHEARSAL_SESSION [TOKEN_ID]]]]';
const chainId = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const project = fileURLToPath(new URL('../../', import.meta.url));
const exec = promisify(execFile);
const ref = (name) => makeFunctionReference(name);

function sameAccount(a, b) {
  return AccountAddress.isAlias(AccountAddress.fromBase58(a), AccountAddress.fromBase58(b));
}

async function rehearsal(command, name, tokenId) {
  const { stdout } = await exec(process.execPath, ['scripts/testnet-rehearsal.mjs', command, '--session', name], { cwd: project });
  const journal = JSON.parse(stdout.slice(stdout.indexOf('{')));
  assert.equal(journal.network, 'testnet');
  assert.equal(journal.chainId, chainId);
  assert.equal(journal.tokenId, tokenId);
  if (command !== 'show') {
    const transaction = journal.transactions[command];
    assert.match(transaction.transactionHash, /^[a-f0-9]{64}$/);
    assert.match(transaction.blockHash, /^[a-f0-9]{64}$/);
    console.log(`Finalized ${command} ${transaction.transactionHash} in block ${transaction.blockHash}.`);
  }
  return journal;
}

async function waitFor(read, label, accepts) {
  const deadline = Date.now() + 85_000;
  let last;
  do {
    const workspace = await read();
    const { session } = workspace;
    if (accepts(session)) return workspace;
    last = session.watchError ?? `${session.status} at ${session.blockHeight ?? 'no block'}`;
    await setTimeout(1_250);
  } while (Date.now() < deadline);
  throw new Error(`Watcher did not observe ${label}. Last status was ${last}.`);
}

function assertQueued(queue) {
  assert.equal(queue.length, 2);
  assert.ok(queue.every(({ status, receipt }) => status === 'queued' && !receipt), 'Expected both tickets to remain queued');
}

async function verifyReceipt(job, binding, tokenId, origin, sentAt) {
  assert.equal(job?.status, 'released', `Expected a release but received ${job?.status}: ${job?.error ?? 'no error reported'}`);
  const key = await crypto.subtle.importKey('raw', Buffer.from(binding.authorityKey, 'hex'), 'Ed25519', false, ['verify']);
  const { payload, protectedHeader } = await compactVerify(job.receipt, key, { algorithms: ['Ed25519'] });
  assert.deepEqual(protectedHeader, { alg: 'Ed25519', typ: 'daleel-supplier-receipt+jws' });
  const receipt = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload));
  assert.deepEqual(Object.keys(receipt).sort(), ['challenge', 'envelopeSha256', 'receiptId', 'version']);
  assert.equal(receipt.version, 1);
  assert.equal(receipt.receiptId, job.receiptId);
  assert.match(receipt.receiptId, /^[A-Za-z0-9._:-]{1,128}$/);
  assert.match(receipt.envelopeSha256, /^[a-f0-9]{64}$/);
  const { challengeId, expiresAt, ...scope } = receipt.challenge;
  assert.match(challengeId, /^[0-9a-f-]{36}$/);
  assert.ok(Number.isSafeInteger(expiresAt) && expiresAt > sentAt && expiresAt <= Date.now() + 60_000);
  assert.deepEqual(scope, {
    tenantId: 'daleel-judging', routeId: 'support-triage', action: 'triage', chainId,
    requestId: job._id, tokenId, origin, owner: binding.authorityOwner,
    custodyEpoch: binding.custodyEpoch, bindingRevision: binding.bindingRevision,
  });
}

async function smoke(convexUrl, origin, name, tokenId) {
  for (const value of [convexUrl, origin]) {
    const url = new URL(value);
    assert.ok(url.protocol === 'https:' && url.origin === value, 'Supply canonical HTTPS origins');
  }
  const fixture = await rehearsal('show', name, tokenId);
  assert.ok(!fixture.transactions.transfer && !fixture.transactions.rebind, 'Use a fresh disposable rehearsal session');
  const { outgoing, successor } = fixture.operators;
  assert.ok(!sameAccount(outgoing.owner, successor.owner));
  assert.notEqual(outgoing.keyHex, successor.keyHex);

  const client = new ConvexHttpClient(convexUrl);
  const secret = randomBytes(32).toString('base64url');
  const reviewerSecret = randomBytes(32).toString('base64url');
  const dispatcherSecret = randomBytes(32).toString('base64url');
  const { sessionId } = await client.mutation(ref('sessions:createSession'), { secret, reviewerSecret, dispatcherSecret });
  const context = { sessionId, secret };
  const read = async () => {
    const value = await client.query(ref('sessions:getSession'), context);
    assert.ok(value, 'Acceptance workspace was not found');
    return value;
  };
  const approve = (checkpoint) => client.action(ref('monitor:approve'), { ...context, checkpoint, origin, roleSecret: reviewerSecret });
  await client.action(ref('monitor:startWatch'), { ...context, tokenId });
  const { queueId } = await client.action(ref('monitor:enqueue'), {
    ...context, subject: 'Handover smoke: duplicate invoice', body: 'Synthetic support ticket. Check the duplicate billing charge.',
  });
  const { queueId: heldId } = await client.action(ref('monitor:enqueue'), {
    ...context, subject: 'Handover smoke: retained ticket', body: 'Synthetic support ticket retained in the queue.',
  });
  const release = (checkpoint) => client.action(ref('monitor:dispatch'), {
    ...context, queueId, checkpoint, origin, roleSecret: dispatcherSecret,
  });

  const baseline = await waitFor(read, 'the outgoing binding', (state) => state.status === 'ready' &&
    state.authorityOwner && sameAccount(state.authorityOwner, outgoing.owner) && state.authorityKey === outgoing.keyHex);
  assertQueued(baseline.queue);
  await approve(baseline.session.checkpoint);
  const initial = (await read()).session;
  assert.equal(initial.approvedCheckpoint, initial.checkpoint);
  assert.equal(initial.approvedOrigin, origin);
  console.log(`Approved outgoing owner ${initial.authorityOwner} for token ${tokenId} at finalized height ${initial.blockHeight}.`);

  const transfer = await rehearsal('transfer', name, tokenId);
  const transferred = await waitFor(read, 'the finalized transfer and missing runtime binding', (state) =>
    state.status === 'held' && state.authorityOwner && sameAccount(state.authorityOwner, successor.owner) &&
    !state.authorityKey && state.custodyEpoch !== initial.custodyEpoch &&
    state.transactionHash === transfer.transactions.transfer.transactionHash);
  assert.ok(transferred.session.checkpoint > initial.checkpoint);
  await assert.rejects(release(initial.checkpoint), /authority changed/i);
  await assert.rejects(release(transferred.session.checkpoint), /finalized and verified CIS-8 runtime key/i);
  assertQueued((await read()).queue);
  console.log(`Cloud held both tickets after observing successor ${transferred.session.authorityOwner} without an attached key.`);

  const rebind = await rehearsal('rebind', name, tokenId);
  const rebound = await waitFor(read, 'the finalized successor runtime binding', (state) =>
    state.status === 'held' && state.authorityOwner && sameAccount(state.authorityOwner, successor.owner) &&
    state.authorityKey === successor.keyHex && state.transactionHash === rebind.transactions.rebind.transactionHash);
  assert.ok(rebound.session.checkpoint > transferred.session.checkpoint);
  assert.equal(rebound.session.custodyEpoch, transferred.session.custodyEpoch);
  assert.notEqual(rebound.session.bindingRevision, transferred.session.bindingRevision);
  assert.notEqual(rebound.session.approvedCheckpoint, rebound.session.checkpoint);
  await assert.rejects(release(rebound.session.checkpoint), /on hold until the latest finalized authority is approved/i);
  assertQueued((await read()).queue);
  console.log(`Cloud held both tickets for review after the new binding finalized at height ${rebound.session.blockHeight}.`);

  await approve(rebound.session.checkpoint);
  const reviewed = (await read()).session;
  assert.equal(reviewed.approvedCheckpoint, rebound.session.checkpoint);
  assert.equal(reviewed.approvedOrigin, origin);
  const sentAt = Date.now();
  await release(reviewed.checkpoint);
  const { queue } = await read();
  const delivered = queue.find(({ _id }) => _id === queueId);
  const held = queue.find(({ _id }) => _id === heldId);
  assert.equal(held?.status, 'queued');
  assert.equal(held.receipt, undefined);
  await verifyReceipt(delivered, reviewed, tokenId, origin, sentAt);
  console.log(`Verified successor receipt ${delivered.receiptId}. The second ticket remains queued.`);
}

const [execute, convexUrl = 'https://content-quail-353.convex.cloud', origin = 'https://content-quail-353.convex.site',
  name = 'hosted-judging', tokenId = '2063', ...extra] = process.argv.slice(2);
if (execute === '--help') {
  console.log(usage);
} else {
  try {
    if (execute !== '--execute-testnet' || extra.length) throw new Error(usage);
    await smoke(convexUrl, origin, name, tokenId);
  } catch (error) {
    console.error(`Live handover failed. ${error.message}`);
    process.exitCode = 1;
  }
}
