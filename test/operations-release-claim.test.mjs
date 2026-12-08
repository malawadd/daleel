import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { DaleelOperations, OperationsStore, SqliteGateStore } from '../dist/index.js';
import { JOB_PATH, PROOF_PATH } from '../dist/protocol.js';
import { dispatchStorageKey } from '../dist/store.js';
import { startOperationsFixture } from '../examples/operations/fixture.mjs';

const tenantId = 'release-claim-test';
const actor = 'operator:test-dispatcher';
const storageKey = Buffer.alloc(32, 35);

async function withOperations(run, requireVerifiedSuccessorCanary = false) {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-release-claim-'));
  let fixture;
  let peer;
  let app;
  const close = async () => {
    await app?.service.stopHeldQueues();
    app?.gateStore.close();
    app?.store.close();
    app = undefined;
  };
  try {
    fixture = await startOperationsFixture({ directory, tenantId });
    const routeId = fixture.offer.policy.routeId;
    const path = join(directory, 'operations.sqlite');
    const restart = async (now = Date.now) => {
      await close();
      const store = new OperationsStore(path, storageKey, now);
      const gateStore = new SqliteGateStore(join(directory, 'authorization.sqlite'));
      const service = new DaleelOperations({ mode: 'fixture', tenantId, chain: fixture.chain, store, gateStore,
        allowedSupplierOrigins: [fixture.origin], fixture, maxCheckpointAgeMs: Number.MAX_SAFE_INTEGER, requireVerifiedSuccessorCanary });
      app = { service, store, gateStore };
      service.recoverInterruptedDeliveries();
      return app;
    };
    await restart();
    await app.service.act({ type: 'connect', ...fixture.offer }, actor, true);
    peer = new OperationsStore(path, storageKey);
    const enqueue = (requestId) => app.service.enqueue({ routeId, requestId, subject: 'Synthetic task', payload: { number: 42 } }, actor).job;
    const release = (ids) => app.service.act({ type: 'release', routeId, jobIds: ids }, actor, true);
    const requestKey = (job) => dispatchStorageKey(tenantId, { routeId, requestId: job.requestId, action: fixture.offer.policy.action });
    return await run({ app, peer, fixture, routeId, enqueue, release, requestKey, restart });
  } finally {
    await close();
    peer?.close();
    await fixture?.close();
    assert.equal(dirname(resolve(directory)), root);
    await rm(directory, { recursive: true, force: true });
  }
}

function auditTypes(store, job) {
  return store.auditPage({ routeId: job.routeId, jobId: job.id }).events.map(({ type }) => type);
}

function assertUnclaimed(app, job, requestKey, status) {
  const current = app.store.getJob(job.id);
  assert.equal(current.status, status);
  assert.equal(current.attempts, 0);
  assert.notEqual(current.result?.status, 'uncertain');
  assert(!auditTypes(app.store, job).includes('release_started'));
  assert.equal(app.gateStore.getSendAttempt(requestKey(job)), undefined);
  assert.equal(app.gateStore.getDelivery(requestKey(job)), undefined);
}

function insertOverlappingReview(t, store, peer, routeId, switchReview) {
  const getToken = store.getSupplierToken.bind(store);
  return t.mock.method(store, 'getSupplierToken', (id) => {
    const current = peer.getRoute(routeId);
    assert.equal(current.review.status, 'ready');
    assert.equal(peer.saveReview(routeId, switchReview(current.review), current.version, actor), true);
    return getToken(id);
  });
}

test('a release refuses competing held and different reviews without blocking a newer ready review for the same binding', { timeout: 15_000 }, async (t) => {
  await withOperations(async ({ app, peer, fixture, routeId, enqueue, release, requestKey }) => {
    const job = enqueue('claim:competing-review');
    const paths = [];
    const originalFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', (input, options) => {
      const url = new URL(input);
      if (url.origin === fixture.origin) paths.push(url.pathname);
      return originalFetch(input, options);
    });

    for (const next of [
      (current) => ({ ...current, status: 'held', reason: 'OWNER_CHANGED' }),
      (current) => ({ ...current, id: 'another-binding-review', owner: 'different-owner', custodyEpoch: 'another-custody-epoch' }),
    ]) {
      const overlap = insertOverlappingReview(t, app.store, peer, routeId, next);
      try { assert.match((await release([job.id])).message, /authority review changed/); }
      finally { overlap.mock.restore(); }
      assertUnclaimed(app, job, requestKey, 'queued');
      assert.deepEqual(paths, []);
    }

    const refreshed = insertOverlappingReview(t, app.store, peer, routeId, (current) => ({ ...current, observedAt: current.observedAt + 1 }));
    try { assert.equal((await release([job.id])).message, '1 delivered'); }
    finally { refreshed.mock.restore(); }
    assert.deepEqual(paths, [PROOF_PATH, JOB_PATH]);
    assert.equal(app.store.getJob(job.id).result.receiptSource, 'supplier_signature');
    assert.equal(fixture.receipts().length, 1);
  });
});

