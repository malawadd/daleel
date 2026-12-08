import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fixtureOperatorToken, startDaleelOperations } from '../scripts/operations.mjs';

const routeId = 'support-triage';
const flag = 'DALEEL_OPERATIONS_REQUIRE_VERIFIED_CANARY';

async function setup(t, named = false) {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-canary-'));
  const state = join(directory, 'state');
  const env = { [flag]: '1' };
  let appr = fixtureOperatorToken;
  let rel = fixtureOperatorToken;
  let running;
  t.after(async () => {
    try { await running?.close(); }
    finally {
      assert.equal(dirname(resolve(directory)), root);
      await rm(directory, { recursive: true, force: true });
    }
  });
  if (named) {
    const [admin, dispatcher] = ['admin', 'dispatcher'].map((role) => ({ id: role, role, token: randomBytes(32).toString('base64url') }));
    env.DALEEL_OPERATIONS_OPERATORS_FILE = join(directory, 'operators.json');
    env.DALEEL_OPERATIONS_REQUIRE_DISTINCT_RELEASER = '1';
    await writeFile(env.DALEEL_OPERATIONS_OPERATORS_FILE, JSON.stringify([admin, dispatcher]), { mode: 0o600 });
    appr = admin.token;
    rel = dispatcher.token;
  }
  const restart = async (beforeOpen) => {
    await running?.close();
    beforeOpen?.();
    running = await startDaleelOperations({ directory: state, port: 0, env });
  };
  const request = async (endpoint, token, data) => {
    const response = await fetch(new URL(`/v1/operations/${endpoint}`, running.origin), {
      headers: { authorization: `Bearer ${token}`, ...(data && { 'content-type': 'application/json' }) },
      ...(data && { method: 'POST', body: JSON.stringify(data) }), signal: AbortSignal.timeout(10_000),
    });
    return { status: response.status, data: await response.json() };
  };
  const act = (data, token = appr) => request('action', token, data);
  const release = (jobIds, token = rel) => act({ type: 'release', routeId, jobIds }, token);
  const enqueue = async (requestId) => {
    const { snapshot } = expect(await act({ type: 'enqueue', routeId, requestId,
      subject: 'Example work', payload: { requestId } }), 200);
    return snapshot.jobs.find((job) => job.requestId === requestId).id;
  };
  const snapshot = async () => expect(await request('snapshot', rel), 200);
  const approve = async (reviewId) => {
    const value = expect(await act({ type: 'approve', routeId, reviewId, note: 'Reviewed the attached supplier key.' }), 200);
    return value.snapshot.routes[0];
  };
  const rebound = async () => {
    expect(await act({ type: 'fixture-advance' }), 200);
    const { snapshot } = expect(await act({ type: 'fixture-advance' }), 200);
    return approve(snapshot.routes[0].review.id);
  };
  await restart();
  return { act, approve, appr, enqueue, rebound, rel, release, restart, snapshot, state, fixture: () => running.fixture };
}

function expect({ status, data }, expected, code) {
  assert.equal(status, expected, JSON.stringify(data));
  if (code) assert.equal(data.error, code);
  return data;
}

