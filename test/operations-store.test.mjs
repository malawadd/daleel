import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { OperationsStore } from '../dist/operations/store.js';

const start = Date.UTC(2026, 11, 8, 9, 30);
const key = randomBytes(32);
const checkpoint = (height) => ({ height: String(height), hash: String(height).padStart(64, '0'), timeMs: start + height });
const connect = (routeId = 'support-eu') => ({
  name: `Test ${routeId}`,
  policy: {
    routeId, action: 'classify', origin: 'https://supplier.example', chainId: 'ccd:testnet', tokenId: '12',
    enrollment: { checkpoint: checkpoint(1), owner: 'original-fixture', keyHex: 'a'.repeat(64) }, expiresAt: start + 600_000,
  },
  supplierToken: 'test-only-supplier-bearer-never-publish',
});
const payload = { message: 'private ticket test body', metadata: { urgency: 2, channel: 'email' } };
const input = (requestId = 'request-1', routeId = 'support-eu') => ({ routeId, requestId, subject: 'private test ticket subject', payload });
const held = { status: 'held', reason: 'OWNER_CHANGED', evidenceId: 'hold-evidence', checkpoint: checkpoint(3) };
const delivered = { status: 'delivered', evidenceId: 'delivery-evidence', receiptId: 'supplier-receipt-1', checkpoint: checkpoint(4) };

async function fixtureDatabase(run) {
  const directory = await mkdtemp(join(tmpdir(), 'daleel-operations-test-'));
  const path = join(directory, 'operations.sqlite');
  try {
    await run(path);
  } finally {
    await Promise.all(['', '-wal', '-shm'].map((suffix) => rm(path + suffix, { force: true })));
    await rmdir(directory);
  }
}

test('intake is idempotent by route and exact canonical ticket content', () => {
  const store = new OperationsStore(':memory:', key, () => start);
  try {
    store.createRoute(connect(), 'reviewer');
    store.createRoute(connect('support-us'), 'reviewer');
    const first = store.enqueue(input(), 'intake');
    const reordered = store.enqueue({
      ...input(), payload: { metadata: { channel: 'email', urgency: 2 }, message: 'private ticket test body' },
    }, 'intake');
    assert.equal(first.duplicate, false);
    assert.equal(reordered.duplicate, true);
    assert.deepEqual(reordered.job, first.job);
    assert.throws(() => store.enqueue({ ...input(), payload: { ...payload, tampered: true } }, 'test'), { code: 'REQUEST_CONFLICT' });
    const secondRoute = store.enqueue(input('request-1', 'support-us'), 'intake');
    assert.notEqual(secondRoute.job.id, first.job.id);
    assert.throws(() => store.enqueue(input('request-1', 'missing'), 'test'), { code: 'ROUTE_NOT_FOUND' });
    assert.equal(store.listJobs().length, 2);
    assert.ok(!JSON.stringify(store.listJobs()).includes(payload.message));
    assert.ok(!JSON.stringify(store.listRoutes()).includes(connect().supplierToken));
    assert.equal(store.listAudit().filter(({ type }) => type === 'job_queued').length, 2);
  } finally {
    store.close();
  }
});

test('queue pages retain older held jobs with tied timestamps and route-wide status counts', () => {
  const store = new OperationsStore(':memory:', key, () => start);
  try {
    store.createRoute(connect(), 'reviewer');
    store.createRoute(connect('support-us'), 'reviewer');
    const older = Array.from({ length: 207 }, (_, i) => store.enqueue(input(`held:${i}`), 'intake').job);
    store.holdQueued('support-eu', held, 'system');
    store.enqueue(input('other-route', 'support-us'), 'intake');
    store.enqueue(input('newer-queued'), 'intake');
    const query = { routeId: 'support-eu', status: 'held', limit: 50 };
    let page = store.queue(query);
    assert.deepEqual(page.counts, { queued: 1, held: 207, dispatching: 0, delivered: 0, uncertain: 0, closed: 0 });
    assert.throws(() => store.queue({ ...query, status: 'queued', cursor: page.nextCursor }), { code: 'INVALID_CURSOR' });
    const collected = page.jobs.map(({ id }) => id);
    while (page.nextCursor) {
      page = store.queue({ ...query, cursor: page.nextCursor });
      collected.push(...page.jobs.map(({ id }) => id));
    }
    assert.deepEqual(collected, older.map(({ id }) => id).sort().reverse());
    assert.equal(store.queue().counts.queued, 2);
    assert.equal(store.queue({ status: 'held' }).jobs.length, 30);
    assert.throws(() => store.queue({ limit: 101 }), { code: 'INVALID_LIMIT' });
  } finally {
    store.close();
  }
});

