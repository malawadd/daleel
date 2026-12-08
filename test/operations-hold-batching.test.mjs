import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DaleelOperations, OperationsStore, SqliteGateStore } from '../dist/index.js';
import { queueHoldResult } from '../dist/operations/queue-hold.js';

const key = Buffer.alloc(32, 43);
const checkpoint = { height: '5', hash: 'a'.repeat(64), timeMs: Date.now() - 1000 };
const actor = 'operator:reviewer';
const connect = (store, routeId) => store.createRoute({ name: routeId, supplierToken: 'synthetic-unused-supplier-key',
  policy: { routeId, chainId: 'ccd:benchmark', tokenId: '1', origin: 'https://supplier.example', action: 'classify',
    enrollment: { owner: 'operator-a', keyHex: 'b'.repeat(64), checkpoint }, expiresAt: checkpoint.timeMs + 600_000 } }, actor);
const jobInput = (routeId, requestId) => ({ routeId, requestId, subject: 'Synthetic work', payload: { caseId: requestId } });
const jobs = (store, routeId, count) => Array.from({ length: count }, (_, i) => store.enqueue(jobInput(routeId, 'queued-' + i), actor).job);
const observedReview = () => ({ id: 'same-binding-review', status: 'held', reason: 'REAUTHORIZATION_REQUIRED',
  owner: 'operator-a', keyHex: 'b'.repeat(64), checkpoint, custodyEpoch: '1', bindingRevision: '1', observedAt: Date.now() });
const serviceFor = (store, gateStore) => new DaleelOperations({
  tenantId: 'hold-test', mode: 'testnet', store, gateStore, allowedSupplierOrigins: ['https://supplier.example'],
  chain: { chainId: 'ccd:benchmark', async read() { throw new Error('Offline fixture'); } },
});
const counts = (store, routeId) => store.queue({ routeId }).counts;

