import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DaleelOperations, OperationsStore, SqliteGateStore } from '../dist/index.js';

test('durable intake batches isolate validation failures and roll back storage failures', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'daleel-batched-intake-'));
  const path = join(directory, 'operations.sqlite');
  const key = Buffer.alloc(32, 61);
  const actor = 'integration:source';
  let store = new OperationsStore(path, key);
  const fixture = new DatabaseSync(path);
  const gateStore = new SqliteGateStore(':memory:');
  t.after(async () => {
    fixture.close();
    gateStore.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const checkpoint = { height: '1', hash: 'a'.repeat(64), timeMs: Date.now() };
  store.createRoute({ name: 'Source', supplierToken: 'synthetic-supplier-credential',
    intakeContract: { version: 1, fields: [{ name: 'ticketId', type: 'string', required: true, maxBytes: 100 }] },
    policy: { routeId: 'source', chainId: 'ccd:synthetic', tokenId: '1', origin: 'https://supplier.invalid', action: 'classify',
      enrollment: { owner: 'old-owner', keyHex: 'b'.repeat(64), checkpoint }, expiresAt: checkpoint.timeMs + 600_000 },
  }, 'operator');
  assert.equal(store.setPaused('source', 1, true, 'operator', 'Pause source delivery'), true);
  const service = new DaleelOperations({ store, gateStore, mode: 'testnet', tenantId: 'test-buyer', allowedSupplierOrigins: [],
    chain: { async read() { throw new Error('The test runs offline'); } } });
  const enqueue = (requestId, payload = { ticketId: requestId }) =>
    service.enqueueIntake({ routeId: 'source', requestId, subject: 'Synthetic request', payload }, actor);

  const unmatched = assert.rejects(enqueue('unmatched', { unexpected: true }), { code: 'INTAKE_CONTRACT_MISMATCH' });
  const [original, replay] = await Promise.all([enqueue('original'), enqueue('original'), unmatched]);
  assert.equal(original.job.status, 'held');
  assert.equal(replay.job.id, original.job.id);
  assert.equal(replay.duplicate, true);
  await assert.rejects(enqueue('original', { ticketId: 'changed' }), { code: 'REQUEST_CONFLICT' });

  fixture.exec("CREATE TRIGGER reject_intake BEFORE INSERT ON ops_jobs WHEN NEW.request_id = 'fail' BEGIN SELECT RAISE(ABORT, 'Injected SQLite failure'); END");
  const results = await Promise.allSettled([enqueue('first'), enqueue('fail'), enqueue('last')]);
  assert(results.every(({ status }) => status === 'rejected'));
  for (const id of ['first', 'fail', 'last']) assert.equal(store.getJobByRequestId('source', id), undefined);
  assert.equal(store.queue({ routeId: 'source' }).counts.held, 1);
  assert.equal(store.auditPage({ routeId: 'source' }).events.filter(({ type }) => type === 'job_queued').length, 1);
  fixture.exec('DROP TRIGGER reject_intake');
  const retry = await enqueue('first');

  const admitted = Array.from({ length: 128 }, (_, i) => enqueue('admitted-' + i));
  await assert.rejects(enqueue('overflow'), { status: 503, code: 'INTAKE_BUSY' });
  await Promise.all(admitted);
  assert.equal(store.getJobByRequestId('source', 'overflow'), undefined);
  assert.equal((await enqueue('overflow')).duplicate, false);

  store.close();
  store = new OperationsStore(path, key);
  assert.equal(store.queue({ routeId: 'source' }).counts.held, 131);
  assert.equal(store.getJobByRequestId('source', 'first').id, retry.job.id);
  assert.deepEqual(store.auditPage({ routeId: 'source', jobId: original.job.id }).events.map((event) => [event.type, event.actor]),
    [['job_held', actor], ['job_queued', actor]]);
});
