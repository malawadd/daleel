import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { verifyHandoverEvidence } from '../dist/index.js';
import { JOB_PATH } from '../dist/protocol.js';
import { fixtureIntakeToken, startDaleelOperations } from '../scripts/operations.mjs';

const routeId = 'support-triage';
const drain = { type: 'drain-route', routeId, note: 'Wind down supplier agreement' };
const retire = { type: 'retire-route', routeId, note: 'All work accounted for' };
const ticket = (requestId) => ({ requestId, subject: 'Synthetic support request', payload: { detail: 'Customer ticket body' } });

async function request(running, endpoint, token, body) {
  const response = await fetch(new URL(`/v1/operations/${endpoint}`, running.origin), {
    headers: { authorization: `Bearer ${token}`, ...(body && { 'content-type': 'application/json' }) },
    ...(body && { method: 'POST', body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(10_000),
  });
  return { status: response.status, value: await response.json() };
}

function expect(response, status, code) {
  assert.equal(response.status, status, JSON.stringify(response.value));
  if (code) assert.equal(response.value.error, code);
  return response.value;
}

async function withFixture(run) {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-operations-lifecycle-'));
  let running;
  const start = async () => { running = await startDaleelOperations({ directory, port: 0, env: {} }); };
  const action = (body) => request(running, 'action', running.operatorToken, body);
  const intake = (body) => request(running, 'intake', fixtureIntakeToken, body);
  const read = (path) => request(running, path, running.operatorToken);
  try {
    await start();
    await run({
      directory, action, intake, read, running: () => running,
      async restart(offline) {
        await running.close();
        await offline?.();
        await start();
      },
    });
  } finally {
    try { await running?.close(); }
    finally {
      assert.equal(dirname(resolve(directory)), root);
      await rm(directory, { recursive: true, force: true });
    }
  }
}

test('a draining route keeps its jobs, protects intake deduplication and preserves evidence after retirement', () => withFixture(async ({
  directory, action, intake, read, restart, running,
}) => {
  const first = ticket('exit-deliver');
  const second = ticket('exit-close');
  expect(await action(retire), 409, 'ROUTE_NOT_DRAINING');
  expect(await request(running(), 'action', fixtureIntakeToken, drain), 401);
  const { id: firstId } = expect(await intake(first), 201);
  const { id: secondId } = expect(await intake(second), 201);

  const { snapshot: draining } = expect(await action(drain), 200);
  assert.equal(draining.routes[0].lifecycle, 'draining');
  assert.equal(draining.routes[0].paused, false);
  expect(await action(drain), 200);
  const deniedNew = ticket('unadmitted');
  expect(await intake(deniedNew), 410, 'ROUTE_DRAINING');
  expect(await intake({ ...first, payload: { modified: true } }), 409, 'REQUEST_CONFLICT');
  assert.deepEqual(expect(await intake(first), 200), { id: firstId, status: 'queued', duplicate: true });
  expect(await action(retire), 409, 'ROUTE_HAS_OPEN_JOBS');

  expect(await action({ type: 'fixture-advance' }), 200);
  assert.deepEqual(expect(await intake(second), 200), { id: secondId, status: 'held', duplicate: true });
  const { snapshot: rebound } = expect(await action({ type: 'fixture-advance' }), 200);
  expect(await action({ type: 'approve', routeId, reviewId: rebound.routes[0].review.id, note: 'Approve successor for old work' }), 200);
  expect(await action({ type: 'pause', routeId, paused: true, note: 'Confirm release selection first' }), 200);
  const paused = expect(await action({ type: 'release', routeId, jobIds: [firstId] }), 200);
  assert.equal(paused.snapshot.jobs.find(({ id }) => id === firstId).status, 'held');
  assert.equal(running().fixture.receipts().length, 0);
  expect(await action({ type: 'pause', routeId, paused: false, note: 'Release approved work' }), 200);
  const delivered = expect(await action({ type: 'release', routeId, jobIds: [firstId] }), 200)
    .snapshot.jobs.find(({ id }) => id === firstId);
  assert.equal(delivered.status, 'delivered');
  assert.equal(running().fixture.receipts().length, 1);
  expect(await action(retire), 409, 'ROUTE_HAS_OPEN_JOBS');
  expect(await action({ type: 'resolve', jobId: secondId, resolution: 'closed', note: 'Buyer withdrew remaining work' }), 200);

  const { snapshot: retired } = expect(await action(retire), 200);
  assert.equal(retired.routes[0].lifecycle, 'retired');
  assert.equal(retired.routes[0].paused, true);
  assert.equal(retired.jobs.length, 2);
  expect(await action(retire), 200);
  expect(await action(drain), 410, 'ROUTE_RETIRED');
  expect(await intake(deniedNew), 410, 'ROUTE_RETIRED');
  expect(await intake({ ...second, subject: 'Different title' }), 409, 'REQUEST_CONFLICT');
  assert.deepEqual(expect(await intake(first), 200), { id: firstId, status: 'delivered', duplicate: true });
  assert.deepEqual(expect(await intake(second), 200), { id: secondId, status: 'closed', duplicate: true });
  expect(await action({ type: 'pause', routeId, paused: false, note: 'Try to reopen tombstone' }), 410, 'ROUTE_RETIRED');
  expect(await action({ type: 'release', routeId, jobIds: [firstId] }), 410, 'ROUTE_RETIRED');
  expect(await action({ type: 'connect', ...running().fixture.offer }), 409, 'ROUTE_EXISTS');

  const evidencePath = `evidence?routeId=${routeId}`;
  const evidence = expect(await read(evidencePath), 200);
  assert(verifyHandoverEvidence(evidence, evidence.fingerprint).timeline.events.some(
    (entry) => entry.type === 'job_delivered' && entry.supplierReceiptId === delivered.result.receiptId,
  ));
  await restart(() => {
    const database = new DatabaseSync(join(directory, 'operations.sqlite'), { readOnly: true });
    try {
      assert.equal(database.prepare('SELECT length(supplier_token) AS bytes FROM ops_routes WHERE id = ?').get(routeId).bytes, 0);
    } finally { database.close(); }
  });

  const supplierChain = running().fixture.chain;
  const originalRead = supplierChain.read;
  let chainReads = 0;
  supplierChain.read = (...args) => {
    chainReads++;
    return originalRead(...args);
  };
  await running().service.synchronize();
  expect(await action({ type: 'observe', routeId }), 410, 'ROUTE_RETIRED');
  assert.equal(chainReads, 0);
  const archived = expect(await read('snapshot'), 200);
  assert.equal(archived.routes[0].lifecycle, 'retired');
  assert.equal(expect(await read(`queue?routeId=${routeId}`), 200).counts.delivered, 1);
  const audit = expect(await read(`audit?routeId=${routeId}`), 200);
  assert.equal(audit.events.filter(({ type }) => type === 'route_draining').length, 1);
  assert.equal(audit.events.filter(({ type }) => type === 'route_retired').length, 1);
  assert.equal(expect(await read(evidencePath), 200).fingerprint, evidence.fingerprint);
  assert.deepEqual(expect(await intake(second), 200), { id: secondId, status: 'closed', duplicate: true });
}));

test('retirement loses to a claimed release and to its uncertain result', () => withFixture(async ({ action, intake, read, running }) => {
  const { id } = expect(await intake(ticket('in-flight')), 201);
  expect(await action(drain), 200);
  const calledSupplier = Promise.withResolvers();
  const disconnectSupplier = Promise.withResolvers();
  const actualFetch = globalThis.fetch;
  const supplierEndpoint = new URL(JOB_PATH, running().fixture.origin).href;
  globalThis.fetch = async (url, options) => {
    if (String(url) !== supplierEndpoint) return actualFetch(url, options);
    calledSupplier.resolve();
    await disconnectSupplier.promise;
    throw new Error('Simulated dropped supplier connection');
  };
  const release = action({ type: 'release', routeId, jobIds: [id] });
  try {
    await Promise.race([
      calledSupplier.promise,
      release.then(() => { throw new Error('The release ended before the supplier request.'); }),
    ]);
    assert.equal(expect(await read(`queue?routeId=${routeId}`), 200).counts.dispatching, 1);
    expect(await action(retire), 409, 'ROUTE_HAS_OPEN_JOBS');
  } finally {
    disconnectSupplier.resolve();
    globalThis.fetch = actualFetch;
    await release;
  }
  assert.equal(expect(await read(`queue?routeId=${routeId}`), 200).counts.uncertain, 1);
  expect(await action(retire), 409, 'ROUTE_HAS_OPEN_JOBS');
  expect(await action({ type: 'resolve', jobId: id, resolution: 'closed', note: 'Confirmed the supplier did not receive it' }), 200);
  expect(await action(retire), 200);
  assert.equal(running().fixture.receipts().length, 0);
}));

test('a route-scoped intake racing drain is either acknowledged and retained or rejected without a row', () => withFixture(async ({
  action, intake, read,
}) => {
  const source = ticket('racing-intake');
  const [changed, incoming] = await Promise.all([action(drain), intake(source)]);
  expect(changed, 200);
  const queue = expect(await read(`queue?routeId=${routeId}`), 200);
  if (incoming.status === 201) {
    assert.equal(queue.jobs.length, 1);
    assert.equal(queue.jobs[0].id, incoming.value.id);
    expect(await intake(source), 200);
    expect(await action(retire), 409, 'ROUTE_HAS_OPEN_JOBS');
  } else {
    expect(incoming, 410, 'ROUTE_DRAINING');
    assert.equal(queue.jobs.length, 0);
    expect(await action(retire), 200);
  }
}));

test('opening pre-lifecycle state migrates the old route as active without replacing its work', () => withFixture(async ({
  directory, intake, read, restart,
}) => {
  const source = ticket('older-stored-ticket');
  const { id } = expect(await intake(source), 201);
  await restart(() => {
    const database = new DatabaseSync(join(directory, 'operations.sqlite'));
    try { database.exec('ALTER TABLE ops_routes DROP COLUMN lifecycle'); }
    finally { database.close(); }
  });
  const snapshot = expect(await read('snapshot'), 200);
  assert.equal(snapshot.routes[0].lifecycle, 'active');
  assert.equal(snapshot.jobs[0].id, id);
  assert.deepEqual(expect(await intake(source), 200), { id, status: 'queued', duplicate: true });
}));
