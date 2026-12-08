import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { lstat, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createOperationsHttpHandler } from '../dist/index.js';
import { fixtureOperatorToken, startDaleelOperations } from '../scripts/operations.mjs';

const routeId = 'support-triage';
const flag = 'DALEEL_OPERATIONS_REQUIRE_DISTINCT_RELEASER';
const credential = (id, role) => ({ id, role, token: randomBytes(32).toString('base64url') });

async function workspace(run) {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-two-person-'));
  try { await run(directory); }
  finally {
    assert.equal(dirname(resolve(directory)), root);
    await rm(directory, { recursive: true, force: true });
  }
}

async function request(running, token, endpoint, data) {
  const response = await fetch(new URL(`/v1/operations/${endpoint}`, running.origin), {
    headers: { authorization: `Bearer ${token}`, ...(data && { 'content-type': 'application/json' }) },
    ...(data && { method: 'POST', body: JSON.stringify(data) }),
    signal: AbortSignal.timeout(10_000),
  });
  return { status: response.status, data: await response.json() };
}

function expect({ status, data }, expected, code) {
  assert.equal(status, expected, JSON.stringify(data));
  if (code) assert.equal(data.error, code);
  return data;
}

function action(running, token, data) {
  return request(running, token, 'action', data);
}

async function enqueue(running, token, requestId) {
  const { snapshot } = expect(await action(running, token, {
    type: 'enqueue', routeId, requestId, subject: 'Example customer work', payload: { requestId },
  }), 200);
  return snapshot.jobs.find((job) => job.requestId === requestId).id;
}

async function rebound(running, token) {
  expect(await action(running, token, { type: 'fixture-advance' }), 200);
  const { snapshot } = expect(await action(running, token, { type: 'fixture-advance' }), 200);
  return snapshot.routes[0].review.id;
}

function approval(reviewId) {
  return { type: 'approve', routeId, reviewId, note: 'Confirmed the reviewed supplier binding.' };
}

function release(jobId) {
  return { type: 'release', routeId, jobIds: [jobId] };
}

test('a separate named administrator releases held work after a restart without allowing an approver attempt', (t) => workspace(async (directory) => {
  const [approver, releaser] = [credential('approver-admin', 'admin'), credential('release-admin', 'admin')];
  const operators = join(directory, 'operators.json');
  const save = () => writeFile(operators, JSON.stringify([approver, releaser]), { mode: 0o600 });
  await save();
  const start = () => startDaleelOperations({
    directory: join(directory, 'state'), port: 0, env: { [flag]: '1', DALEEL_OPERATIONS_OPERATORS_FILE: operators },
  });
  let running = await start();
  try {
    assert.throws(() => createOperationsHttpHandler({ service: running.service, operatorToken: fixtureOperatorToken }), /Two-person handover requires named/);
    assert.throws(() => createOperationsHttpHandler({ service: running.service, operators: [approver] }), /different IDs/);
    const original = await enqueue(running, approver.token, 'original-work');
    const { snapshot: originalResult } = expect(await action(running, approver.token, release(original)), 200);
    assert.equal(originalResult.jobs.find(({ id }) => id === original).status, 'delivered');
    assert.deepEqual(originalResult.routes[0].twoPersonRelease, { approverId: null });

    const job = await enqueue(running, approver.token, 'held-work');
    const reviewId = await rebound(running, approver.token);
    await assert.rejects(running.service.act(approval(reviewId), `operator:${approver.id}`), {
      status: 403, code: 'NAMED_HANDOVER_APPROVAL_REQUIRED',
    });
    const { snapshot: acceptedApproval } = expect(await action(running, approver.token, approval(reviewId)), 200);
    assert.deepEqual(acceptedApproval.routes[0].twoPersonRelease, { approverId: approver.id });
    await running.close();

    // Rotating the authenticator token does not rotate the stable approval identity.
    approver.token = randomBytes(32).toString('base64url');
    await save();
    running = await start();
    const readChain = t.mock.method(running.fixture.chain, 'read');
    const sentPaths = [];
    const realFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.origin === running.fixture.origin) sentPaths.push(url.pathname);
      return realFetch(input, init);
    });

    expect(await action(running, approver.token, release(job)), 403, 'SECOND_OPERATOR_REQUIRED');
    await assert.rejects(running.service.act(release(job), `operator:${releaser.id}`), {
      status: 403, code: 'SECOND_OPERATOR_REQUIRED',
    });
    expect(await action(running, approver.token, { ...release(job), namedOperatorId: releaser.id }), 400, 'INVALID_ACTION');
    assert.equal(readChain.mock.callCount(), 0);
    assert.deepEqual(sentPaths, []);
    assert.equal(running.fixture.receipts().length, 1);
    const before = running.service.snapshot().jobs.find(({ id }) => id === job);
    assert.equal(before.status, 'held');
    assert.equal(before.attempts, 0);

    const { snapshot } = expect(await action(running, releaser.token, release(job)), 200);
    const delivered = snapshot.jobs.find(({ id }) => id === job);
    assert.equal(delivered.status, 'delivered');
    assert.equal(delivered.attempts, 1);
    assert.deepEqual(sentPaths, ['/daleel/v1/proof', '/daleel/v1/jobs']);
    assert.equal(running.fixture.receipts().length, 2);
    const { events } = expect(await request(running, releaser.token, `audit?routeId=${routeId}`), 200);
    assert.equal(events.find(({ type }) => type === 'successor_approved').actor, `operator:${approver.id}`);
    assert.equal(events.find(({ type, jobId }) => type === 'job_delivered' && jobId === job).actor, `operator:${releaser.id}`);
  } finally {
    await running.close();
  }
}));

