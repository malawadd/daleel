import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DaleelOperations, listenOperationsHttp, OperationsStore, SqliteGateStore } from '../dist/index.js';
import { startDaleelOperations } from '../scripts/operations.mjs';

const routeA = 'customer-route-a';
const routeB = 'customer-route-b';
const tokenA = 'synthetic-status-intake-only-token-for-route-a';
const tokenB = 'synthetic-status-intake-only-token-for-route-b';
const operatorToken = 'synthetic-status-operator-only-token';
const actor = 'operator:private-reviewer';
const supplierOrigin = 'https://supplier.example';
const fixtureRoute = 'support-triage';

async function inWorkspace(run) {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-operations-intake-status-'));
  try { await run(directory); }
  finally {
    assert.equal(dirname(resolve(directory)), root);
    await rm(directory, { recursive: true, force: true });
  }
}

async function request(origin, endpoint, token, data, method = data === undefined ? 'GET' : 'POST') {
  const response = await fetch(new URL(`/v1/operations/${endpoint}`, origin), {
    method,
    headers: {
      ...(token && { authorization: `Bearer ${token}` }),
      ...(data !== undefined && { 'content-type': 'application/json' }),
    },
    ...(data !== undefined && { body: JSON.stringify(data) }),
    signal: AbortSignal.timeout(10_000),
  });
  return { status: response.status, headers: response.headers, body: await response.json() };
}

function expect(result, status, code) {
  assert.equal(result.status, status, JSON.stringify(result.body));
  if (code) assert.equal(result.body.error, code);
  return result.body;
}

function makeRoute(store, routeId) {
  store.createRoute({
    name: `Supplier for ${routeId}`, supplierToken: 'private-supplier-credential-test-value',
    policy: {
      routeId, action: 'classify', origin: supplierOrigin, chainId: 'test-chain', tokenId: '1', expiresAt: 10_000,
      enrollment: { checkpoint: { height: '1', hash: 'a'.repeat(64), timeMs: 1 }, owner: 'private-signer', keyHex: 'b'.repeat(64) },
    },
  }, actor);
}

function ticket(requestId) {
  return { requestId, subject: 'Private ticket subject', payload: { password: 'Private customer payload' } };
}

