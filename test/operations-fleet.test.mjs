import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DaleelOperations, listenOperationsHttp, OperationsStore, SqliteGateStore } from '../dist/index.js';

const counts = (overrides = {}) => ({ queued: 0, held: 0, dispatching: 0, delivered: 0, uncertain: 0, closed: 0, ...overrides });
const token = 'synthetic-route-only-intake-token';
const operator = { id: 'fleet-auditor', token: 'synthetic-fleet-auditor-separate-operator-token', role: 'observer' };
const actor = 'tester';
const supplierOrigin = 'https://supplier.example';
const checkpoint = { height: '1', hash: 'a'.repeat(64), timeMs: 1 };

function createRoute(store, routeId) {
  return store.createRoute({
    name: `Supplier for ${routeId}`, supplierToken: 'synthetic-private-supplier-token',
    policy: {
      routeId, action: 'classify', origin: supplierOrigin, chainId: 'test-chain', tokenId: '4', expiresAt: 10_000,
      enrollment: { owner: 'fixture-owner', keyHex: 'b'.repeat(64), checkpoint },
    },
  }, actor);
}

function enqueue(store, routeId, requestId) {
  return store.enqueue({
    routeId, requestId, subject: 'private-customer-subject', payload: { confidential: 'private-customer-body' },
  }, actor).job;
}

async function workspace(run) {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-operations-fleet-'));
  try { await run(directory); }
  finally {
    assert.equal(dirname(resolve(directory)), root);
    await rm(directory, { recursive: true, force: true });
  }
}

test('fleet keeps empty and retired routes in stable order and measures open work from its creation', () => workspace(async (directory) => {
  let now = 10;
  const store = new OperationsStore(join(directory, 'operations.sqlite'), Buffer.alloc(32, 11), () => now);
  try {
    assert.deepEqual(store.fleet(), { capturedAt: 10, routes: [] });
    createRoute(store, 'b-held');
    createRoute(store, 'a-empty');
    now = 20;
    createRoute(store, 'c-uncertain');
    now = 30;
    createRoute(store, 'archived');

    now = 100;
    const delivered = enqueue(store, 'b-held', 'first-delivered');
    const deliveredClaim = store.claim(delivered.id, actor);
    store.settle(delivered.id, deliveredClaim.claimId,
      { status: 'delivered', receiptId: 'private-recorded-receipt', evidenceId: 'local-evidence' }, actor);
    now = 110;
    const uncertain = enqueue(store, 'c-uncertain', 'first-uncertain');
    now = 150;
    enqueue(store, 'b-held', 'first-held');
    now = 160;
    const archived = enqueue(store, 'archived', 'closed-in-archive');
    store.resolve(archived.id, 'closed', actor, 'Synthetic retirement');
    store.setRouteLifecycle('archived', 1, 'draining', actor, 'No new work');
    store.setRouteLifecycle('archived', 2, 'retired', actor, 'Historical record only');

    now = 250;
    const uncertainClaim = store.claim(uncertain.id, actor);
    store.settle(uncertain.id, uncertainClaim.claimId,
      { status: 'uncertain', reason: 'RELEASE_INTERRUPTED', evidenceId: 'uncertain-evidence' }, actor);
    store.holdQueued('b-held', { status: 'held', reason: 'AUTHORITY_UNVERIFIED', evidenceId: 'held-evidence' }, actor);
    now = 300;
    enqueue(store, 'b-held', 'new-queued');
    enqueue(store, 'c-uncertain', 'second-queued');
    now = 310;
    const dispatching = enqueue(store, 'b-held', 'new-dispatching');
    now = 400;
    store.claim(dispatching.id, actor);
    now = 500;
    assert.deepEqual(store.fleet(), {
      capturedAt: 500,
      routes: [
        { routeId: 'a-empty', counts: counts(), oldestOpenAt: null },
        { routeId: 'b-held', counts: counts({ queued: 1, held: 1, dispatching: 1, delivered: 1 }), oldestOpenAt: 150 },
        { routeId: 'c-uncertain', counts: counts({ queued: 1, uncertain: 1 }), oldestOpenAt: 110 },
        { routeId: 'archived', counts: counts({ closed: 1 }), oldestOpenAt: null },
      ],
    });
  } finally { store.close(); }
}));

test('the operator fleet endpoint reads grouped metadata and refuses intake tokens or query parameters', () => workspace(async (directory) => {
  const path = join(directory, 'operations.sqlite');
  const store = new OperationsStore(path, Buffer.alloc(32, 12), () => 1000);
  const gateStore = new SqliteGateStore(':memory:');
  let server;
  try {
    createRoute(store, 'fleet-route');
    const job = enqueue(store, 'fleet-route', 'private-source-request-id');
    const raw = new DatabaseSync(path);
    try {
      raw.prepare("UPDATE ops_jobs SET subject = x'00', payload = x'00' WHERE id = ?").run(job.id);
    } finally { raw.close(); }
    assert.throws(() => store.getJob(job.id), { code: 'STORE_RECORD_UNREADABLE' });

    const service = new DaleelOperations({
      mode: 'testnet', tenantId: 'test-customer', store, gateStore, allowedSupplierOrigins: [supplierOrigin],
      chain: { async read() { throw new Error('Fleet must not observe supplier authority'); } },
    });
    server = await listenOperationsHttp({
      service, operators: [operator], intake: [{ token, routeId: 'fleet-route' }], port: 0,
    });
    async function fleet({ auth, query = '', method = 'GET' } = {}) {
      return fetch(`http://127.0.0.1:${server.address().port}/v1/operations/fleet${query}`, {
        method, headers: auth ? { authorization: `Bearer ${auth}` } : {}, signal: AbortSignal.timeout(5000),
      });
    }
    const denied = await fleet({ auth: token });
    assert.equal(denied.status, 401);
    assert.equal((await denied.json()).error, 'UNAUTHORIZED');
    const missing = await fleet();
    assert.equal(missing.status, 401);
    await missing.body.cancel();
    const filtered = await fleet({ auth: operator.token, query: '?status=held' });
    assert.equal(filtered.status, 400);
    assert.equal((await filtered.json()).error, 'INVALID_QUERY');
    const wrongMethod = await fleet({ auth: operator.token, method: 'POST' });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get('allow'), 'GET');
    await wrongMethod.body.cancel();
    const response = await fleet({ auth: operator.token });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const rawResponse = await response.text();
    assert.deepEqual(JSON.parse(rawResponse), {
      capturedAt: 1000,
      routes: [{ routeId: 'fleet-route', counts: counts({ queued: 1 }), oldestOpenAt: 1000 }],
    });
    assert.doesNotMatch(rawResponse, /private-source-request-id|private-customer|payload|subject|receipt/i);
  } finally {
    try {
      if (server) await new Promise((done, fail) => server.close((error) => error ? fail(error) : done()));
    } finally {
      gateStore.close();
      store.close();
    }
  }
}));
