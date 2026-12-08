import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { DaleelOperations, OperationsStore, SqliteGateStore } from '../dist/index.js';

const actor = 'operator:monitor-fixture';
const origin = 'https://supplier.example';
const chainId = 'ccd:local-monitor-concurrency';
const routeId = (tokenId) => `route-${String(tokenId).padStart(2, '0')}`;

async function withMonitorRoutes(run) {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-monitor-lanes-'));
  const store = new OperationsStore(join(directory, 'operations.sqlite'), Buffer.alloc(32, 29));
  const gateStore = new SqliteGateStore(join(directory, 'authorization.sqlite'));
  const initial = { height: '1', hash: 'a'.repeat(64), timeMs: Date.now() - 1000 };
  const latest = { height: '2', hash: 'b'.repeat(64), timeMs: initial.timeMs + 500 };
  const enrollment = { owner: 'owner-before', keyHex: 'c'.repeat(64), checkpoint: initial };
  const original = { ...enrollment, active: true, events: [] };
  const transfer = (tokenId) => ({ owner: 'owner-after', keyHex: null, active: true, checkpoint: latest,
    events: [{ kind: 'transfer', id: `transfer:${tokenId}`, from: original.owner, to: 'owner-after' }] });
  let readLatest = async () => original;
  const chain = { chainId, async read(tokenId, _, until) { return until ? original : readLatest(tokenId); } };
  const service = new DaleelOperations({ mode: 'testnet', tenantId: 'local-monitor-tenant', store, gateStore, chain,
    allowedSupplierOrigins: [origin] });
  try {
    for (let token = 1; token <= 5; token++) {
      const id = routeId(token);
      store.createRoute({ name: id, supplierToken: 'synthetic-local-monitor-bearer',
        policy: { routeId: id, tokenId: String(token), action: 'classify', chainId, origin, enrollment,
          expiresAt: initial.timeMs + 600_000 } }, actor);
      store.enqueue({ routeId: id, requestId: `source:${token}`, subject: 'Synthetic work', payload: { id } }, actor);
    }
    await service.synchronize(actor);
    assert(store.listRoutes().every(({ review }) => review.status === 'ready'));
    const configureReader = (read) => { readLatest = read; };
    return await run({ service, store, transfer, configureReader });
  } finally {
    await service.stopHeldQueues();
    gateStore.close();
    store.close();
    assert.equal(dirname(resolve(directory)), root);
    await rm(directory, { recursive: true, force: true });
  }
}

function blockFirstRoutes(configureReader, transfer, failFirst = false) {
  const started = [];
  const release = new Map(['1', '2', '3'].map((id) => [id, Promise.withResolvers()]));
  let inFlight = 0;
  let peak = 0;
  configureReader(async (tokenId) => {
    started.push(tokenId);
    peak = Math.max(peak, ++inFlight);
    try {
      if (release.has(tokenId)) await release.get(tokenId).promise;
      if (failFirst && tokenId === '1') throw new Error('Synthetic chain reader outage');
      return transfer(tokenId);
    } finally { inFlight--; }
  });
  return { started, release, peak: () => peak, releaseAll: () => { for (const gate of release.values()) gate.resolve(); } };
}

test('three authority lanes detect unrelated holds while the first reader is still blocked', { timeout: 15_000 }, async (t) => {
  const called = t.mock.method(globalThis, 'fetch', () => { throw new Error('An authority check contacted a supplier'); });
  await withMonitorRoutes(async ({ service, store, transfer, configureReader }) => {
    const blocked = blockFirstRoutes(configureReader, transfer, true);
    const pending = service.synchronize(actor);
    try {
      await setImmediate();
      assert.deepEqual(blocked.started, ['1', '2', '3']);
      assert.equal(blocked.peak(), 3);
      await service.synchronize('duplicate-tick');
      assert.deepEqual(blocked.started, ['1', '2', '3']);

      const changing = store.getRoute(routeId(3));
      assert.equal(store.setPaused(changing.id, changing.version, true, actor, 'Refresh route after an operator pause'), true);
      blocked.release.get('2').resolve();
      await setImmediate();
      assert.deepEqual(blocked.started, ['1', '2', '3', '4', '5']);
      for (const token of [2, 4, 5]) {
        assert.equal(store.getRoute(routeId(token)).review.status, 'held');
        assert.equal(store.queue({ routeId: routeId(token) }).counts.held, 1);
      }
      assert.equal(store.getRoute(routeId(1)).review.status, 'ready');
      assert.equal(store.queue({ routeId: routeId(1) }).counts.queued, 1);

      blocked.releaseAll();
      await pending;
      assert.equal(store.getRoute(routeId(1)).review.reason, 'CHAIN_STATE_UNAVAILABLE');
      assert.equal(store.queue({ routeId: routeId(1) }).counts.held, 1);
      assert.equal(store.getRoute(routeId(3)).paused, true);
      assert.deepEqual(store.getRoute(routeId(3)).review, changing.review);
      assert.equal(blocked.peak(), 3);
      assert.equal(called.mock.callCount(), 0);
    } finally {
      blocked.releaseAll();
      await pending;
    }
  });
});

test('authority drain finishes in-flight reads without starting another route', { timeout: 15_000 }, async () => {
  await withMonitorRoutes(async ({ service, store, transfer, configureReader }) => {
    const blocked = blockFirstRoutes(configureReader, transfer);
    const pending = service.synchronize(actor);
    try {
      await setImmediate();
      assert.deepEqual(blocked.started, ['1', '2', '3']);
      await service.stopHeldQueues();
      blocked.releaseAll();
      await pending;
      assert.deepEqual(blocked.started, ['1', '2', '3']);
      assert.deepEqual(store.listRoutes().map(({ review }) => review.status), ['held', 'held', 'held', 'ready', 'ready']);
      assert.equal(store.queue({ routeId: routeId(2) }).counts.queued, 1);
      await service.synchronize(actor);
      assert.deepEqual(blocked.started, ['1', '2', '3']);
    } finally {
      blocked.releaseAll();
      await pending;
    }
  });
});