test('one named canary claims the successor approval and a signed receipt opens only explicit future releases', async (t) => {
  const app = await setup(t, true);
  const oldOne = await app.enqueue('original-one');
  const oldTwo = await app.enqueue('original-two');
  const { snapshot: originals } = expect(await app.release([oldOne, oldTwo]), 200);
  assert.equal(originals.routes[0].successorCanary, undefined);
  assert.equal(originals.jobs.filter(({ status }) => status === 'delivered').length, 2);

  const a = await app.enqueue('canary-one');
  const b = await app.enqueue('successor-deferred-one');
  const c = await app.enqueue('successor-deferred-two');
  const approved = await app.rebound();
  const approvalEventId = approved.successorCanary.approvalEventId;
  assert.deepEqual(approved.successorCanary, { approvalEventId, phase: 'awaiting_selection' });
  expect(await app.release([a, b]), 409, 'CANARY_SELECTION_REQUIRED');
  expect(await app.release([a], app.appr), 403, 'SECOND_OPERATOR_REQUIRED');

  const paths = [];
  const originalFetch = globalThis.fetch;
  let receivedProof;
  let finishProof;
  const entered = new Promise((resolve) => { receivedProof = resolve; });
  const resume = new Promise((resolve) => { finishProof = resolve; });
  const mock = t.mock.method(globalThis, 'fetch', async (input, options) => {
    const target = new URL(input);
    const response = await originalFetch(input, options);
    if (target.origin === app.fixture().origin) {
      paths.push(target.pathname);
      if (target.pathname === '/daleel/v1/proof') {
        receivedProof();
        await resume;
      }
    }
    return response;
  });
  const chain = app.fixture().chain;
  const read = chain.read;
  let readCount = 0;
  let bothReading;
  const readsRacing = new Promise((resolve) => { bothReading = resolve; });
  const reads = t.mock.method(chain, 'read', async (...parameters) => {
    if (++readCount <= 2) {
      if (readCount === 2) bothReading();
      await readsRacing;
    }
    return read(...parameters);
  });
  const attempts = [app.release([a]), app.release([a])];
  const pending = Promise.all(attempts);
  try {
    await Promise.race([entered, pending.then(() => { throw new Error('Canary did not reach the supplier proof.'); })]);
    expect(await Promise.race(attempts), 409, 'CANARY_CLAIM_UNAVAILABLE');
    assert.deepEqual((await app.snapshot()).routes[0].successorCanary, { approvalEventId, phase: 'dispatching', jobId: a });
    expect(await app.release([a]), 409, 'CANARY_IN_PROGRESS');
    expect(await app.release([b]), 409, 'CANARY_IN_PROGRESS');
    assert.deepEqual(paths, ['/daleel/v1/proof']);
  } finally { finishProof(); }
  const { snapshot: verified } = expect((await pending).find(({ status }) => status === 200), 200);
  reads.mock.restore();
  mock.mock.restore();
  assert.deepEqual(paths, ['/daleel/v1/proof', '/daleel/v1/jobs']);
  assert.deepEqual(verified.routes[0].successorCanary, { approvalEventId, phase: 'verified', jobId: a });
  assert.deepEqual(verified.jobs.filter(({ id }) => id === b || id === c).map(({ status }) => status), ['held', 'held']);
  assert.equal(verified.jobs.find(({ id }) => id === a).result.receiptSource, 'supplier_signature');
  await app.restart();
  assert.deepEqual((await app.snapshot()).routes[0].successorCanary, verified.routes[0].successorCanary);
  const { snapshot: released } = expect(await app.release([b, c]), 200);
  assert.equal(released.jobs.filter(({ status }) => status === 'delivered').length, 5);

  // Renewal of the same binding creates a different persisted approval and cannot borrow the earlier receipt.
  const clock = t.mock.method(Date, 'now', () => approved.policy.reviewedApproval.expiresAt + 1_000);
  try {
    await app.restart();
    const review = expect(await app.act({ type: 'observe', routeId }), 200).snapshot.routes[0].review;
    assert.equal(review.reason, 'REVIEW_APPROVAL_EXPIRED');
    const renewed = (await app.approve(review.id)).successorCanary;
    assert.equal(renewed.phase, 'awaiting_selection');
    assert.notEqual(renewed.approvalEventId, approvalEventId);
    expect(await app.release([a]), 409, 'CANARY_JOB_UNAVAILABLE');
  } finally { clock.mock.restore(); }
});

test('an unsigned reply remains fenced across restart and only a verified archived signature opens the canary', async (t) => {
  const app = await setup(t);
  const x = await app.enqueue('lost-signature');
  const y = await app.enqueue('next-job');
  const approved = await app.rebound();
  const actualFetch = globalThis.fetch;
  let archived;
  const mock = t.mock.method(globalThis, 'fetch', async (input, options) => {
    const response = await actualFetch(input, options);
    if (String(input) !== `${app.fixture().origin}/daleel/v1/jobs`) return response;
    const { receiptId, signedReceipt } = await response.json();
    archived = signedReceipt;
    return Response.json({ receiptId });
  });
  const { snapshot: held } = expect(await app.release([x]), 200);
  mock.mock.restore();
  assert.equal(typeof archived, 'string');
  assert.equal(held.jobs.find(({ id }) => id === x).status, 'uncertain');
  assert.deepEqual(held.routes[0].successorCanary, {
    approvalEventId: approved.successorCanary.approvalEventId, phase: 'awaiting_receipt', jobId: x,
  });
  assert.equal(app.fixture().receipts().length, 1);
  await app.restart();
  expect(await app.release([x]), 409, 'CANARY_RECEIPT_REQUIRED');
  expect(await app.release([y]), 409, 'CANARY_RECEIPT_REQUIRED');
  expect(await app.act({ type: 'reconcile', jobId: x, signedReceipt: 'invalid-signature' }), 400, 'RECEIPT_UNVERIFIED');
  const { snapshot: reconciled } = expect(await app.act({ type: 'reconcile', jobId: x, signedReceipt: archived }), 200);
  assert.equal(reconciled.routes[0].successorCanary.phase, 'verified');
  assert.equal(reconciled.jobs.find(({ id }) => id === y).status, 'held');
  assert.equal(app.fixture().receipts().length, 1);
  expect(await app.release([y]), 200);
  assert.equal(app.fixture().receipts().length, 2);
});

