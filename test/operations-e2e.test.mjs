import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fixtureIntakeToken, startDaleelOperations } from '../scripts/operations.mjs';
import { verifyHandoverEvidence } from '../dist/index.js';

const routeId = 'support-triage';
const endpoints = {
  snapshot: '/v1/operations/snapshot',
  action: '/v1/operations/action',
  intake: '/v1/operations/intake',
  evidence: `/v1/operations/evidence?routeId=${routeId}`,
};

async function request(origin, endpoint, token, data) {
  const response = await fetch(new URL(endpoint, origin), {
    ...(data !== undefined && { method: 'POST', body: JSON.stringify(data) }),
    headers: {
      ...(token && { authorization: `Bearer ${token}` }),
      ...(data !== undefined && { 'content-type': 'application/json' }),
    },
    redirect: 'error', signal: AbortSignal.timeout(15_000),
  });
  return { status: response.status, ok: response.ok, value: await response.json() };
}

function mustSucceed(response) {
  assert(response.ok, JSON.stringify(response));
  return response.value;
}

async function withOperationsTestDirectory(run) {
  const root = path.resolve(os.tmpdir());
  const directory = await mkdtemp(path.join(root, 'daleel-operations-e2e-'));
  try { return await run(directory); }
  finally {
    assert.equal(path.dirname(path.resolve(directory)), root);
    await rm(directory, { recursive: true, force: true });
  }
}

test('workspace snapshots retain authorized route state without including jobs or audit history', async () => {
  await withOperationsTestDirectory(async (directory) => {
    const token = 'fixture-workspace-observer-token-1234';
    const operators = path.join(directory, 'operators.json');
    await writeFile(operators, JSON.stringify([{ id: 'workspace-observer', role: 'observer', token }]));
    const running = await startDaleelOperations({ directory, port: 0, env: { DALEEL_OPERATIONS_OPERATORS_FILE: operators } });
    try {
      mustSucceed(await request(running.origin, endpoints.intake, fixtureIntakeToken, {
        requestId: 'workspace:queue', subject: 'Workspace queue fixture', payload: { sourceId: 'workspace-fixture' },
      }));
      const workspaceEndpoint = endpoints.snapshot + '?summary=workspace';
      const [workspace, compact, full] = await Promise.all([workspaceEndpoint, endpoints.snapshot + '?summary=compact', endpoints.snapshot]
        .map(async (endpoint) => mustSucceed(await request(running.origin, endpoint, token))));
      assert.deepEqual(workspace, { ...compact, audit: [] });
      assert.ok(compact.audit.length > 0);
      assert.equal(full.jobs.length, 1);
      assert.deepEqual(workspace.routes.map(({ id }) => id), [routeId]);
      assert.equal((await request(running.origin, workspaceEndpoint, fixtureIntakeToken)).status, 401);
      assert.equal((await request(running.origin, workspaceEndpoint + '&summary=workspace', token)).status, 400);
      assert.equal((await request(running.origin, endpoints.action + '?summary=workspace', token, { type: 'fixture-advance' })).status, 400);
    } finally {
      await running.close();
    }
  });
});