test('older shared approvals require a new named review before release and an approval preserves an available independent releaser', () => workspace(async (directory) => {
  const state = join(directory, 'state');
  const start = (env) => startDaleelOperations({ directory: state, port: 0, env });
  let running = await start({});
  let job;
  try {
    const oldJob = await enqueue(running, fixtureOperatorToken, 'legacy-release');
    job = await enqueue(running, fixtureOperatorToken, 'later-release');
    const reviewId = await rebound(running, fixtureOperatorToken);
    expect(await action(running, fixtureOperatorToken, approval(reviewId)), 200);
    const { snapshot } = expect(await action(running, fixtureOperatorToken, release(oldJob)), 200);
    assert.equal(snapshot.jobs.find(({ id }) => id === oldJob).status, 'delivered');
    assert.equal(Object.hasOwn(snapshot.routes[0], 'twoPersonRelease'), false);
  } finally {
    await running.close();
  }

  const oldSchema = new DatabaseSync(join(state, 'operations.sqlite'));
  try { oldSchema.exec('ALTER TABLE ops_routes DROP COLUMN named_approval'); }
  finally { oldSchema.close(); }
  const admin = credential('admin-releaser', 'admin');
  const reviewer = credential('reviewer', 'reviewer');
  const operators = join(directory, 'operators.json');
  await writeFile(operators, JSON.stringify([admin, reviewer]), { mode: 0o600 });
  running = await start({ [flag]: '1', DALEEL_OPERATIONS_OPERATORS_FILE: operators });
  try {
    expect(await action(running, admin.token, release(job)), 403, 'NAMED_HANDOVER_APPROVAL_REQUIRED');
    const { snapshot } = expect(await action(running, reviewer.token, { type: 'observe', routeId }), 200);
    const held = snapshot.routes[0].review;
    assert.deepEqual(snapshot.routes[0].twoPersonRelease, { approverId: null });
    assert.equal(held.status, 'held');
    assert.equal(held.reason, 'NAMED_HANDOVER_APPROVAL_REQUIRED');
    expect(await action(running, admin.token, approval(held.id)), 403, 'SECOND_OPERATOR_REQUIRED');
    expect(await action(running, reviewer.token, approval(held.id)), 200);
    const released = expect(await action(running, admin.token, release(job)), 200);
    assert.equal(released.snapshot.jobs.find(({ id }) => id === job).status, 'delivered');
    assert.equal(running.fixture.receipts().length, 2);
  } finally {
    await running.close();
  }
}));

test('strict policy needs a viable named roster before state initialization', () => workspace(async (directory) => {
  const operators = join(directory, 'operators.json');
  const state = join(directory, 'unused-state');
  const start = (env) => startDaleelOperations({ directory: state, port: 0, env });
  await assert.rejects(start({ [flag]: 'true' }), /must be 0 or 1/);
  await assert.rejects(start({ [flag]: '1' }), /requires named Operations operators/);
  await writeFile(operators, JSON.stringify([credential('solo-admin', 'admin'), credential('watcher', 'observer')]));
  await assert.rejects(start({ [flag]: '1', DALEEL_OPERATIONS_OPERATORS_FILE: operators }), /different IDs/);
  await assert.rejects(lstat(state), { code: 'ENOENT' });
}));