test('a failed pre-send proof can retry only the same selection across pause, restart and resume', async (t) => {
  const app = await setup(t);
  const x = await app.enqueue('proof-retry');
  const y = await app.enqueue('keep-held');
  const approved = await app.rebound();
  const approvalEventId = approved.successorCanary.approvalEventId;
  const actualFetch = globalThis.fetch;
  const mock = t.mock.method(globalThis, 'fetch', (input, options) => String(input) === `${app.fixture().origin}/daleel/v1/proof`
    ? Promise.resolve(Response.json({}, { status: 503 })) : actualFetch(input, options));
  const { snapshot: failed } = expect(await app.release([x]), 200);
  mock.mock.restore();
  assert.equal(failed.jobs.find(({ id }) => id === x).result.reason, 'SUPPLIER_PROOF_UNVERIFIED');
  assert.deepEqual(failed.routes[0].successorCanary, { approvalEventId, phase: 'retry_pre_send', jobId: x });
  expect(await app.act({ type: 'pause', routeId, paused: true, note: 'Wait for supplier proof recovery.' }), 200);
  await app.restart();
  expect(await app.act({ type: 'pause', routeId, paused: false, note: 'Supplier proof is available.' }), 200);
  assert.deepEqual((await app.snapshot()).routes[0].successorCanary, failed.routes[0].successorCanary);
  expect(await app.release([y]), 409, 'CANARY_SELECTION_REQUIRED');
  const { snapshot: completed } = expect(await app.release([x]), 200);
  assert.equal(completed.routes[0].successorCanary.phase, 'verified');
  assert.equal(completed.jobs.find(({ id }) => id === x).attempts, 2);
  assert.equal(app.fixture().receipts().length, 1);
});

test('manual resolution cannot satisfy the canary and pre-canary databases migrate without losing delivered jobs', async (t) => {
  const app = await setup(t);
  const previous = await app.enqueue('before-migration');
  expect(await app.release([previous]), 200);
  await app.restart(() => {
    const gate = new DatabaseSync(join(app.state, 'authorization.sqlite'));
    try { gate.exec('ALTER TABLE daleel_send_attempt DROP COLUMN canary_approval_event_id'); }
    finally { gate.close(); }
    const operations = new DatabaseSync(join(app.state, 'operations.sqlite'));
    try { operations.exec('DROP TABLE ops_handover_canary'); }
    finally { operations.close(); }
  });
  assert.equal((await app.snapshot()).jobs.find(({ id }) => id === previous).status, 'delivered');
  const x = await app.enqueue('manual-confirmation');
  const y = await app.enqueue('remain-held');
  await app.rebound();
  const actualFetch = globalThis.fetch;
  const mock = t.mock.method(globalThis, 'fetch', async (input, options) => {
    const response = await actualFetch(input, options);
    if (String(input) !== `${app.fixture().origin}/daleel/v1/jobs`) return response;
    await response.arrayBuffer();
    throw new Error('Simulated lost response.');
  });
  expect(await app.release([x]), 200);
  mock.mock.restore();
  const { snapshot } = expect(await app.act({ type: 'resolve', jobId: x, resolution: 'completed', receiptId: 'manual-receipt',
    note: 'Confirmed in the supplier system without a signed receipt.' }), 200);
  assert.equal(snapshot.routes[0].successorCanary.phase, 'blocked');
  expect(await app.release([y]), 409, 'CANARY_RECEIPT_REQUIRED');
  assert.equal(app.fixture().receipts().length, 2);
});