test('audit pages stay scoped and stable as newer work enters the queue', () => {
  const store = new OperationsStore(':memory:', key, () => start);
  try {
    store.createRoute(connect(), 'reviewer');
    store.createRoute(connect('support-us'), 'reviewer');
    const { job } = store.enqueue(input('original'), 'intake');
    store.holdQueued(job.routeId, held, 'observer');
    for (let i = 0; i < 32; i++) store.enqueue(input(`unrelated:${i}`, 'support-us'), 'intake');
    const route = store.auditPage({ routeId: job.routeId, limit: 1 });
    assert.deepEqual(route.events.map(({ type }) => type), ['job_held']);
    assert(route.nextCursor);
    assert.throws(() => store.auditPage({ routeId: 'support-us', cursor: route.nextCursor }), { code: 'INVALID_CURSOR' });
    assert.throws(() => store.auditPage({ routeId: 'support-us', jobId: job.id }), { code: 'JOB_NOT_FOUND' });
    store.enqueue(input('newer'), 'intake');
    const next = store.auditPage({ routeId: job.routeId, cursor: route.nextCursor });
    assert.deepEqual(next.events.map(({ type }) => type), ['job_queued', 'route_connected']);
    const jobPage = store.auditPage({ routeId: job.routeId, jobId: job.id });
    assert.deepEqual(jobPage.events.map(({ jobId }) => jobId), [job.id, job.id]);
    assert(!JSON.stringify(jobPage).includes(job.subject));
  } finally {
    store.close();
  }
});

test('closing held work erases its queued envelope and closing cannot interrupt a claimed send', async () => {
  await fixtureDatabase(async (path) => {
    const store = new OperationsStore(path, key, () => start);
    try {
      store.createRoute(connect(), 'reviewer');
      const { job: sending } = store.enqueue(input('in-flight'), 'intake');
      const { job: waiting } = store.enqueue(input('close-while-held'), 'intake');
      assert(store.claim(sending.id, 'operator'));
      assert.equal(store.resolve(sending.id, 'closed', 'operator', 'Cannot cancel an in-flight send'), undefined);
      assert.equal(store.holdQueued(waiting.routeId, held, 'observer'), 1);
      assert.equal(store.resolve(waiting.id, 'closed', 'operator', 'Retiring route').status, 'closed');
      assert.equal(store.claim(waiting.id, 'operator'), undefined);
      const readOnly = new DatabaseSync(path, { readOnly: true });
      try {
        assert.equal(readOnly.prepare('SELECT payload FROM ops_jobs WHERE id = ?').get(waiting.id).payload, null);
      } finally { readOnly.close(); }
    } finally {
      store.close();
    }
  });
});

test('expired claims recover a confirmed delivery from the gate and retain ambiguity for an incomplete send', () => {
  let clock = start;
  const store = new OperationsStore(':memory:', key, () => clock);
  try {
    store.createRoute(connect(), 'reviewer');
    const { job: confirmed } = store.enqueue(input('confirmed'), 'intake');
    const { job: ambiguous } = store.enqueue(input('ambiguous'), 'intake');
    for (const job of [confirmed, ambiguous]) assert(store.claim(job.id, 'operator'));
    const recorded = { ...delivered, receiptSource: 'supplier_signature' };
    const incomplete = { status: 'uncertain', evidenceId: 'pending-send', reason: 'DELIVERY_RECONCILIATION_REQUIRED', checkpoint: checkpoint(5) };
    const lookup = (_, requestId) => requestId === confirmed.requestId ? recorded : incomplete;
    assert.equal(store.recoverExpiredClaims('system', lookup), 0);
    clock += 180_001;
    assert.equal(store.recoverExpiredClaims('system', lookup), 2);
    assert.deepEqual(store.getJob(confirmed.id).result, recorded);
    assert.equal(store.getJob(confirmed.id).status, 'delivered');
    assert.equal(store.getJob(ambiguous.id).status, 'uncertain');
    assert.equal(store.getJob(ambiguous.id).result.evidenceId, incomplete.evidenceId);
    assert.deepEqual(store.getJob(ambiguous.id).result.checkpoint, incomplete.checkpoint);
    assert.equal(store.recoverExpiredClaims('system', lookup), 0);
    assert.equal(store.claim(ambiguous.id, 'operator'), undefined);
  } finally {
    store.close();
  }
});