test('a route change between batches leaves later jobs unclaimed through restart and only an explicit new release sends them', { timeout: 15_000 }, async (t) => {
  await withOperations(async ({ app, peer, fixture, routeId, enqueue, release, requestKey, restart }) => {
    const jobs = Array.from({ length: 4 }, (_, index) => enqueue(`claim:batch-${index}`));
    const committed = Promise.withResolvers();
    const returnReceipts = Promise.withResolvers();
    const originalFetch = globalThis.fetch;
    let sent = 0;
    const mock = t.mock.method(globalThis, 'fetch', async (input, options) => {
      const response = await originalFetch(input, options);
      if (String(input) !== `${fixture.origin}${JOB_PATH}`) return response;
      const body = await response.text();
      if (++sent === 3) committed.resolve();
      await returnReceipts.promise;
      return new Response(body, { status: response.status, headers: response.headers });
    });
    const pending = release(jobs.map(({ id }) => id));
    try {
      await Promise.race([committed.promise, pending.then(() => { throw new Error('The first batch did not reach the supplier.'); })]);
      const route = peer.getRoute(routeId);
      assert.equal(peer.setPaused(routeId, route.version, true, actor, 'Pause before changing release settings'), true);
      assert.equal(peer.setPaused(routeId, route.version + 1, false, actor, 'Resume with a fresh route review'), true);
      returnReceipts.resolve();
      assert.match((await pending).message, /^3 delivered\. The route or its authority review changed/);
    } finally {
      returnReceipts.resolve();
      await pending.catch(() => {});
      mock.mock.restore();
    }

    assert.equal(fixture.receipts().length, 3);
    const waiting = jobs[3];
    assertUnclaimed(app, waiting, requestKey, 'queued');
    const reopened = await restart(() => Date.now() + 240_000);
    assertUnclaimed(reopened, waiting, requestKey, 'queued');
    assert.equal((await release([waiting.id])).message, '1 delivered');
    assert.equal(reopened.store.getJob(waiting.id).attempts, 1);
    assert.equal(reopened.store.getJob(waiting.id).result.receiptSource, 'supplier_signature');
    assert.equal(fixture.receipts().length, 4);
  });
});

test('a refused canary claim remains unselected after restart and cannot use a replaced approval', { timeout: 15_000 }, async (t) => {
  await withOperations(async ({ app, peer, fixture, routeId, enqueue, release, requestKey, restart }) => {
    const job = enqueue('claim:canary');
    await app.service.act({ type: 'fixture-advance' }, actor, true);
    await app.service.act({ type: 'fixture-advance' }, actor, true);
    const reviewId = app.store.getRoute(routeId).review.id;
    await app.service.act({ type: 'approve', routeId, reviewId, note: 'Review the successor binding' }, actor, true);
    const originalApproval = app.store.getCanarySelection(routeId).approvalEventId;
    const overlap = insertOverlappingReview(t, app.store, peer, routeId,
      (current) => ({ ...current, status: 'held', reason: 'ROUTE_UNAVAILABLE' }));
    try { await assert.rejects(release([job.id]), { code: 'CANARY_CLAIM_UNAVAILABLE' }); }
    finally { overlap.mock.restore(); }
    assertUnclaimed(app, job, requestKey, 'held');
    assert.deepEqual(app.store.getCanarySelection(routeId), { approvalEventId: originalApproval });
    assert.equal(fixture.receipts().length, 0);

    const saved = peer.getRoute(routeId);
    assert.equal(peer.approve(routeId, saved.version, saved.policy.reviewedApproval, actor, 'Record replacement approval'), true);
    const reopened = await restart();
    await reopened.service.act({ type: 'observe', routeId }, actor, true);
    const route = reopened.store.getRoute(routeId);
    const replacement = reopened.store.getCanarySelection(routeId);
    assert.notEqual(replacement.approvalEventId, originalApproval);
    assert.equal(replacement.job, undefined);
    const replaced = reopened.store.claimForRelease(job.id, actor, { routeId, version: route.version,
      reviewId: route.review.id, canaryApprovalEventId: originalApproval });
    assert.deepEqual(replaced, { status: 'unavailable' });
    assertUnclaimed(reopened, job, requestKey, 'held');

    assert.equal((await release([job.id])).message, '1 delivered');
    assert.equal(reopened.gateStore.getSendAttempt(requestKey(job)).canaryApprovalEventId, replacement.approvalEventId);
    assert.equal(reopened.service.snapshot(true).routes[0].successorCanary.phase, 'verified');
    assert.equal(fixture.receipts().length, 1);
  }, true);
});

test('a missing or failed review blocks the fenced API while the explicit low-level claim remains compatible', { timeout: 10_000 }, async () => {
  await withOperations(async ({ app, peer, fixture, routeId, enqueue }) => {
    const missing = 'missing-review';
    const route = app.store.createRoute({ ...fixture.offer, policy: { ...fixture.offer.policy, routeId: missing } }, actor);
    const { job } = app.store.enqueue({ routeId: missing, requestId: 'claim:unreviewed', subject: 'Synthetic task', payload: {} }, actor);
    const fence = { routeId: missing, version: route.version, reviewId: 'absent' };
    assert.deepEqual(app.store.claimForRelease(job.id, actor, fence), { status: 'route_changed' });
    assert.equal(app.store.saveFirstObservationFailure(missing, route.version, 'ROUTE_UNAVAILABLE'), true);
    assert.deepEqual(app.store.claimForRelease(job.id, actor, fence), { status: 'route_changed' });
    const other = app.store.getRoute(routeId);
    assert.deepEqual(app.store.claimForRelease(job.id, actor, { routeId, version: other.version, reviewId: other.review.id }), { status: 'unavailable' });
    assert.equal(app.store.getJob(job.id).attempts, 0);
    assert.deepEqual(auditTypes(app.store, job), ['job_queued']);
    assert(app.store.claim(job.id, actor));
    assert.equal(app.store.getJob(job.id).attempts, 1);

    const blocked = enqueue('claim:failed-ready-review');
    peer.database.prepare('UPDATE ops_routes SET observation_failure = ? WHERE id = ?').run('ROUTE_UNAVAILABLE', routeId);
    assert.deepEqual(app.store.claimForRelease(blocked.id, actor, { routeId, version: other.version, reviewId: other.review.id }), { status: 'route_changed' });
    assert.equal(app.store.getJob(blocked.id).attempts, 0);
    assert.deepEqual(auditTypes(app.store, blocked), ['job_queued']);
  });
});
