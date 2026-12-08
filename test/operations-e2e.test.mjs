import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fixtureIntakeToken, startDaleelOperations } from '../scripts/operations.mjs';

const routeId = 'support-triage';
const endpoints = {
  snapshot: '/v1/operations/snapshot',
  action: '/v1/operations/action',
  intake: '/v1/operations/intake',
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

      await running.close();
      running = await startDaleelOperations({ directory, port: 0, env });
      assert.equal(running.fixture.origin, supplierOrigin);
      const recalled = await read();
      assert.equal(recalled.fixtureStage, 'rebound');
      assert.equal(byRequest(recalled, first.requestId).result.receiptId, deliveredFirst.result.receiptId);
      assert.equal(byRequest(recalled, second.requestId).result.receiptId, deliveredSecond.result.receiptId);
      assert.equal(byRequest(recalled, third.requestId).status, 'held');
      assert.equal(running.fixture.receipts().length, 2);
      const afterRestart = (await action({ type: 'release', routeId, jobIds: [byRequest(recalled, third.requestId).id] })).snapshot;
      assert.equal(byRequest(afterRestart, third.requestId).status, 'delivered');
      assert.equal(running.fixture.receipts().length, 3);
      assert(new Set(running.fixture.receipts().map(({ requestId }) => requestId)).size === 3);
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