test('intake status limits each caller to its own status metadata and indistinguishable missing responses', () => inWorkspace(async (directory) => {
  const path = join(directory, 'operations.sqlite');
  let now = 1000;
  const store = new OperationsStore(path, Buffer.alloc(32, 42), () => now);
  const gateStore = new SqliteGateStore(':memory:');
  let server;
  try {
    makeRoute(store, routeA);
    makeRoute(store, routeB);
    const service = new DaleelOperations({
      mode: 'testnet', tenantId: 'private-customer-tenant', store, gateStore, allowedSupplierOrigins: [supplierOrigin],
      chain: { async read() { throw new Error('Status must never read chain authority.'); } },
    });
    server = await listenOperationsHttp({
      service, operatorToken, intake: [{ token: tokenA, routeId: routeA }, { token: tokenB, routeId: routeB }], port: 0,
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    const submit = (token, task) => request(origin, 'intake', token, task);
    const status = (token, id) => request(origin, `intake/status?jobId=${id}`, token);
    const first = expect(await submit(tokenA, ticket('private-source-request')), 201);
    const second = expect(await submit(tokenB, ticket('other-private-source-request')), 201);
    assert.deepEqual(first, { id: first.id, status: 'queued', duplicate: false });
    assert.deepEqual(expect(await submit(tokenA, ticket('private-source-request')), 200), { ...first, duplicate: true });

    const own = await status(tokenA, first.id.toUpperCase());
    assert.equal(own.headers.get('cache-control'), 'no-store');
    assert.deepEqual(expect(own, 200), { id: first.id, status: 'queued', updatedAt: 1000 });
    assert.deepEqual(service.intakeStatus(routeA, first.id), own.body);
    assert.equal(service.intakeStatus(routeB, first.id), undefined);
    const unavailable = expect(await status(tokenA, second.id), 404, 'JOB_NOT_FOUND');
    assert.deepEqual(expect(await status(tokenA, randomUUID()), 404, 'JOB_NOT_FOUND'), unavailable);
    assert.deepEqual(expect(await status(tokenB, first.id), 404, 'JOB_NOT_FOUND'), unavailable);
    assert.deepEqual(expect(await status(tokenB, second.id), 200), { id: second.id, status: 'queued', updatedAt: 1000 });
    const sourceStatus = (token, requestId) => request(origin, `intake/status?${new URLSearchParams({ requestId })}`, token);
    assert.deepEqual(expect(await sourceStatus(tokenA, 'private-source-request'), 200), { ...own.body, requestId: 'private-source-request' });
    assert.deepEqual(expect(await sourceStatus(tokenA, 'other-private-source-request'), 404, 'JOB_NOT_FOUND'), unavailable);
    assert.deepEqual(expect(await sourceStatus(tokenB, 'private-source-request'), 404, 'JOB_NOT_FOUND'), unavailable);
    expect(await sourceStatus(operatorToken, 'private-source-request'), 401, 'UNAUTHORIZED');
    expect(await sourceStatus(tokenA, 'invalid request ID'), 400, 'INVALID_QUERY');
    expect(await status(operatorToken, first.id), 401, 'UNAUTHORIZED');
    expect(await status(undefined, first.id), 401, 'UNAUTHORIZED');
    expect(await request(origin, 'snapshot', tokenA), 401, 'UNAUTHORIZED');
    for (const endpoint of [
      'intake/status',
      'intake/status?jobId=invalid',
      `intake/status?jobId=${first.id}&jobId=${second.id}`,
      `intake/status?jobId=${first.id}&requestId=private-source-request`,
      'intake/status?requestId=private-source-request&requestId=private-source-request',
      `intake/status?jobId=${first.id}&routeId=${routeB}`,
    ]) {
      expect(await request(origin, endpoint, tokenA), 400, 'INVALID_QUERY');
    }
    const wrongMethod = await request(origin, `intake/status?jobId=${first.id}`, tokenA, {}, 'POST');
    expect(wrongMethod, 405, 'METHOD_NOT_ALLOWED');
    assert.equal(wrongMethod.headers.get('allow'), 'GET');

    now = 1500;
    store.holdQueued(routeA, { status: 'held', reason: 'private-authority-reason', evidenceId: 'private-hold-evidence-id' }, actor);
    assert.deepEqual(expect(await status(tokenA, first.id), 200), { id: first.id, status: 'held', updatedAt: 1500 });
    now = 2000;
    const claim = store.claim(first.id, actor);
    assert.deepEqual(expect(await status(tokenA, first.id), 200), { id: first.id, status: 'dispatching', updatedAt: 2000 });
    now = 3000;
    store.settle(first.id, claim.claimId, {
      status: 'uncertain', reason: 'private-supplier-failure-detail', evidenceId: 'private-evidence-id',
    }, actor);
    assert.deepEqual(expect(await status(tokenA, first.id), 200), { id: first.id, status: 'uncertain', updatedAt: 3000 });
    now = 4000;
    expect(await request(origin, 'action', operatorToken, {
      type: 'resolve', jobId: first.id, resolution: 'completed', receiptId: 'private-receipt-id', note: 'Private reconciliation note',
    }), 200);

    const writable = new DatabaseSync(path);
    try {
      writable.prepare("UPDATE ops_jobs SET subject = x'00', payload = x'00', resolution = x'00' WHERE id = ?").run(first.id);
    } finally { writable.close(); }
    assert.throws(() => store.getJob(first.id), { code: 'STORE_RECORD_UNREADABLE' });
    const finished = expect(await status(tokenA, first.id), 200);
    assert.deepEqual(finished, { id: first.id, status: 'delivered', updatedAt: 4000 });
    assert.doesNotMatch(JSON.stringify(finished), /private|receipt|payload|subject|request|tenant|signer|claim/i);
  } finally {
    try {
      if (server) await new Promise((done, fail) => server.close((error) => error ? fail(error) : done()));
    } finally {
      gateStore.close();
      store.close();
    }
  }
}));

test('all named operators can read one exact job beyond the queue page with route isolation', () => inWorkspace(async (directory) => {
  const path = join(directory, 'operations.sqlite');
  let now = 1000;
  const store = new OperationsStore(path, Buffer.alloc(32, 42), () => now);
  const gateStore = new SqliteGateStore(':memory:');
  const operators = ['admin', 'reviewer', 'dispatcher', 'observer'].map((role) => ({
    id: role, role, token: `synthetic-job-read-${role}-operator-token`,
  }));
  const observer = operators.find(({ role }) => role === 'observer').token;
  let server;
  try {
    makeRoute(store, routeA);
    makeRoute(store, routeB);
    const service = new DaleelOperations({
      mode: 'testnet', tenantId: 'private-customer-tenant', store, gateStore, allowedSupplierOrigins: [supplierOrigin],
      chain: { async read() { throw new Error('Job lookup must never read chain authority.'); } },
    });
    server = await listenOperationsHttp({ service, operators, intake: [{ token: tokenA, routeId: routeA }], port: 0 });
    const origin = `http://127.0.0.1:${server.address().port}`;
    const { id } = expect(await request(origin, 'intake', tokenA, ticket('private-source-request')), 201);
    now++;
    const { id: newest } = expect(await request(origin, 'intake', tokenA, ticket('newer-source-request')), 201);
    const other = store.enqueue({ routeId: routeB, ...ticket('other-route-job') }, actor).job.id;
    const sameRequest = store.enqueue({ routeId: routeB, ...ticket('private-source-request'), subject: 'Second supplier ticket' }, actor).job.id;
    assert.deepEqual(expect(await request(origin, `queue?routeId=${routeA}&limit=1`, observer), 200).jobs.map((job) => job.id), [newest]);

    const pathFor = (route, job) => `job?${new URLSearchParams({ routeId: route, jobId: job })}`;
    const requestJob = (route, job, bearer = observer) => request(origin, pathFor(route, job), bearer);
    const pathForRequest = (route, requestId) => `job?${new URLSearchParams({ routeId: route, requestId })}`;
    const byRequest = (route, requestId, bearer = observer) => request(origin, pathForRequest(route, requestId), bearer);
    const pathToJob = pathFor(routeA, id);
    const expected = {
      id, routeId: routeA, requestId: 'private-source-request', subject: 'Private ticket subject', status: 'queued',
      createdAt: 1000, updatedAt: 1000, attempts: 0,
    };

    const writable = new DatabaseSync(path);
    try {
      writable.prepare("UPDATE ops_jobs SET payload = x'00' WHERE id = ?").run(id);
      writable.prepare("UPDATE ops_jobs SET subject = x'00' WHERE id = ?").run(other);
    } finally { writable.close(); }
    assert.throws(() => store.getJob(other), { code: 'STORE_RECORD_UNREADABLE' });

    for (const { token } of operators) {
      const response = await requestJob(routeA, id.toUpperCase(), token);
      assert.deepEqual(expect(response, 200), expected);
      assert.deepEqual(expect(await byRequest(routeA, 'private-source-request', token), 200), expected);
      assert.equal(response.headers.get('cache-control'), 'no-store');
    }
    assert.deepEqual(service.job(routeA, id), expected);
    assert.deepEqual(service.jobByRequestId(routeA, 'private-source-request'), expected);
    assert.equal(expect(await byRequest(routeB, 'private-source-request'), 200).id, sameRequest);
    assert.equal(service.job(routeA, other), undefined);
    const missing = expect(await requestJob(routeA, randomUUID()), 404, 'JOB_NOT_FOUND');
    assert.deepEqual(expect(await requestJob(routeA, other), 404, 'JOB_NOT_FOUND'), missing);
    assert.deepEqual(expect(await requestJob(routeB, id), 404, 'JOB_NOT_FOUND'), missing);
    assert.deepEqual(expect(await requestJob('unrecognized-route', id), 404, 'JOB_NOT_FOUND'), missing);
    assert.deepEqual(expect(await byRequest(routeA, 'PRIVATE-source-request'), 404, 'JOB_NOT_FOUND'), missing);
    assert.deepEqual(expect(await byRequest(routeA, 'other-route-job'), 404, 'JOB_NOT_FOUND'), missing);
    assert.deepEqual(expect(await byRequest('unrecognized-route', 'private-source-request'), 404, 'JOB_NOT_FOUND'), missing);
    expect(await requestJob(routeA, id, tokenA), 401, 'UNAUTHORIZED');
    expect(await byRequest(routeA, 'private-source-request', tokenA), 401, 'UNAUTHORIZED');
    expect(await request(origin, pathToJob), 401, 'UNAUTHORIZED');
    for (const endpoint of [
      'job', `job?routeId=${routeA}`, `job?jobId=${id}`, `job?routeId=&jobId=${id}`, `job?routeId=${routeA}&jobId=invalid`,
      `${pathToJob}&jobId=${id}`, `${pathToJob}&routeId=${routeB}`, `${pathToJob}&summary=compact`,
      `${pathToJob}&requestId=private-source-request`, `${pathForRequest(routeA, 'private-source-request')}&requestId=other-route-job`,
      pathForRequest(routeA, 'private source request'), pathForRequest(routeA, 'a'.repeat(129)),
    ]) {
      expect(await request(origin, endpoint, observer), 400, 'INVALID_QUERY');
    }
    const wrongMethod = await request(origin, pathToJob, observer, {}, 'POST');
    expect(wrongMethod, 405, 'METHOD_NOT_ALLOWED');
    assert.equal(wrongMethod.headers.get('allow'), 'GET');

    now = 1500;
    const claim = store.claim(id, actor);
    const result = { status: 'uncertain', reason: 'DELIVERY_RECONCILIATION_REQUIRED', evidenceId: 'original-evidence' };
    store.settle(id, claim.claimId, result, actor);
    now = 2000;
    store.resolve(id, 'completed', actor, 'Reviewed supplier outcome.', 'acknowledged-receipt-id');
    assert.deepEqual(expect(await requestJob(routeA, id), 200), {
      ...expected, status: 'delivered', attempts: 1, updatedAt: 2000, result,
      resolution: { outcome: 'completed', note: 'Reviewed supplier outcome.', receiptId: 'acknowledged-receipt-id', resolvedAt: 2000 },
    });
  } finally {
    try {
      if (server) await new Promise((done, fail) => server.close((error) => error ? fail(error) : done()));
    } finally {
      gateStore.close();
      store.close();
    }
  }
}));

test('draining and retired routes retain status reads for configured intake credentials across restarts', () => inWorkspace(async (directory) => {
  const file = join(directory, 'intake.json');
  const state = join(directory, 'state');
  await writeFile(file, JSON.stringify([{ routeId: fixtureRoute, token: tokenA }]));
  const start = () => startDaleelOperations({ directory: state, port: 0, env: { DALEEL_OPERATIONS_INTAKE_FILE: file } });
  let running = await start();
  const submission = ticket('supplier-exit-source-job');
  const action = (data) => request(running.origin, 'action', running.operatorToken, data);
  const submit = (data) => request(running.origin, 'intake', tokenA, data);
  try {
    const { id } = expect(await submit(submission), 201);
    const status = () => request(running.origin, `intake/status?jobId=${id}`, tokenA);
    const initial = expect(await status(), 200);
    expect(await action({ type: 'drain-route', routeId: fixtureRoute, note: 'Finish existing work' }), 200);
    assert.deepEqual(expect(await status(), 200), initial);
    expect(await submit(ticket('new-during-drain')), 410, 'ROUTE_DRAINING');
    expect(await action({ type: 'resolve', jobId: id, resolution: 'closed', note: 'Work withdrawn' }), 200);
    const closed = expect(await status(), 200);
    assert.equal(closed.status, 'closed');
    assert(closed.updatedAt >= initial.updatedAt);
    expect(await action({ type: 'retire-route', routeId: fixtureRoute, note: 'Exit complete' }), 200);
    assert.deepEqual(expect(await status(), 200), closed);
    assert.deepEqual(expect(await submit(submission), 200), { id, status: 'closed', duplicate: true });
    expect(await submit(ticket('new-after-retirement')), 410, 'ROUTE_RETIRED');

    await running.close();
    running = await start();
    assert.deepEqual(expect(await status(), 200), closed);
    await running.close();
    await writeFile(file, JSON.stringify([]));
    running = await start();
    expect(await status(), 401, 'UNAUTHORIZED');
    expect(await submit(submission), 401, 'UNAUTHORIZED');
  } finally {
    await running.close();
  }
}));
