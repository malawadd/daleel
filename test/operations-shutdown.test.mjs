import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { DaleelOperations, listenOperationsHttp, OperationsStore, SqliteGateStore } from '../dist/index.js';
import { startOperationsFixture } from '../examples/operations/fixture.mjs';
import { fixtureOperatorToken, startDaleelOperations } from '../scripts/operations.mjs';

const tenantId = 'shutdown-test';
const storageKey = Buffer.alloc(32, 24);
const actor = 'shutdown-test-operator';

async function withState(run) {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-shutdown-test-'));
  try { return await run(directory); }
  finally {
    assert.equal(dirname(resolve(directory)), root);
    await rm(directory, { recursive: true, force: true });
  }
}

function action(origin, body, signal) {
  return fetch(new URL('/v1/operations/action?summary=compact', origin), {
    method: 'POST', body: JSON.stringify(body), signal,
    headers: { authorization: `Bearer ${fixtureOperatorToken}`, 'content-type': 'application/json', connection: 'close' },
  });
}

function withFixture(run) {
  return withState(async (directory) => {
    const fixture = await startOperationsFixture({ directory, tenantId });
    const store = new OperationsStore(join(directory, 'operations.sqlite'), storageKey);
    const gateStore = new SqliteGateStore(join(directory, 'authorization.sqlite'));
    const service = new DaleelOperations({
      tenantId, mode: 'fixture', store, gateStore, chain: fixture.chain, allowedSupplierOrigins: [fixture.origin],
      fixture: { stage: fixture.stage, advance: fixture.advance }, maxCheckpointAgeMs: Number.MAX_SAFE_INTEGER,
    });
    let server;
    try {
      await service.act({ type: 'connect', ...fixture.offer }, actor, true);
      const routeId = fixture.offer.policy.routeId;
      server = await listenOperationsHttp({ service, operatorToken: fixtureOperatorToken, port: 0 });
      const origin = `http://127.0.0.1:${server.address().port}`;
      const enqueue = (requestId) => service.enqueue({ routeId, requestId,
        subject: 'Synthetic pending acknowledgment', payload: { ticket: 19 } }, actor).job;
      await run({ fixture, store, server, origin, routeId, enqueue });
    } finally {
      await server?.closeAfterHandlers();
      await service.stopHeldQueues();
      await fixture.close();
      gateStore.close();
      store.close();
    }
  });
}

function holdSupplierResponse(t, origin) {
  const committed = Promise.withResolvers();
  const release = Promise.withResolvers();
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const response = await originalFetch(input, options);
    if (String(input) !== `${origin}/daleel/v1/jobs`) return response;
    const body = await response.text();
    committed.resolve();
    await release.promise;
    return new Response(body, { status: response.status, headers: response.headers });
  });
  return { committed: committed.promise, release: release.resolve };
}

test('listener waits for a positive supplier receipt even after the operator socket has closed', { timeout: 15_000 }, async (t) => {
  await withFixture(async ({ fixture, store, server, origin, routeId, enqueue }) => {
    const supplier = holdSupplierResponse(t, fixture.origin);
    const caller = new AbortController();
    try {
      const job = enqueue('shutdown:ack');
      const pending = action(origin, { type: 'release', routeId, jobIds: [job.id] }, caller.signal);
      const abandoned = assert.rejects(pending, { name: 'AbortError' });
      void abandoned.catch(() => {});
      await Promise.race([supplier.committed, pending.then(() => {
        throw new Error('The release finished before reaching the signed receipt barrier.');
      })]);
      assert.equal(fixture.receipts().length, 1);
      assert.equal(store.getJob(job.id).status, 'dispatching');
      caller.abort();
      await abandoned;

      const socketsClosed = once(server, 'close');
      const closing = server.closeAfterHandlers();
      assert.equal(server.closeAfterHandlers(), closing);
      let drained = false;
      void closing.then(() => { drained = true; });
      await socketsClosed;
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(drained, false);
      assert.equal(store.getJob(job.id).status, 'dispatching');

      supplier.release();
      await closing;
      const delivered = store.getJob(job.id);
      assert.equal(delivered.status, 'delivered');
      assert.equal(delivered.result.receiptSource, 'supplier_signature');
      assert.equal(delivered.result.receiptId, fixture.receipts()[0].result.receiptId);
      assert.equal(fixture.receipts().length, 1);
    } finally {
      supplier.release();
      caller.abort();
    }
  });
});

test('a SQLite claim failure leaves the HTTP handler open until its sibling delivery records a receipt', { timeout: 15_000 }, async (t) => {
  await withFixture(async ({ fixture, store, server, origin, routeId, enqueue }) => {
    const delivered = enqueue('shutdown:deliver');
    const rejected = enqueue('shutdown:bad-claim');
    store.database.exec(`CREATE TRIGGER synthetic_claim_rejection BEFORE UPDATE OF status ON ops_jobs
      WHEN NEW.status = 'dispatching' AND NEW.request_id = 'shutdown:bad-claim'
      BEGIN SELECT RAISE(ABORT, 'Synthetic private database error'); END;`);
    const supplier = holdSupplierResponse(t, fixture.origin);
    try {
      let responded = false;
      const response = action(origin, { type: 'release', routeId, jobIds: [delivered.id, rejected.id] }, AbortSignal.timeout(8000))
        .then((result) => { responded = true; return result; });
      await Promise.race([supplier.committed, response.then(() => {
        throw new Error('The claim failure finished the release action before its sibling reached the supplier.');
      })]);
      const closing = server.closeAfterHandlers();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(responded, false);
      assert.equal(store.getJob(delivered.id).status, 'dispatching');
      assert.equal(store.getJob(rejected.id).status, 'queued');

      supplier.release();
      const result = await response;
      assert.equal(result.status, 500);
      assert.deepEqual(await result.json(), { error: 'OPERATIONS_UNAVAILABLE', message: 'The operation could not be recorded. Check the current queue before retrying.' });
      await closing;
      assert.equal(store.getJob(delivered.id).result.receiptSource, 'supplier_signature');
      assert.equal(store.getJob(rejected.id).status, 'queued');
      assert.equal(fixture.receipts().length, 1);
    } finally { supplier.release(); }
  });
});

