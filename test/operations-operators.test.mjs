import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { lstat, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { createOperationsHttpHandler } from '../dist/index.js';
import { fixtureIntakeToken, fixtureOperatorToken, startDaleelOperations } from '../scripts/operations.mjs';

const routeId = 'support-triage';
const generatedToken = () => randomBytes(32).toString('base64url');
const record = (role) => ({ id: `operator-${role}`, token: generatedToken(), role });

async function workspace(run) {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-operations-operators-'));
  try { await run(directory); }
  finally {
    assert.equal(dirname(resolve(directory)), root);
    await rm(directory, { recursive: true, force: true });
  }
}

async function request(running, endpoint, token, data) {
  const response = await fetch(new URL(`/v1/operations/${endpoint}`, running.origin), {
    headers: {
      ...(token && { authorization: `Bearer ${token}` }),
      ...(data !== undefined && { 'content-type': 'application/json' }),
    },
    ...(data !== undefined && { method: 'POST', body: JSON.stringify(data) }),
    signal: AbortSignal.timeout(10_000),
  });
  return { status: response.status, headers: response.headers, value: await response.json() };
}

function expect(response, status, error) {
  assert.equal(response.status, status, JSON.stringify(response.value));
  if (error) assert.equal(response.value.error, error);
  return response.value;
}

test('named roles authorize real Operations actions and audit distinct operator identities', () => workspace(async (directory) => {
  const [admin, reviewer, dispatcher, observer] = ['admin', 'reviewer', 'dispatcher', 'observer'].map(record);
  const operators = join(directory, 'operators.json');
  await writeFile(operators, JSON.stringify([admin, reviewer, dispatcher, observer]), { mode: 0o600 });
  const running = await startDaleelOperations({
    directory: join(directory, 'state'), port: 0, env: { DALEEL_OPERATIONS_OPERATORS_FILE: operators },
  });
  const read = (operator, path) => request(running, path, operator.token);
  const act = (operator, data) => request(running, 'action', operator.token, data);
  try {
    assert.equal(running.operatorToken, undefined);
    expect(await request(running, 'operator'), 401, 'UNAUTHORIZED');
    expect(await request(running, 'operator', fixtureOperatorToken), 401, 'UNAUTHORIZED');
    expect(await request(running, 'operator', fixtureIntakeToken), 401, 'UNAUTHORIZED');
    expect(await read(observer, 'operator?extra=value'), 400, 'INVALID_QUERY');
    const wrongMethod = await request(running, 'operator', observer.token, {});
    expect(wrongMethod, 405, 'METHOD_NOT_ALLOWED');
    assert.equal(wrongMethod.headers.get('allow'), 'GET');

    const capabilityLists = {
      reviewer: ['approve', 'observe'],
      dispatcher: ['enqueue', 'pause', 'reconcile', 'release', 'resolve'],
      observer: [],
    };
    for (const operator of [admin, reviewer, dispatcher, observer]) {
      const response = await read(operator, 'operator');
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const identity = expect(response, 200);
      assert.deepEqual(Object.keys(identity).sort(), ['allowedActions', 'id', 'role']);
      assert.equal(identity.id, operator.id);
      assert.equal(identity.role, operator.role);
      if (operator.role === 'admin') {
        assert.deepEqual(identity.allowedActions.sort(), [
          'approve', 'cancel-successor-endpoint', 'connect', 'drain-route', 'enqueue', 'fixture-advance', 'observe', 'pause',
          'reconcile', 'release', 'resolve', 'resume', 'retire-route', 'stage-successor-endpoint',
        ]);
      } else {
        assert.deepEqual(identity.allowedActions.sort(), capabilityLists[operator.role]);
      }
      expect(await read(operator, 'snapshot'), 200);
      expect(await read(operator, `queue?routeId=${routeId}`), 200);
      expect(await read(operator, `audit?routeId=${routeId}`), 200);
    }

    const enqueue = {
      type: 'enqueue', routeId, requestId: 'operator-ticket', subject: 'Synthetic ticket', payload: { flags: ['test'] },
    };
    const pause = { type: 'pause', routeId, paused: true, note: 'Pause before reviewing' };
    const resume = { ...pause, paused: false, note: 'Resume after reviewing' };
    const drain = { type: 'drain-route', routeId, note: 'Contract ended' };
    const approve = { type: 'approve', routeId, reviewId: 'not-a-current-review', note: 'Customer approved' };
    expect(await act(observer, enqueue), 403, 'OPERATOR_FORBIDDEN');
    expect(await act(reviewer, enqueue), 403, 'OPERATOR_FORBIDDEN');
    expect(await act(reviewer, pause), 403, 'OPERATOR_FORBIDDEN');
    expect(await act(dispatcher, approve), 403, 'OPERATOR_FORBIDDEN');
    expect(await act(dispatcher, { type: 'observe', routeId }), 403, 'OPERATOR_FORBIDDEN');
    expect(await act(dispatcher, drain), 403, 'OPERATOR_FORBIDDEN');
    expect(await request(running, 'action', fixtureIntakeToken, enqueue), 401, 'UNAUTHORIZED');
    expect(await request(running, 'intake', dispatcher.token, {
      requestId: enqueue.requestId, subject: enqueue.subject, payload: enqueue.payload,
    }), 401, 'UNAUTHORIZED');
    const { id: sourceId } = expect(await request(running, 'intake', fixtureIntakeToken, {
      requestId: 'source-ticket', subject: enqueue.subject, payload: enqueue.payload,
    }), 201);
    const { snapshot } = expect(await act(dispatcher, enqueue), 200);
    const { id } = snapshot.jobs.find((job) => job.requestId === enqueue.requestId);

    expect(await act(dispatcher, pause), 200);
    expect(await act(dispatcher, resume), 403, 'OPERATOR_FORBIDDEN');
    expect(await act(admin, resume), 200);
    expect(await act(reviewer, { type: 'observe', routeId }), 200);
    expect(await act(admin, { type: 'fixture-advance' }), 200);
    const rebound = expect(await act(admin, { type: 'fixture-advance' }), 200);
    expect(await act(reviewer, { ...approve, reviewId: rebound.snapshot.routes[0].review.id }), 200);
    expect(await act(observer, { type: 'release', routeId, jobIds: [id] }), 403, 'OPERATOR_FORBIDDEN');
    expect(await act(dispatcher, { type: 'release', routeId, jobIds: [id] }), 200);
    expect(await act(dispatcher, { type: 'resolve', jobId: sourceId, resolution: 'closed', note: 'Withdrew redundant work' }), 200);
    expect(await act(dispatcher, { type: 'reconcile', jobId: sourceId, signedReceipt: 'synthetic' }), 409, 'JOB_NOT_UNCERTAIN');
    expect(await act(admin, drain), 200);

    const evidence = expect(await read(observer, `evidence?routeId=${routeId}`), 200);
    assert.equal(typeof evidence.signature, 'string');
    const { events } = expect(await read(observer, `audit?routeId=${routeId}`), 200);
    const actorOf = (type, jobId) => events.find((event) => event.type === type && (jobId === undefined || jobId === event.jobId))?.actor;
    assert.equal(actorOf('job_queued', sourceId), `integration:${routeId}`);
    assert.equal(actorOf('job_queued', id), `operator:${dispatcher.id}`);
    assert.equal(actorOf('route_paused'), `operator:${dispatcher.id}`);
    assert.equal(actorOf('route_resumed'), `operator:${admin.id}`);
    assert.equal(actorOf('successor_approved'), `operator:${reviewer.id}`);
    assert.equal(actorOf('job_delivered', id), `operator:${dispatcher.id}`);
    assert.equal(actorOf('job_closed', sourceId), `operator:${dispatcher.id}`);
    assert.equal(actorOf('route_draining'), `operator:${admin.id}`);
    const serialized = JSON.stringify(events);
    for (const { token } of [admin, reviewer, dispatcher, observer]) assert(!serialized.includes(token));
  } finally {
    await running.close();
  }
}));

test('startup rejects conflicting, malformed or overlapping named credentials before opening state', () => workspace(async (directory) => {
  const operator = record('admin');
  const operators = join(directory, 'operators.json');
  const intake = join(directory, 'intake.json');
  const state = join(directory, 'unused-state');
  const start = (overrides = {}) => startDaleelOperations({
    directory: state, port: 0, env: { DALEEL_OPERATIONS_OPERATORS_FILE: operators, ...overrides },
  });
  await writeFile(operators, JSON.stringify([operator]), { mode: 0o600 });
  await assert.rejects(start({ DALEEL_OPERATIONS_TOKEN: generatedToken() }), /not both/);
  await writeFile(intake, JSON.stringify([{ routeId, token: operator.token }]), { mode: 0o600 });
  await assert.rejects(start({ DALEEL_OPERATIONS_INTAKE_FILE: intake }), /unique secret/);
  const invalid = [
    [[], /between 1 and 100/],
    [[{ ...operator, role: 'owner' }], /supported role/],
    [[{ ...operator, id: 'operator:nested' }], /lowercase ID/],
    [[{ ...operator, token: 'too-short' }], /at least 32/],
    [[{ ...operator, arbitrary: true }], /supported role/],
    [[operator, { ...operator, token: generatedToken() }], /must be unique/],
    [[operator, { ...operator, id: 'another' }], /must be unique/],
  ];
  for (const [records, error] of invalid) {
    await writeFile(operators, JSON.stringify(records));
    await assert.rejects(start(), error);
  }
  await writeFile(operators, '{ invalid');
  await assert.rejects(start(), /valid JSON/);
  await assert.rejects(lstat(state), { code: 'ENOENT' });
}));

test('the legacy shared token retains its existing audit actor and SDK credential options cannot overlap', () => workspace(async (directory) => {
  const running = await startDaleelOperations({ directory, port: 0, env: {} });
  try {
    const identity = expect(await request(running, 'operator', running.operatorToken), 200);
    assert.equal(identity.id, 'legacy');
    assert.equal(identity.role, 'admin');
    assert(identity.allowedActions.includes('resume'));
    expect(await request(running, 'action', running.operatorToken, {
      type: 'pause', routeId, paused: true, note: 'Legacy control',
    }), 200);
    const { events } = expect(await request(running, `audit?routeId=${routeId}`, running.operatorToken), 200);
    assert.equal(events.find(({ type }) => type === 'route_paused').actor, 'operator');

    const operators = [record('observer')];
    assert.throws(() => createOperationsHttpHandler({
      service: running.service, operatorToken: running.operatorToken, operators,
    }), /Choose named Operations operators or a shared operator token/);
    assert.throws(() => createOperationsHttpHandler({
      service: running.service, operators, intake: [{ routeId, token: operators[0].token }],
    }), /tokens must be valid and distinct/);
  } finally {
    await running.close();
  }
}));