test('operations intake, custody hold, reviewed approval, selected release, and receipts survive restart', async () => {
  await withOperationsTestDirectory(async (directory) => {
    const env = {};
    let running = await startDaleelOperations({ directory, port: 0, env });
    const read = async () => mustSucceed(await request(running.origin, endpoints.snapshot, running.operatorToken));
    const action = async (data) => mustSucceed(await request(running.origin, endpoints.action, running.operatorToken, data));
    const intake = async (data) => request(running.origin, endpoints.intake, fixtureIntakeToken, data);
    const byRequest = (snapshot, id) => snapshot.jobs.find((job) => job.requestId === id);
    const supplierOrigin = running.fixture.origin;
    const first = { requestId: 'support:001', subject: 'First synthetic ticket', payload: { details: 'fixture confidential body marker 001' } };
    const second = { requestId: 'support:002', subject: 'Second synthetic ticket', payload: { details: 'fixture confidential body marker 002' } };
    const third = { requestId: 'support:003', subject: 'Third synthetic ticket', payload: { details: 'fixture confidential body marker 003' } };

    try {
      assert([401, 403].includes((await request(running.origin, endpoints.snapshot)).status));
      assert([401, 403].includes((await request(running.origin, endpoints.action, fixtureIntakeToken, { type: 'fixture-advance' })).status));
      const original = await read();
      assert.equal(original.mode, 'fixture');
      assert.equal(original.fixtureStage, 'original');
      assert.deepEqual(original.routes.map(({ id }) => id), [routeId]);
      assert.equal(original.routes[0].policy.successor, undefined);
      assert(!JSON.stringify(original).includes(running.fixture.offer.supplierToken));
      assert.equal((await request(running.origin, endpoints.evidence, fixtureIntakeToken)).status, 401);
      assert.equal((await request(running.origin, endpoints.evidence, running.operatorToken)).value.error, 'NO_HANDOVER_EVIDENCE');

      mustSucceed(await intake(first));
      mustSucceed(await intake(first));
      const firstQueue = await read();
      assert.equal(firstQueue.jobs.length, 1);
      assert(!JSON.stringify(firstQueue).includes(first.payload.details));
      const firstJob = byRequest(firstQueue, first.requestId);
      assert.equal(firstJob.status, 'queued');
      const firstResult = (await action({ type: 'release', routeId, jobIds: [firstJob.id] })).snapshot;
      const deliveredFirst = byRequest(firstResult, first.requestId);
      assert.equal(deliveredFirst.status, 'delivered');
      assert.equal(deliveredFirst.result.status, 'delivered');
      assert.equal(deliveredFirst.result.receiptId, running.fixture.receipts()[0].result.receiptId);

      mustSucceed(await intake(second));
      mustSucceed(await intake(third));
      const transferred = (await action({ type: 'fixture-advance' })).snapshot;
      assert.equal(transferred.fixtureStage, 'transferred');
      assert.equal(byRequest(transferred, second.requestId).status, 'held');
      assert.equal(byRequest(transferred, third.requestId).status, 'held');
      assert.equal(running.fixture.receipts().length, 1);
      const interruptedReview = transferred.routes[0].review;
      assert.equal(interruptedReview.keyHex, null);

      const rebound = (await action({ type: 'fixture-advance' })).snapshot;
      assert.equal(rebound.fixtureStage, 'rebound');
      const currentReview = rebound.routes[0].review;
      assert.equal(currentReview.status, 'held');
      assert.equal(currentReview.owner, interruptedReview.owner);
      assert.match(currentReview.keyHex, /^[a-f0-9]{64}$/);
      const staleApproval = await request(running.origin, endpoints.action, running.operatorToken, {
        type: 'approve', routeId, reviewId: interruptedReview.id, note: 'Reviewed previous fixture checkpoint',
      });
      assert(!staleApproval.ok);

      const approved = (await action({
        type: 'approve', routeId, reviewId: currentReview.id, note: 'Reviewed successor key and service agreement',
      })).snapshot;
      assert.equal(byRequest(approved, second.requestId).status, 'held');
      assert.equal(byRequest(approved, third.requestId).status, 'held');
      assert.equal(running.fixture.receipts().length, 1);
      const afterRelease = (await action({ type: 'release', routeId, jobIds: [byRequest(approved, second.requestId).id] })).snapshot;
      const deliveredSecond = byRequest(afterRelease, second.requestId);
      assert.equal(deliveredSecond.status, 'delivered');
      assert.equal(byRequest(afterRelease, third.requestId).status, 'held');
      assert.equal(running.fixture.receipts().length, 2);
      assert(afterRelease.audit.some(({ note }) => note === 'Reviewed successor key and service agreement'));

      const evidence = mustSucceed(await request(running.origin, endpoints.evidence, running.operatorToken));
      const signed = verifyHandoverEvidence(evidence, evidence.fingerprint);
      assert.equal(signed.mode, 'fixture');
      assert.equal(signed.approval.previousBinding.owner, original.routes[0].policy.enrollment.owner);
      assert.equal(signed.approval.binding.keyHex, currentReview.keyHex);
      assert(signed.timeline.events.some(({ jobId, type, supplierReceiptId }) =>
        jobId === deliveredSecond.id && type === 'job_delivered' && supplierReceiptId === deliveredSecond.result.receiptId));
      const exported = JSON.stringify(signed);
      for (const excluded of [first.requestId, second.requestId, second.subject, second.payload.details, deliveredFirst.result.receiptId,
        'Reviewed successor key and service agreement', running.fixture.offer.supplierToken]) assert(!exported.includes(excluded));
      const evidenceFile = path.join(directory, 'handover.json');
      await writeFile(evidenceFile, JSON.stringify(evidence));
      const verified = JSON.parse(execFileSync(process.execPath, ['scripts/operations-evidence-verify.mjs', evidenceFile,
        '--fingerprint', evidence.fingerprint], { encoding: 'utf8' }));
      assert.equal(verified.verification, 'pinned-issuer');
      assert.deepEqual(verified.document, signed);

      await running.close();
      running = await startDaleelOperations({ directory, port: 0, env });
      assert.equal(running.fixture.origin, supplierOrigin);
      const recalled = await read();
      const reopenedEvidence = mustSucceed(await request(running.origin, endpoints.evidence, running.operatorToken));
      assert.equal(reopenedEvidence.fingerprint, evidence.fingerprint);
      assert.deepEqual(verifyHandoverEvidence(reopenedEvidence, evidence.fingerprint).timeline, signed.timeline);
      assert.equal(recalled.fixtureStage, 'rebound');
      assert.equal(byRequest(recalled, first.requestId).result.receiptId, deliveredFirst.result.receiptId);
      assert.equal(byRequest(recalled, second.requestId).result.receiptId, deliveredSecond.result.receiptId);
      assert.equal(byRequest(recalled, third.requestId).status, 'held');
      assert.equal(running.fixture.receipts().length, 2);
      const afterRestart = (await action({ type: 'release', routeId, jobIds: [byRequest(recalled, third.requestId).id] })).snapshot;
      assert.equal(byRequest(afterRestart, third.requestId).status, 'delivered');
      assert.equal(running.fixture.receipts().length, 3);
      assert(new Set(running.fixture.receipts().map(({ requestId }) => requestId)).size === 3);

      const withdrawn = { requestId: 'support:withdrawn', subject: 'Withdrawn synthetic ticket', payload: { private: 'withdrawn payload' } };
      await action({ type: 'pause', routeId, paused: true, note: 'Stop dispatch during vendor exit' });
      const { id: withdrawnId } = mustSucceed(await intake(withdrawn));
      const closed = (await action({ type: 'resolve', jobId: withdrawnId, resolution: 'closed', note: 'Vendor exit' })).snapshot;
      assert.equal(byRequest(closed, withdrawn.requestId).status, 'closed');
      assert(closed.audit.some(({ type, jobId }) => type === 'job_closed' && jobId === withdrawnId));
      await action({ type: 'pause', routeId, paused: false, note: 'Approve other work' });
      await action({ type: 'release', routeId, jobIds: [withdrawnId] });
      const retriedWithdrawal = mustSucceed(await intake(withdrawn));
      assert.equal(retriedWithdrawal.duplicate, true);
      assert.equal(retriedWithdrawal.status, 'closed');
      assert.equal(running.fixture.receipts().length, 3);
    } finally {
      await running.close();
    }
  });
});