test('ticket subject and body, supplier bearer, and operator note stay protected in the database file', async () => {
  await fixtureDatabase(async (path) => {
    const note = 'private reviewer note for customer audit test';
    const store = new OperationsStore(path, key, () => start);
    try {
      store.createRoute(connect(), 'reviewer');
      store.enqueue(input(), 'intake');
      assert.equal(store.setPaused('support-eu', 1, true, 'reviewer', note), true);
      assert.equal(store.getSupplierToken('support-eu'), connect().supplierToken);
    } finally {
      store.close();
    }
    const bytes = await readFile(path);
    for (const secret of [payload.message, input().subject, connect().supplierToken, note]) {
      assert.equal(bytes.includes(Buffer.from(secret)), false);
    }
    assert.throws(() => new OperationsStore(path, randomBytes(32)), { code: 'INVALID_STORE_KEY' });
    const reopened = new OperationsStore(path, key, () => start);
    try {
      assert.equal(reopened.listJobs()[0].subject, input().subject);
      assert.equal(reopened.listAudit()[0].note, note);
      assert.equal(reopened.getSupplierToken('support-eu'), connect().supplierToken);
    } finally {
      reopened.close();
    }
  });
});

test('ciphertext is bound to each ticket and supplier route', async () => {
  await fixtureDatabase((path) => {
    const store = new OperationsStore(path, key, () => start);
    const editor = new DatabaseSync(path);
    try {
      store.createRoute(connect(), 'reviewer');
      store.createRoute(connect('support-us'), 'reviewer');
      const first = store.enqueue(input('request-1'), 'intake').job;
      const second = store.enqueue(input('request-2'), 'intake').job;
      const claim = store.claim(first.id, 'reviewer');
      assert.ok(claim);
      editor.prepare('UPDATE ops_jobs SET payload = (SELECT payload FROM ops_jobs WHERE id = ?) WHERE id = ?').run(second.id, first.id);
      assert.throws(() => store.loadClaimPayload(first.id, claim.claimId), { code: 'STORE_RECORD_UNREADABLE' });
      editor.prepare("UPDATE ops_routes SET supplier_token = (SELECT supplier_token FROM ops_routes WHERE id = 'support-us') WHERE id = 'support-eu'").run();
      assert.throws(() => store.getSupplierToken('support-eu'), { code: 'STORE_RECORD_UNREADABLE' });
    } finally {
      editor.close();
      store.close();
    }
  });
});

test('job ownership claims stay atomic across two SQLite connections, with final receipt and no retained body', async () => {
  await fixtureDatabase((path) => {
    const first = new OperationsStore(path, key, () => start);
    const second = new OperationsStore(path, key, () => start);
    const inspection = new DatabaseSync(path);
    try {
      first.createRoute(connect(), 'manager');
      const { job } = first.enqueue(input(), 'intake');
      const claimed = first.claim(job.id, 'manager');
      assert.ok(claimed);
      assert.equal(second.claim(job.id, 'another-operator'), undefined);
      assert.throws(() => second.loadClaimPayload(job.id, 'different-claim'), { code: 'CLAIM_UNAVAILABLE' });
      assert.deepEqual(first.loadClaimPayload(job.id, claimed.claimId), payload);
      assert.equal(first.settle(job.id, claimed.claimId, delivered, 'manager').status, 'delivered');
      assert.equal(second.getJob(job.id).result.receiptId, delivered.receiptId);
      assert.equal(second.claim(job.id, 'another-operator'), undefined);
      assert.equal(inspection.prepare('SELECT payload FROM ops_jobs WHERE id = ?').get(job.id).payload, null);
      assert.equal(second.enqueue(input(), 'intake').duplicate, true);
      assert.deepEqual(first.listAudit().map(({ type }) => type), ['job_delivered', 'release_started', 'job_queued', 'route_connected']);
    } finally {
      inspection.close();
      first.close();
      second.close();
    }
  });
});

test('a pause blocks new claims and payload loads for claims created before pause', () => {
  const store = new OperationsStore(':memory:', key, () => start);
  try {
    store.createRoute(connect(), 'manager');
    const active = store.enqueue(input('active'), 'intake').job;
    const queued = store.enqueue(input('queued'), 'intake').job;
    const claimed = store.claim(active.id, 'reviewer');
    assert.ok(claimed);
    assert.equal(store.setPaused('support-eu', 1, true, 'manager', 'custody review'), true);
    assert.equal(store.getRoute('support-eu').version, 2);
    assert.equal(store.claim(queued.id, 'reviewer'), undefined);
    assert.throws(() => store.loadClaimPayload(active.id, claimed.claimId), { code: 'CLAIM_UNAVAILABLE' });
    assert.equal(store.setPaused('support-eu', 1, false, 'manager', 'stale action'), false);
    assert.equal(store.setPaused('support-eu', 2, false, 'manager', 'review cleared'), true);
    assert.ok(store.claim(queued.id, 'reviewer'));
  } finally {
    store.close();
  }
});