test('a rejected listener cleanup still waits for accepted requests to finish', { timeout: 10_000 }, async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const failure = new Error('Synthetic socket cleanup failure');
  const service = {
    async act() {
      entered.resolve();
      await release.promise;
      return { message: 'Finished request' };
    },
  };
  const server = await listenOperationsHttp({ service, operatorToken: fixtureOperatorToken, port: 0 });
  const nativeClose = server.close.bind(server);
  try {
    const response = action(`http://127.0.0.1:${server.address().port}`, { type: 'fixture-advance' }, AbortSignal.timeout(5000));
    await Promise.race([entered.promise, response.then(() => { throw new Error('The handler did not start.'); })]);
    t.mock.method(server, 'close', (callback) => callback(failure));
    const closing = server.closeAfterHandlers();
    let rejected = false;
    const observed = closing.catch((error) => { rejected = true; assert.equal(error, failure); });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(rejected, false);
    release.resolve();
    assert.deepEqual(await (await response).json(), { message: 'Finished request' });
    await observed;
    assert.equal(rejected, true);
  } finally {
    release.resolve();
    await new Promise((resolve) => nativeClose(resolve));
  }
});

test('the fixture launcher releases its state lock and buyer ledgers after a provider cleanup rejection', { timeout: 15_000 }, async (t) => {
  await withState(async (directory) => {
    let running = await startDaleelOperations({ directory, port: 0, env: {} });
    try {
      const failure = new Error('Synthetic fixture cleanup failure');
      const originalClose = running.fixture.close;
      t.mock.method(running.fixture, 'close', async () => { await originalClose(); throw failure; });
      await assert.rejects(running.close(), (error) => error === failure);
      running = undefined;
      running = await startDaleelOperations({ directory, port: 0, env: {} });
      assert.equal(running.service.snapshot(true).routes[0].review.status, 'ready');
    } finally { await running?.close(); }
  });
});

test('authority checks keep running while another route recovers its durable queue hold', { timeout: 10_000 }, async () => {
  await withState(async (directory) => {
    const store = new OperationsStore(join(directory, 'operations.sqlite'), storageKey);
    const gateStore = new SqliteGateStore(join(directory, 'authorization.sqlite'));
    const origin = 'https://supplier.example';
    const checkpoint = { height: '1', hash: 'a'.repeat(64), timeMs: Date.now() };
    const binding = { owner: 'operator-a', keyHex: 'b'.repeat(64), checkpoint };
    const queuedAtSecondRouteRead = [];
    const remaining = () => store.queue({ routeId: '01-paused' }).counts.queued;
    const service = new DaleelOperations({
      tenantId, mode: 'testnet', store, gateStore, allowedSupplierOrigins: [origin],
      chain: {
        chainId: 'ccd:local-monitor',
        async read(tokenId, after, until) {
          if (tokenId === '2' && !until) queuedAtSecondRouteRead.push(remaining());
          return { ...binding, active: true, events: [] };
        },
      },
    });
    try {
      for (const [routeId, tokenId] of [['01-paused', '1'], ['02-monitored', '2']]) {
        store.createRoute({ name: routeId, supplierToken: 'synthetic-monitor-supplier-token',
          policy: { chainId: 'ccd:local-monitor', routeId, tokenId, origin, action: 'classify', enrollment: binding,
            expiresAt: checkpoint.timeMs + 600_000 } }, actor);
      }
      const routeId = '01-paused';
      for (let offset = 0; offset < 256; offset += 16) {
        const seeded = store.enqueueIntakeBatch(Array.from({ length: 16 }, (_, index) => {
          const number = offset + index;
          return { actor, input: { routeId, requestId: 'saved-' + number, subject: 'Synthetic saved job', payload: { number } } };
        }));
        assert(seeded.every((outcome) => !(outcome instanceof Error) && !outcome.duplicate));
      }
      assert.equal(store.setPaused(routeId, 1, true, actor, 'Pause until the successor is ready'), true);
      await service.synchronize('monitor-first-tick');
      await service.synchronize('monitor-second-tick');
      assert.equal(queuedAtSecondRouteRead.length, 2);
      assert(queuedAtSecondRouteRead.every((queued) => queued > 0), `The monitored route waited for ${queuedAtSecondRouteRead}`);
      assert.equal(store.getRoute('02-monitored').review.status, 'ready');
      const queuedAtShutdown = remaining();
      assert(queuedAtShutdown > 0 && queuedAtShutdown < 256);
      await service.stopHeldQueues();
      assert.equal(remaining(), queuedAtShutdown);
      assert.equal(store.getRoute(routeId).paused, true);
    } finally {
      await service.stopHeldQueues();
      gateStore.close();
      store.close();
    }
  });
});