test('the deployed profile refuses a loopback fixture supplier allowlist and requires a production operator token', async () => {
  const baseEnvironment = { DALEEL_OPERATIONS_TENANT_ID: 'testnet-operations' };
  await assert.rejects(startDaleelOperations({ profile: 'testnet', env: baseEnvironment }), /DALEEL_OPERATIONS_TOKEN/);
  await assert.rejects(startDaleelOperations({
    profile: 'testnet', env: {
      ...baseEnvironment, DALEEL_OPERATIONS_TOKEN: 'a-unique-production-operator-secret-0123456789',
      DALEEL_OPERATIONS_SUPPLIER_ORIGINS: 'http://127.0.0.1:5111',
    },
  }), /supplier origin must use HTTPS/i);
});

test('operators can filter and page queue jobs with compact action and summary responses', async () => {
  await withOperationsTestDirectory(async (directory) => {
    const running = await startDaleelOperations({ directory, port: 0, env: {} });
    const read = (path, token = running.operatorToken) => request(running.origin, path, token);
    const action = (data) => request(running.origin, `${endpoints.action}?summary=compact`, running.operatorToken, data);
    const queue = '/v1/operations/queue';
    try {
      for (let i = 0; i < 3; i++) {
        const data = { type: 'enqueue', routeId, requestId: `queue-page:${i}`, subject: 'Synthetic ticket', payload: {} };
        assert.deepEqual(mustSucceed(await action(data)).snapshot.jobs, []);
      }
      assert.deepEqual(mustSucceed(await read(`${endpoints.snapshot}?summary=compact`)).jobs, []);
      assert.equal(mustSucceed(await read(endpoints.snapshot)).jobs.length, 3);
      assert.equal((await read(queue, fixtureIntakeToken)).status, 401);
      assert.equal((await read(`${queue}?routeId=missing`)).status, 404);
      assert.equal((await read(`${queue}?status=invalid`)).value.error, 'INVALID_QUERY');
      assert.equal((await read(`${queue}?limit=101`)).value.error, 'INVALID_QUERY');
      assert.equal((await read(`${queue}?limit=2&limit=3`)).value.error, 'INVALID_QUERY');
      const filtered = `${queue}?routeId=${routeId}&status=queued&limit=2`;
      const first = mustSucceed(await read(filtered));
      assert.equal(first.counts.queued, 3);
      assert.equal(first.jobs.length, 2);
      assert(first.nextCursor);
      const second = mustSucceed(await read(`${filtered}&cursor=${first.nextCursor}`));
      assert.equal(second.jobs.length, 1);
      assert(!first.jobs.some(({ id }) => id === second.jobs[0].id));
      assert.equal(second.nextCursor, null);
      assert.equal((await read(`${filtered}&cursor=invalid`)).value.error, 'INVALID_CURSOR');

      const audit = '/v1/operations/audit';
      assert.equal((await read(audit, fixtureIntakeToken)).status, 401);
      assert.equal((await read(`${audit}?routeId=missing`)).status, 404);
      assert.equal((await read(`${audit}?jobId=missing`)).status, 404);
      assert.equal((await read(`${audit}?routeId=${routeId}&extra=1`)).value.error, 'INVALID_QUERY');
      const scoped = mustSucceed(await read(`${audit}?routeId=${routeId}&jobId=${first.jobs[0].id}`));
      assert.deepEqual(scoped.events.map(({ type }) => type), ['job_queued']);
      assert.equal(scoped.nextCursor, null);
      const recent = mustSucceed(await read(`${audit}?routeId=${routeId}&limit=1`));
      const older = mustSucceed(await read(`${audit}?routeId=${routeId}&cursor=${recent.nextCursor}`));
      assert(older.events.every(({ id }) => id < recent.events[0].id));
    } finally {
      await running.close();
    }
  });
});
