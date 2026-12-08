import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import {
  createRegistrySupplierAuthority, createSupplierHandler, DaleelOperations, listenOperationsHttp, OperationsStore,
  SqliteGateStore, SqliteSupplierStore, verifyHandoverEvidence,
} from '../dist/index.js';
import { signingPublicKeyHex } from '../dist/protocol.js';
import { dispatchStorageKey } from '../dist/store.js';

const routeId = 'ticket-triage';
const action = 'triage';
const tokenId = '42';
const tenantId = 'buyer';
const chainId = 'ccd:fixture';
const secret = () => randomBytes(32).toString('base64url');

async function stop(server) {
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function setup(t) {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-successor-endpoint-'));
  const resources = [];
  t.after(async () => {
    for (const close of resources.reverse()) await close();
    assert.equal(dirname(resolve(directory)), root);
    await rm(directory, { recursive: true, force: true });
  });
  const key = randomBytes(32);
  const intakeToken = secret();
  const operators = ['admin', 'reviewer', 'dispatcher'].map((role) => ({ id: role, role, token: secret() }));
  const operatorTokens = Object.fromEntries(operators.map(({ id, token }) => [id, token]));
  const keys = Array.from({ length: 3 }, () => generateKeyPairSync('ed25519').privateKey);
  const [originalKey, successorKey, rotatedKey] = keys.map(signingPublicKeyHex);
  const openedAt = Date.now() - 10_000;
  const snapshots = [
    { owner: 'original', keyHex: originalKey, events: [] },
    { owner: 'successor', keyHex: null, events: [{ kind: 'transfer', id: 'transfer', from: 'original', to: 'successor' }] },
    { owner: 'successor', keyHex: successorKey, events: [{ kind: 'reference', id: 'successor-binding', keyHex: successorKey }] },
    { owner: 'successor', keyHex: rotatedKey, events: [{ kind: 'reference', id: 'successor-rotated', keyHex: rotatedKey }] },
  ].map((snapshot, index) => ({
    ...snapshot, active: true,
    checkpoint: { height: String(index + 1), hash: String(index + 1).padStart(64, '0'), timeMs: openedAt + index * 1000 },
  }));
  let height = 0;
  const chain = {
    chainId,
    async read(id, after, until) {
      assert.equal(id, tokenId);
      const end = until ? snapshots.findIndex(({ checkpoint }) => checkpoint.hash === until.hash) : height;
      const start = after ? snapshots.findIndex(({ checkpoint }) => checkpoint.hash === after.hash) : end;
      assert(start >= 0 && start <= end && end <= height);
      return structuredClone({ ...snapshots[end], events: snapshots.slice(start + 1, end + 1).flatMap(({ events }) => events) });
    },
  };
  let stage = 'original';
  const fixture = { stage: () => stage, advance: async () => { stage = ['original', 'transferred', 'rebound'][++height]; } };
  const policy = { routeId, action, chainId, tokenId, expiresAt: openedAt + 86_400_000,
    enrollment: { checkpoint: snapshots[0].checkpoint, owner: 'original', keyHex: originalKey } };
  const endpoint = async (label, runtimeKey) => {
    const token = secret();
    const store = new SqliteSupplierStore(join(directory, `${label}-receipts.sqlite`));
    const gateStore = new SqliteGateStore(join(directory, `${label}-chain.sqlite`));
    const executions = [];
    const calls = [];
    let handler;
    const server = createServer((request, response) => {
      calls.push(request.url);
      handler(request, response);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    resources.push(async () => { await stop(server); store.close(); gateStore.close(); });
    const origin = `http://127.0.0.1:${server.address().port}`;
    const registry = createRegistrySupplierAuthority({ chain, store: gateStore, route: { ...policy, origin },
      tenantIds: [tenantId], maxCheckpointAgeMs: Number.MAX_SAFE_INTEGER });
    handler = createSupplierHandler({ origin, allowLoopbackHttp: true, store, accessToken: token,
      getSigningKey: runtimeKey, authorize: registry.authorize,
      executeJob(context, payload) { executions.push({ context, payload }); },
    });
    return { origin, token, store, executions, calls };
  };
  const original = await endpoint('original', () => keys[0]);
  const successor = await endpoint('successor', () => keys[height === 3 ? 2 : 1]);
  let running;
  const closeOperations = async () => {
    if (!running) return;
    const { server, store, gateStore } = running;
    running = undefined;
    await stop(server);
    store.close();
    gateStore.close();
  };
  resources.push(closeOperations);
  const db = join(directory, 'operations.sqlite');
  const openOperations = async (allowedSupplierOrigins) => {
    const store = new OperationsStore(db, key);
    const gateStore = new SqliteGateStore(join(directory, 'authorization.sqlite'));
    const service = new DaleelOperations({ mode: 'fixture', tenantId, chain, store, gateStore, fixture,
      requireDistinctSuccessorReleaser: true, allowedSupplierOrigins, maxCheckpointAgeMs: Number.MAX_SAFE_INTEGER });
    const server = await listenOperationsHttp({ service, operators, port: 0, intake: [{ routeId, token: intakeToken }] });
    running = { server, store, gateStore, origin: `http://127.0.0.1:${server.address().port}` };
    return running;
  };
  const request = async (operator, endpoint, data, status = 200, error) => {
    const response = await fetch(new URL(`/v1/operations/${endpoint}`, running.origin), {
      headers: { authorization: `Bearer ${operatorTokens[operator] ?? intakeToken}`, ...(data && { 'content-type': 'application/json' }) },
      ...(data && { method: 'POST', body: JSON.stringify(data) }), signal: AbortSignal.timeout(10_000),
    });
    const value = await response.json();
    assert.equal(response.status, status, JSON.stringify(value));
    if (error) assert.equal(value.error, error);
    return value;
  };
  const act = (operator, data, ...expected) => request(operator, 'action', data, ...expected);
  const snapshot = (operator = 'reviewer') => request(operator, 'snapshot');
  const intake = (requestId, status = 201) => request('integration', 'intake', {
    requestId, subject: `Example ${requestId}`, payload: { eventType: 'ticket.created' },
  }, status);
  const observe = async () => (await act('reviewer', { type: 'observe', routeId })).snapshot.routes[0];
  const release = (jobId, ...expected) => act('dispatcher', { type: 'release', routeId, jobIds: [jobId] }, ...expected);
  const stageEndpoint = (route, extra, ...expected) => act('admin', {
    type: 'stage-successor-endpoint', routeId, reviewId: route.review.id, origin: successor.origin, supplierToken: successor.token,
    note: 'Use the new supplier endpoint.', ...extra,
  }, ...expected);
  const approve = (route, extra, ...expected) => act('reviewer', {
    type: 'approve', routeId, reviewId: route.review.id, note: 'Verified the attached runtime.', ...extra,
  }, ...expected);
  const transfer = async () => {
    await act('admin', { type: 'fixture-advance' });
    return (await act('admin', { type: 'fixture-advance' })).snapshot.routes[0];
  };
  await openOperations([original.origin, successor.origin]);
  await act('admin', { type: 'connect', name: 'Ticket triage', policy: { ...policy, origin: original.origin }, supplierToken: original.token,
    intakeContract: { version: 1, fields: [{ name: 'eventType', type: 'string', required: true, maxBytes: 32 }] } });
  return { act, approve, db, directory, intake, observe, original, release, request, stageEndpoint, successor, transfer, snapshot,
    restart: async (origins) => { await closeOperations(); return openOperations(origins); },
    rotateSuccessorKey: () => { height = 3; },
  };
}

test('changed supplier origin and bearer preserve the buyer queue, replay fence, and old receipt across restart', async (t) => {
  const app = await setup(t);
  const { original, successor } = app;
  const { id: oldJob } = await app.intake('original-lost-reply');
  const { id: heldJob } = await app.intake('held-selected');
  const { id: deferredJob } = await app.intake('held-deferred');
  await app.stageEndpoint(await app.observe(), {}, 409, 'SUCCESSOR_CUSTODY_REQUIRED');

  const realFetch = globalThis.fetch;
  const lostReply = t.mock.method(globalThis, 'fetch', async (input, options) => {
    const response = await realFetch(input, options);
    if (String(input) === `${original.origin}/daleel/v1/jobs`) {
      assert.equal(response.status, 200);
      await response.text();
      throw new Error('Simulated loss after the original supplier committed.');
    }
    return response;
  });
  const uncertain = (await app.release(oldJob)).snapshot.jobs.find(({ id }) => id === oldJob);
  assert.equal(uncertain.status, 'uncertain');
  lostReply.mock.restore();
  const originalReceipt = original.store.exportReceipt({ tenantId, routeId, action, requestId: 'original-lost-reply' });
  assert.equal(typeof originalReceipt, 'string');

  const rebound = await app.transfer();
  await app.stageEndpoint(rebound, { origin: 'https://outside.test' }, 409, 'ORIGIN_NOT_ALLOWED');
  await app.act('reviewer', { type: 'stage-successor-endpoint', routeId, reviewId: rebound.review.id,
    origin: successor.origin, supplierToken: successor.token, note: 'A reviewer cannot stage credentials.' }, 403, 'OPERATOR_FORBIDDEN');
  const staged = (await app.stageEndpoint(rebound)).snapshot.routes[0];
  const proposalId = staged.pendingSuccessorEndpoint.id;
  assert.equal(staged.policy.origin, original.origin);
  assert.equal(staged.policy.reviewedApproval, undefined);
  assert.equal(staged.pendingSuccessorEndpoint.origin, successor.origin);
  assert.notEqual(staged.review.id, rebound.review.id);
  assert.equal(staged.intakeContractDigest, rebound.intakeContractDigest);
  assert(!JSON.stringify(await app.snapshot()).includes(successor.token));
  for (const path of [app.db, `${app.db}-wal`]) assert(!(await readFile(path)).includes(Buffer.from(successor.token)));
  await app.release(heldJob);
  assert.deepEqual(successor.calls, []);

  const { store, gateStore } = await app.restart([successor.origin]);
  const reviewed = await app.observe();
  assert.equal(reviewed.pendingSuccessorEndpoint.id, proposalId);
  await app.approve(reviewed, {}, 409, 'SUCCESSOR_ENDPOINT_CHANGED');
  await app.approve(rebound, { successorEndpointId: proposalId }, 409, 'STALE_REVIEW');
  const approved = (await app.approve(reviewed, { successorEndpointId: proposalId })).snapshot.routes[0];
  assert.deepEqual(successor.calls, ['/daleel/v1/proof']);
  assert.equal(approved.pendingSuccessorEndpoint, undefined);
  assert.equal(approved.policy.origin, original.origin);
  assert.equal(approved.policy.reviewedApproval.origin, successor.origin);
  assert.equal(approved.intakeContractDigest, rebound.intakeContractDigest);
  assert.equal(store.getSupplierToken(routeId), successor.token);
  const duplicate = await app.intake('held-selected', 200);
  assert.equal(duplicate.id, heldJob);

  const oldAttempt = gateStore.getSendAttempt(dispatchStorageKey(tenantId, { routeId, action, requestId: 'original-lost-reply' }));
  assert.equal(oldAttempt.challenge.origin, original.origin);
  const originalCalls = [...original.calls];
  const recovered = await app.act('dispatcher', { type: 'reconcile', jobId: oldJob, signedReceipt: originalReceipt });
  assert.equal(recovered.snapshot.jobs.find(({ id }) => id === oldJob).result.evidenceId, uncertain.result.evidenceId);
  assert.deepEqual(original.calls, originalCalls);
  const result = await app.release(heldJob);
  assert.equal(result.snapshot.jobs.find(({ id }) => id === heldJob).status, 'delivered');
  assert.equal(result.snapshot.jobs.find(({ id }) => id === deferredJob).status, 'held');
  assert.deepEqual(successor.executions.map(({ context }) => context.requestId), ['held-selected']);
  assert.deepEqual(original.executions.map(({ context }) => context.requestId), ['original-lost-reply']);
  const evidence = verifyHandoverEvidence(await app.request('reviewer', `evidence?routeId=${routeId}`));
  assert.equal(evidence.route.origin, successor.origin);
  const firstReceipt = result.snapshot.jobs.find(({ id }) => id === heldJob).result.receiptId;
  const audit = await app.request('reviewer', `audit?routeId=${routeId}`);
  assert.deepEqual(audit.events.find(({ type }) => type === 'successor_approved').supplierEndpoint,
    { fromOrigin: original.origin, toOrigin: successor.origin });

  app.rotateSuccessorKey();
  const rotated = await app.observe();
  const renewed = (await app.approve(rotated)).snapshot.routes[0];
  assert.equal(renewed.policy.reviewedApproval.origin, successor.origin);
  assert.equal(store.getSupplierToken(routeId), successor.token);
  const deferredResult = (await app.release(deferredJob)).snapshot.jobs.find(({ id }) => id === deferredJob);
  assert.equal(deferredResult.status, 'delivered');

  const path = `evidence?routeId=${routeId}`;
  const latest = verifyHandoverEvidence(await app.request('reviewer', path));
  const first = verifyHandoverEvidence(await app.request('reviewer', `${path}&approvalEventId=${evidence.approval.eventId}`));
  assert.notEqual(latest.approval.eventId, first.approval.eventId);
  assert.equal(first.approval.eventId, evidence.approval.eventId);
  assert.deepEqual(latest.approval.previousBinding, {
    source: 'prior_approval', owner: first.approval.binding.owner, keyHex: first.approval.binding.keyHex,
    checkpoint: first.approval.binding.checkpoint,
  });
  assert(first.timeline.throughEventId < latest.approval.eventId);
  assert.deepEqual(first.timeline.events.flatMap(({ supplierReceiptId }) => supplierReceiptId ?? []), [firstReceipt]);
  assert.deepEqual(latest.timeline.events.flatMap(({ supplierReceiptId }) => supplierReceiptId ?? []), [deferredResult.result.receiptId]);
  assert(!first.timeline.events.some(({ jobId }) => jobId === oldJob || jobId === deferredJob));

  const nonApprovalId = audit.events.find(({ type }) => type === 'successor_endpoint_staged').id;
  for (const id of [nonApprovalId, 99_999]) {
    await app.request('reviewer', `${path}&approvalEventId=${id}`, undefined, 404, 'HANDOVER_APPROVAL_NOT_FOUND');
  }
  const otherRoute = 'other-route';
  store.createRoute({ name: otherRoute, supplierToken: secret(), policy: {
    ...store.getRoute(routeId).policy, routeId: otherRoute, reviewedApproval: undefined,
  } }, 'fixture-operator');
  await app.request('reviewer', `evidence?routeId=${otherRoute}&approvalEventId=${evidence.approval.eventId}`,
    undefined, 404, 'HANDOVER_APPROVAL_NOT_FOUND');
  await app.request('integration', `${path}&approvalEventId=${evidence.approval.eventId}`, undefined, 401, 'UNAUTHORIZED');
  for (const invalid of ['', '01', '-1', '1.0', '9007199254740992', '1&approvalEventId=2', `1&routeId=${routeId}`]) {
    await app.request('reviewer', `${path}&approvalEventId=${invalid}`, undefined, 400, 'INVALID_QUERY');
  }
});

test('replaced, canceled, and expired endpoint proposals never authorize a supplier or reuse a staged secret', async (t) => {
  const app = await setup(t);
  const review = await app.transfer();
  const wrong = (await app.stageEndpoint(review, { supplierToken: secret() })).snapshot.routes[0];
  await app.approve(wrong, { successorEndpointId: wrong.pendingSuccessorEndpoint.id }, 409, 'SUPPLIER_PROOF_UNVERIFIED');
  const staged = (await app.stageEndpoint(await app.observe())).snapshot.routes[0];
  const pending = staged.pendingSuccessorEndpoint;
  await app.approve(staged, { successorEndpointId: wrong.pendingSuccessorEndpoint.id }, 409, 'SUCCESSOR_ENDPOINT_CHANGED');

  const realFetch = globalThis.fetch;
  let receivedProof;
  let finishProof;
  const entered = new Promise((resolve) => { receivedProof = resolve; });
  const resume = new Promise((resolve) => { finishProof = resolve; });
  const mock = t.mock.method(globalThis, 'fetch', async (input, options) => {
    const response = await realFetch(input, options);
    if (String(input) === `${app.successor.origin}/daleel/v1/proof`) {
      receivedProof();
      await resume;
    }
    return response;
  });
  const approval = app.approve(staged, { successorEndpointId: pending.id }, 409, 'ROUTE_CHANGED');
  try {
    await Promise.race([entered, approval.then(() => { throw new Error('Approval did not reach the supplier proof.'); })]);
    const result = await app.act('admin', {
      type: 'cancel-successor-endpoint', routeId, successorEndpointId: pending.id, note: 'Approval raced a cancellation.',
    });
    assert.equal(result.snapshot.routes[0].pendingSuccessorEndpoint, undefined);
  } finally { finishProof(); }
  await approval;
  mock.mock.restore();

  const expiring = (await app.stageEndpoint(await app.observe())).snapshot.routes[0];
  const clock = t.mock.method(Date, 'now', () => expiring.pendingSuccessorEndpoint.expiresAt);
  try {
    const { store } = await app.restart([app.original.origin, app.successor.origin]);
    const refreshed = await app.observe();
    await app.approve(refreshed, { successorEndpointId: refreshed.pendingSuccessorEndpoint.id }, 409, 'SUCCESSOR_ENDPOINT_EXPIRED');
    assert.equal(store.getPendingSupplierToken(routeId, refreshed.version, refreshed.pendingSuccessorEndpoint), undefined);
    assert.equal(store.getSupplierToken(routeId), app.original.token);
    assert.equal(refreshed.policy.reviewedApproval, undefined);
  } finally { clock.mock.restore(); }
  assert.equal(app.successor.executions.length, 0);
});