test('a large operator pause yields between bounded transactions and new intake stores only its own held item', async () => {
  const store = new OperationsStore(':memory:', key);
  const gateStore = new SqliteGateStore(':memory:');
  const service = serviceFor(store, gateStore);
  try {
    connect(store, 'primary');
    connect(store, 'other');
    jobs(store, 'primary', 150);
    const pause = service.act({ type: 'pause', routeId: 'primary', paused: true, note: 'Wait for the successor' }, actor, true);
    const acknowledgement = await pause;
    assert.equal(acknowledgement.snapshot.routes.find(({ id }) => id === 'primary').paused, true);
    assert.equal(counts(store, 'primary').held, 64);
    assert.equal(counts(store, 'primary').queued, 86);

    const freshInput = jobInput('primary', 'arrived-during-hold');
    const fresh = service.enqueue(freshInput, 'integration:primary');
    assert.equal(fresh.job.status, 'held');
    assert.equal(fresh.job.result.reason, 'LOCAL_RELEASE_PAUSED');
    assert.deepEqual(store.auditPage({ routeId: 'primary', jobId: fresh.job.id }).events.map(({ type }) => type), ['job_held', 'job_queued']);
    assert.equal(service.enqueue(freshInput, 'integration:primary').duplicate, true);
    assert.equal(counts(store, 'primary').held, 65);
    assert.equal(counts(store, 'primary').queued, 86);
    assert.equal(service.enqueue(jobInput('other', 'unaffected'), 'integration:other').job.status, 'queued');

    await service.act({ type: 'pause', routeId: 'primary', paused: false, note: 'Use the approved connection' }, actor, true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(counts(store, 'primary').held, 65);
    assert.equal(counts(store, 'primary').queued, 86);
    assert.equal(service.enqueue(jobInput('primary', 'arrived-after-resume'), 'integration:primary').job.status, 'queued');
  } finally { await service.stopHeldQueues(); gateStore.close(); store.close(); }
});

test('a stale hold chunk cannot continue after the exact review changes at the same route version', () => {
  const store = new OperationsStore(':memory:', key);
  try {
    connect(store, 'primary');
    jobs(store, 'primary', 4);
    const first = observedReview();
    assert.equal(store.saveReview('primary', first, 1, actor), true);
    const guard = store.getQueueHoldGuard('primary');
    const result = queueHoldResult(guard);
    assert.equal(store.holdQueuedChunk('primary', guard, result, actor, 2), 2);
    assert.equal(store.saveReview('primary', { ...first, reason: 'OWNER_CHANGED', observedAt: first.observedAt + 1 }, 1, actor), true);
    assert.equal(store.holdQueuedChunk('primary', guard, result, actor, 2), undefined);
    assert.equal(counts(store, 'primary').held, 2);
    assert.equal(counts(store, 'primary').queued, 2);
    const next = store.getQueueHoldGuard('primary');
    assert.equal(store.holdQueuedChunk('primary', next, queueHoldResult(next), actor, 2), 2);
    assert.deepEqual(store.queue({ routeId: 'primary', limit: 4 }).jobs.map(({ result }) => result.reason).sort(),
      ['OWNER_CHANGED', 'OWNER_CHANGED', 'REAUTHORIZATION_REQUIRED', 'REAUTHORIZATION_REQUIRED']);
  } finally { store.close(); }
});

test('a newer ready observation at the same version stops a running hold and preserves its committed rows', async () => {
  const store = new OperationsStore(':memory:', key);
  const gateStore = new SqliteGateStore(':memory:');
  const service = serviceFor(store, gateStore);
  try {
    connect(store, 'primary');
    jobs(store, 'primary', 130);
    const first = { ...observedReview(), status: 'ready', reason: undefined };
    assert.equal(store.saveReview('primary', first, 1, actor), true);
    await assert.rejects(service.act({ type: 'observe', routeId: 'primary' }, actor, true));
    assert.equal(counts(store, 'primary').held, 64);
    assert.equal(store.getRoute('primary').review.status, 'held');
    assert.equal(store.saveReview('primary', { ...first, observedAt: first.observedAt + 1 }, 1, actor), true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(counts(store, 'primary').held, 64);
    assert.equal(counts(store, 'primary').queued, 66);
  } finally { await service.stopHeldQueues(); gateStore.close(); store.close(); }
});

test('a failed hold chunk rolls back status, counts, and the per-job audit together', () => {
  const store = new OperationsStore(':memory:', key);
  try {
    connect(store, 'primary');
    jobs(store, 'primary', 4);
    assert.equal(store.setPaused('primary', 1, true, actor, 'Safe pause'), true);
    const guard = store.getQueueHoldGuard('primary');
    store.database.exec(`CREATE TRIGGER synthetic_fail_held_audit BEFORE INSERT ON ops_audit
      WHEN NEW.kind = 'job_held' AND EXISTS (SELECT 1 FROM ops_audit WHERE kind = 'job_held')
      BEGIN SELECT RAISE(ABORT, 'Fixture failed second audit'); END;`);
    assert.throws(() => store.holdQueuedChunk('primary', guard, queueHoldResult(guard), actor, 4), /second audit/);
    assert.equal(counts(store, 'primary').queued, 4);
    assert.equal(counts(store, 'primary').held, 0);
    assert.equal(store.auditPage({ routeId: 'primary' }).events.filter(({ type }) => type === 'job_held').length, 0);
  } finally { store.close(); }
});

test('a route without a first review keeps failed observation state without claiming a new chain checkpoint', async () => {
  const store = new OperationsStore(':memory:', key);
  const gateStore = new SqliteGateStore(':memory:');
  try {
    connect(store, 'primary');
    const service = serviceFor(store, gateStore);
    await assert.rejects(service.act({ type: 'observe', routeId: 'primary' }, actor, true));
    assert.equal(store.getRoute('primary').review, undefined);
    const accepted = service.enqueue(jobInput('primary', 'arrived-after-observation-error'), 'integration:primary');
    assert.equal(accepted.job.status, 'held');
    assert.equal(accepted.job.result.checkpoint, undefined);
    assert.equal(counts(store, 'primary').held, 1);
  } finally { gateStore.close(); store.close(); }
});

test('an earlier database migrates and resumes a partially held route from its saved pause on reopen', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'daleel-hold-test-'));
  const path = join(directory, 'operations.sqlite');
  let store = new OperationsStore(path, key);
  const gateStore = new SqliteGateStore(':memory:');
  try {
    connect(store, 'primary');
    jobs(store, 'primary', 130);
    const starting = serviceFor(store, gateStore);
    await starting.act({ type: 'pause', routeId: 'primary', paused: true, note: 'Pause before restart' }, actor, true);
    await starting.stopHeldQueues();
    assert.equal(counts(store, 'primary').held, 64);
    store.close();
    store = undefined;
    const legacy = new DatabaseSync(path);
    try { legacy.exec('ALTER TABLE ops_routes DROP COLUMN observation_failure'); } finally { legacy.close(); }
    store = new OperationsStore(path, key);
    assert.equal(counts(store, 'primary').queued, 66);
    await serviceFor(store, gateStore).synchronize('restart-monitor');
    assert.equal(counts(store, 'primary').held, 130);
    assert.equal(counts(store, 'primary').queued, 0);
    const audits = [];
    let cursor;
    do {
      const page = store.auditPage({ routeId: 'primary', limit: 100, cursor });
      audits.push(...page.events.filter(({ type }) => type === 'job_held'));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    assert.equal(audits.length, 130);
    assert.equal(new Set(audits.map(({ jobId }) => jobId)).size, 130);
  } finally {
    store?.close();
    gateStore.close();
    await rm(directory, { recursive: true, force: true });
  }
});