test('an authority hold records evidence for queued jobs on that route without disturbing the in-flight job', () => {
  const store = new OperationsStore(':memory:', key, () => start);
  try {
    store.createRoute(connect(), 'manager');
    store.createRoute(connect('support-us'), 'manager');
    const active = store.enqueue(input('active'), 'intake').job;
    const queued = store.enqueue(input('queued'), 'intake').job;
    const elsewhere = store.enqueue(input('queued', 'support-us'), 'intake').job;
    const claimed = store.claim(active.id, 'reviewer');
    assert.ok(claimed);
    assert.equal(store.holdQueued('support-eu', held, 'watcher'), 1);
    assert.equal(store.holdQueued('support-eu', held, 'watcher'), 0);
    assert.deepEqual(store.getJob(queued.id).result, held);
    assert.equal(store.getJob(queued.id).status, 'held');
    assert.equal(store.getJob(active.id).status, 'dispatching');
    assert.equal(store.getJob(elsewhere.id).status, 'queued');
    assert.equal(store.listAudit()[0].evidenceId, held.evidenceId);
  } finally {
    store.close();
  }
});

test('review approval binds the stored checkpoint and refuses a stale configuration', () => {
  let now = start;
  const store = new OperationsStore(':memory:', key, () => now);
  try {
    store.createRoute(connect(), 'manager');
    const first = {
      id: 'review-1', status: 'held', reason: 'OWNER_CHANGED', observedAt: now, checkpoint: checkpoint(3),
      owner: 'successor-fixture', keyHex: 'b'.repeat(64), custodyEpoch: 'custody-2', bindingRevision: 'binding-2',
    };
    assert.equal(store.saveReview('support-eu', first, 1), true);
    now += 1;
    const newer = { ...first, id: 'review-2', checkpoint: checkpoint(4), observedAt: now };
    assert.equal(store.saveReview('support-eu', newer, 1), true);
    assert.equal(store.saveReview('support-eu', first, 1), false);
    assert.equal(store.listAudit().filter(({ type }) => type === 'authority_observed').length, 1);
    const approval = {
      owner: first.owner, keyHex: first.keyHex, custodyEpoch: first.custodyEpoch, bindingRevision: first.bindingRevision,
      checkpoint: first.checkpoint, expiresAt: now + 60_000,
    };
    assert.equal(store.approve('support-eu', 1, approval, 'manager', 'stale view'), false);
    const reviewApproval = { ...approval, checkpoint: newer.checkpoint };
    assert.equal(store.approve('support-eu', 1, reviewApproval, 'manager', 'met verified supplier'), true);
    assert.equal(store.saveReview('support-eu', newer, 1), false);
    const route = store.getRoute('support-eu');
    assert.equal(route.version, 2);
    assert.deepEqual(route.policy.reviewedApproval, reviewApproval);
    assert.deepEqual(store.listAudit()[0].approval, reviewApproval);
  } finally {
    store.close();
  }
});

test('a crashed release is uncertain across reopen and cannot retry, including after reconciliation', async () => {
  await fixtureDatabase((path) => {
    let now = start;
    let store = new OperationsStore(path, key, () => now);
    try {
      store.createRoute(connect(), 'manager');
      const { job } = store.enqueue(input(), 'intake');
      const claim = store.claim(job.id, 'reviewer');
      assert.ok(claim);
      store.close();
      store = new OperationsStore(path, key, () => now);
      assert.equal(store.recoverExpiredClaims(), 0);
      now += 180_000;
      assert.equal(store.recoverExpiredClaims(), 1);
      assert.equal(store.getJob(job.id).result.reason, 'RELEASE_INTERRUPTED');
      assert.equal(store.claim(job.id, 'reviewer'), undefined);
      assert.throws(() => store.loadClaimPayload(job.id, claim.claimId), { code: 'CLAIM_UNAVAILABLE' });
      assert.throws(() => store.resolve(job.id, 'completed', 'reviewer', 'supplier evidence'), { code: 'INVALID_RESOLUTION' });
      const reconciled = store.resolve(job.id, 'completed', 'reviewer', 'supplier evidence', 'manual-supplier-receipt');
      assert.equal(reconciled.status, 'delivered');
      assert.equal(reconciled.resolution.receiptId, 'manual-supplier-receipt');
      assert.equal(reconciled.result.status, 'uncertain');
      assert.equal(store.settle(job.id, claim.claimId, delivered, 'reviewer'), undefined);
      assert.equal(store.claim(job.id, 'reviewer'), undefined);
      assert.equal(store.listAudit()[0].type, 'job_resolved');
    } finally {
      store.close();
    }
  });
});
