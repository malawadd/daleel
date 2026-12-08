import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { OperationsStore } from '../dist/index.js';
import { fleetJobCountsSql, routeJobCountsSql } from '../dist/operations/job-counts.js';
import { startDaleelOperations } from '../scripts/operations.mjs';
import { backupOperationsState, restoreOperationsState } from '../scripts/operations-state.mjs';

const key = Buffer.alloc(32, 47);
const tenantId = 'job-counts-pilot';
const checkpoint = { height: '11', hash: 'a'.repeat(64), timeMs: 1 };
const marker = 'rollup-probe';
const counts = (updates = {}) => ({ queued: 0, held: 0, dispatching: 0, delivered: 0, uncertain: 0, closed: 0, ...updates });
const withoutRollup = `
  DROP TRIGGER ops_job_counts_insert;
  DROP TRIGGER ops_job_counts_delete;
  DROP TRIGGER ops_job_counts_update;
  DROP TABLE ops_job_status_counts;
`;

async function workspace(run) {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-job-counts-'));
  try { await run(directory); }
  finally {
    assert.equal(dirname(resolve(directory)), root);
    await rm(directory, { recursive: true, force: true });
  }
}

function connect(store, routeId) {
  store.createRoute({ name: routeId, supplierToken: 'synthetic-queue-test-supplier-token', policy: {
    routeId, action: 'classify', origin: 'https://supplier.example', chainId: 'ccd:synthetic', tokenId: '1', expiresAt: Date.now() + 600_000,
    enrollment: { owner: 'synthetic-owner', checkpoint, keyHex: 'b'.repeat(64) },
  } }, marker);
}

function input(routeId, requestId) {
  return { routeId, requestId, subject: 'Synthetic job count test', payload: { ticketId: requestId } };
}

function enqueue(store, routeId, requestId) {
  return store.enqueue(input(routeId, requestId), marker).job;
}

function fleetOf(store, routeId) {
  return store.fleet().routes.find((route) => route.routeId === routeId);
}

function open(path, run) {
  const database = new DatabaseSync(path);
  try { return run(database); }
  finally { database.close(); }
}

test('startup backfills old job rows once after checking the key and uses covering probes for oldest work', () => workspace(async (directory) => {
  const path = join(directory, 'operations.sqlite');
  let now = 10;
  let store = new OperationsStore(path, key, () => now);
  try {
    connect(store, 'filled');
    connect(store, 'empty');
    enqueue(store, 'filled', 'oldest');
    now = 20;
    store.holdQueued('filled', { status: 'held', reason: 'Held fixture', evidenceId: 'test-hold' }, marker);
    enqueue(store, 'filled', 'newer');
    const reference = store.fleet();
    store.close();
    store = undefined;
    open(path, (database) => database.exec(withoutRollup));
    assert.throws(() => new OperationsStore(path, Buffer.alloc(32, 48)), { code: 'INVALID_STORE_KEY' });
    open(path, (database) => {
      assert.equal(database.prepare("SELECT name FROM sqlite_schema WHERE name = 'ops_job_status_counts'").get(), undefined);
    });
    store = new OperationsStore(path, key, () => now);
    assert.deepEqual(store.fleet(), reference);
    assert.deepEqual(store.queue({ routeId: 'filled' }).counts, counts({ held: 1, queued: 1 }));
    assert.deepEqual(store.queue().counts, counts({ held: 1, queued: 1 }));
    open(path, (database) => {
      const plan = database.prepare('EXPLAIN QUERY PLAN ' + fleetJobCountsSql).all().map(({ detail }) => detail);
      assert(plan.some((step) => step.includes('SEARCH ops_jobs USING COVERING INDEX ops_jobs_by_route_status_creation')));
      assert(!plan.some((step) => step.includes('SCAN ops_jobs')));
      const scoped = database.prepare('EXPLAIN QUERY PLAN ' + routeJobCountsSql).all('filled').map(({ detail }) => detail);
      assert(scoped.some((step) => step.includes('SEARCH ops_job_status_counts USING PRIMARY KEY')));
      database.exec("CREATE TRIGGER reject_recount BEFORE DELETE ON ops_job_status_counts BEGIN SELECT RAISE(ABORT, 'Unexpected full recount'); END");
    });
    store.close();
    store = undefined;
    store = new OperationsStore(path, key, () => now);
    assert.deepEqual(store.fleet(), reference);
  } finally { store?.close(); }
}));

test('job changes, moves, deletes and failed writes leave exact transactional counts', () => workspace(async (directory) => {
  const path = join(directory, 'operations.sqlite');
  const store = new OperationsStore(path, key, () => 50);
  try {
    connect(store, 'original');
    connect(store, 'destination');
    const queued = enqueue(store, 'original', 'initial');
    assert(store.enqueue(input('original', 'initial'), marker).duplicate);
    assert.deepEqual(fleetOf(store, 'original').counts, counts({ queued: 1 }));
    open(path, (database) => {
      database.exec("CREATE TRIGGER reject_test_audit BEFORE INSERT ON ops_audit WHEN NEW.kind = 'job_queued' BEGIN SELECT RAISE(ABORT, 'Synthetic audit failure'); END");
    });
    assert.throws(() => enqueue(store, 'original', 'rejected'), /Synthetic audit failure/);
    assert.deepEqual(store.queue({ routeId: 'original' }).counts, counts({ queued: 1 }));
    assert.equal(store.queue().jobs.length, 1);

    const claim = store.claim(queued.id, marker);
    assert.deepEqual(fleetOf(store, 'original').counts, counts({ dispatching: 1 }));
    store.settle(queued.id, claim.claimId, { status: 'uncertain', reason: 'UNAVAILABLE', evidenceId: 'test-uncertain' }, marker);
    assert.deepEqual(fleetOf(store, 'original').counts, counts({ uncertain: 1 }));

    open(path, (database) => {
      const countAt = (route, status) => database.prepare(
        'SELECT job_count AS count FROM ops_job_status_counts WHERE route_id = ? AND status = ?',
      ).get(route, status)?.count ?? 0;
      database.exec('BEGIN IMMEDIATE');
      database.prepare("UPDATE ops_jobs SET route_id = 'destination', status = 'held' WHERE id = ?").run(queued.id);
      assert.equal(countAt('original', 'uncertain'), 0);
      assert.equal(countAt('destination', 'held'), 1);
      assert.deepEqual(fleetOf(store, 'original').counts, counts({ uncertain: 1 }));
      assert.deepEqual(fleetOf(store, 'destination').counts, counts());
      database.exec('ROLLBACK');
      assert.equal(countAt('original', 'uncertain'), 1);
      assert.equal(countAt('destination', 'held'), 0);
    });

    store.resolve(queued.id, 'closed', marker, 'Closed without redrive');
    assert.deepEqual(fleetOf(store, 'original').counts, counts({ closed: 1 }));
    assert.equal(fleetOf(store, 'original').oldestOpenAt, null);
    open(path, (database) => {
      database.exec('BEGIN IMMEDIATE');
      database.prepare('DELETE FROM ops_audit WHERE job_id = ?').run(queued.id);
      database.prepare('DELETE FROM ops_jobs WHERE id = ?').run(queued.id);
      database.exec('COMMIT');
    });
    assert.deepEqual(store.queue({ routeId: 'original' }).counts, counts());
    assert.deepEqual(fleetOf(store, 'original').counts, counts());
  } finally { store.close(); }
}));

test('an abruptly interrupted write preserves both the last committed job state and its counts', () => workspace(async (directory) => {
  const path = join(directory, 'operations.sqlite');
  let store = new OperationsStore(path, key, () => 10);
  let child;
  let exited;
  try {
    connect(store, 'custody');
    const { id } = enqueue(store, 'custody', 'before-crash');
    store.close();
    store = undefined;
    const program = `
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(process.argv[1]);
      db.prepare("UPDATE ops_jobs SET status = 'held' WHERE id = ?").run(process.argv[2]);
      db.exec('BEGIN IMMEDIATE');
      db.prepare("UPDATE ops_jobs SET status = 'uncertain' WHERE id = ?").run(process.argv[2]);
      process.stdout.write('uncommitted\\n');
      setInterval(() => {}, 1000);
    `;
    child = spawn(process.execPath, ['--input-type=module', '-e', program, path, id], { stdio: ['ignore', 'pipe', 'ignore'] });
    exited = once(child, 'exit');
    const [message] = await Promise.race([
      once(child.stdout, 'data', { signal: AbortSignal.timeout(7000) }),
      exited.then(() => { throw new Error('The writer stopped before reaching the uncommitted update.'); }),
    ]);
    assert.match(message.toString(), /uncommitted/);
    child.kill();
    await exited;
    store = new OperationsStore(path, key);
    assert.equal(store.getJob(id).status, 'held');
    const route = fleetOf(store, 'custody');
    assert.deepEqual(route.counts, counts({ held: 1 }));
    assert.equal(route.oldestOpenAt, 10);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
      await exited;
    }
    store?.close();
  }
}));

test('current and older paired backups restore equivalent exact counts while pausing routes', () => workspace(async (directory) => {
  const source = join(directory, 'source');
  const running = await startDaleelOperations({
    profile: 'testnet', directory: source, port: 0, env: {
      DALEEL_OPERATIONS_TENANT_ID: tenantId,
      DALEEL_OPERATIONS_TOKEN: 'synthetic-operations-counts-backup-token',
      DALEEL_OPERATIONS_STORAGE_KEY: key.toString('hex'),
      DALEEL_OPERATIONS_SUPPLIER_ORIGINS: 'https://supplier.example',
      DALEEL_GRPC_HOST: '127.0.0.1',
      DALEEL_GRPC_PORT: '1',
    },
  });
  await running.close();
  const path = join(source, 'operations.sqlite');
  const original = new OperationsStore(path, key, () => 10);
  try {
    connect(original, 'backup-route');
    const terminal = enqueue(original, 'backup-route', 'terminal');
    original.resolve(terminal.id, 'closed', marker, 'Closed fixture');
    enqueue(original, 'backup-route', 'waiting');
  } finally { original.close(); }
  for (const kind of ['current', 'legacy']) {
    if (kind === 'legacy') open(path, (database) => database.exec(withoutRollup));
    const bundle = join(directory, kind);
    const restored = join(directory, kind + '-restored');
    await backupOperationsState({ directory: source, out: bundle, key });
    const result = await restoreOperationsState({ bundle, directory: restored, key });
    assert.equal(result.paused, 1);
    const store = new OperationsStore(join(restored, 'operations.sqlite'), key);
    try {
      assert.equal(store.getRoute('backup-route').paused, true);
      assert.deepEqual(fleetOf(store, 'backup-route').counts, counts({ queued: 1, closed: 1 }));
      assert.equal(fleetOf(store, 'backup-route').oldestOpenAt, 10);
      enqueue(store, 'backup-route', 'after-restore');
      assert.deepEqual(store.queue().counts, counts({ queued: 2, closed: 1 }));
    } finally { store.close(); }
  }
}));
