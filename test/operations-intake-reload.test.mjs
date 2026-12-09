import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { OperationsStore, connectorIntakePresets } from '../dist/index.js';
import { publishIntakeFile } from '../scripts/operations-publish-intake.mjs';
import { startDaleelOperations } from '../scripts/operations.mjs';

const run = promisify(execFile);
const checkScript = fileURLToPath(new URL('../scripts/check-intake-profile.mjs', import.meta.url));
const stackScript = fileURLToPath(new URL('../scripts/source-stack.mjs', import.meta.url));
const routeId = 'support-triage';
const secondRouteId = 'second-source';
const newToken = () => randomBytes(32).toString('base64url');
const ticket = { requestId: 'pending-before-rotation', subject: 'Synthetic in-flight intake', payload: { ticketId: '123', eventType: 'jira:issue_created' } };

async function eventually(check, message, timeoutMs = 7000) {
  const deadline = performance.now() + timeoutMs;
  do {
    const result = await check();
    if (result) return result;
    await delay(50);
  } while (performance.now() < deadline);
  assert.fail(message);
}

function api(running, path, token, body) {
  return fetch(new URL(`/v1/operations/${path}`, running.origin), {
    headers: { authorization: `Bearer ${token}`, ...(body && { 'content-type': 'application/json' }) },
    ...(body && { method: 'POST', body: JSON.stringify(body) }), signal: AbortSignal.timeout(5000),
  });
}

async function binding(running, token) {
  const response = await api(running, 'intake/binding', token);
  return { status: response.status, body: await response.json() };
}

function startPartialIntake(running, token) {
  const body = JSON.stringify(ticket);
  const { promise: headersAccepted, resolve: acceptHeaders, reject: failHeaders } = Promise.withResolvers();
  const { promise: result, resolve: complete, reject: fail } = Promise.withResolvers();
  // Attach handlers while the two halves are deliberately awaited at different points in the test.
  void result.catch(() => {});
  const client = request(new URL('/v1/operations/intake', running.origin), {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json',
      'content-length': Buffer.byteLength(body), expect: '100-continue' }, signal: AbortSignal.timeout(14_000),
  }, async (response) => {
    try {
      const chunks = [];
      for await (const chunk of response) chunks.push(chunk);
      complete({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) });
    } catch (error) { fail(error); }
  });
  client.once('error', (error) => { failHeaders(error); fail(error); });
  client.once('continue', () => { client.write(body.slice(0, 16)); acceptHeaders(); });
  client.flushHeaders();
  return { headersAccepted, result, sendRest: () => client.end(body.slice(16)), destroy: () => client.destroy() };
}

test('staged intake publication preserves both files while a Windows reader holds the live file', { skip: process.platform !== 'win32' }, async (t) => {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-intake-sharing-'));
  const live = join(directory, 'intake.json');
  const staged = join(directory, 'intake-next.json');
  let reader;
  t.after(async () => {
    await reader?.close();
    assert.equal(dirname(resolve(directory)), root);
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(live, '[]', { flag: 'wx' });
  const updated = '[{"routeId":"test","token":"synthetic"}]';
  await writeFile(staged, updated, { flag: 'wx', flush: true });
  const stagedIdentity = (await stat(staged, { bigint: true })).ino;
  reader = await open(live, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  let observedLockedRetry = false;
  await publishIntakeFile(staged, live, async (milliseconds) => {
    if (!reader) return delay(milliseconds);
    assert.equal(await readFile(live, 'utf8'), '[]');
    assert.equal(await readFile(staged, 'utf8'), updated);
    observedLockedRetry = true;
    await reader.close();
    reader = undefined;
  });
  assert.equal(observedLockedRetry, true);
  assert.equal(await readFile(live, 'utf8'), updated);
  assert.equal((await stat(live, { bigint: true })).ino, stagedIdentity);
  await assert.rejects(stat(staged), { code: 'ENOENT' });
});

test('an opt-in Testnet-profile process atomically rotates private intake credentials without interrupting authenticated work', { timeout: 45_000 }, async (t) => {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-intake-rotation-'));
  const statePath = join(directory, 'state');
  const intakePath = join(directory, 'intake.json');
  const operatorsPath = join(directory, 'operators.json');
  const operatorToken = newToken();
  const oldToken = newToken();
  const rotatedToken = newToken();
  const secondToken = newToken();
  const storageKey = randomBytes(32);
  let running;
  let partial;
  let stack;
  let stackClosed;
  t.after(async () => {
    partial?.destroy();
    if (stack?.exitCode === null && stack.signalCode === null) stack.kill();
    await stackClosed;
    await running?.close();
    storageKey.fill(0);
    assert.equal(dirname(resolve(directory)), root);
    await rm(directory, { recursive: true, force: true });
  });
  const errors = t.mock.method(console, 'error', () => {});
  const updates = t.mock.method(console, 'log', () => {});
  const original = JSON.stringify([{ routeId, token: oldToken }, { routeId: secondRouteId, token: secondToken }]);
  await writeFile(intakePath, original, { mode: 0o600 });
  await writeFile(operatorsPath, JSON.stringify([{ id: 'buyer-admin', role: 'admin', token: operatorToken }]), { mode: 0o600 });
  const initialIdentity = (await stat(intakePath, { bigint: true })).ino;
  assert.notEqual(initialIdentity, 0n);
  const publish = async (content) => {
    const staged = join(directory, 'intake-next.json');
    await writeFile(staged, content, { mode: 0o600, flag: 'wx', flush: true });
    const identity = (await stat(staged, { bigint: true })).ino;
    await publishIntakeFile(staged, intakePath);
    assert.equal((await stat(intakePath, { bigint: true })).ino, identity);
    assert.notEqual(identity, initialIdentity);
  };
  running = await startDaleelOperations({ directory: statePath, port: 0, profile: 'testnet', env: {
    DALEEL_OPERATIONS_TENANT_ID: 'local-rotation-fixture', DALEEL_OPERATIONS_SUPPLIER_ORIGINS: 'https://supplier.invalid',
    DALEEL_OPERATIONS_STORAGE_KEY: storageKey.toString('hex'), DALEEL_OPERATIONS_OPERATORS_FILE: operatorsPath,
    DALEEL_OPERATIONS_RELOAD_INTAKE: '1', DALEEL_OPERATIONS_INTAKE_FILE: intakePath, DALEEL_OPERATIONS_MONITOR_MS: '120000',
    DALEEL_GRPC_HOST: '127.0.0.1', DALEEL_GRPC_PORT: '1',
  } });
  const store = new OperationsStore(join(statePath, 'operations.sqlite'), storageKey);
  try {
    const checkpoint = { height: '1', hash: 'a'.repeat(64), timeMs: Date.now() };
    for (const id of [routeId, secondRouteId]) {
      store.createRoute({ name: id, supplierToken: newToken(), intakeContract: connectorIntakePresets.jira.contract,
        policy: { routeId: id, chainId: 'ccd:synthetic', tokenId: '1', origin: 'https://supplier.invalid', action: 'classify',
          enrollment: { owner: 'synthetic-owner', keyHex: 'b'.repeat(64), checkpoint }, expiresAt: checkpoint.timeMs + 600_000 },
      }, 'fixture-operator');
      assert.equal(store.setPaused(id, 1, true, 'fixture-operator', 'Hold synthetic intake'), true);
    }
  } finally { store.close(); }
  const authStatuses = async () => Promise.all([oldToken, rotatedToken, secondToken, operatorToken]
    .map(async (token) => (await binding(running, token)).status));
  assert.deepEqual(await authStatuses(), [200, 401, 200, 401]);

  await writeFile(intakePath, JSON.stringify([{ routeId, token: rotatedToken }]));
  assert.equal((await stat(intakePath, { bigint: true })).ino, initialIdentity);
  await eventually(() => errors.mock.calls.length === 1, 'Expected a sanitized error for an in-place partial edit');
  assert.deepEqual(await authStatuses(), [200, 401, 200, 401]);
  await writeFile(intakePath, original);
  await eventually(() => updates.mock.calls.length === 1, 'Expected recovery of the original valid configuration');
  await publish('{"incomplete":');
  await eventually(() => errors.mock.calls.length === 2, 'Expected a sanitized error for malformed replacement JSON');
  assert.deepEqual(await authStatuses(), [200, 401, 200, 401]);
  await publish(JSON.stringify([{ routeId, token: rotatedToken }, { routeId: secondRouteId, token: operatorToken }]));
  await delay(2200);
  assert.deepEqual(await authStatuses(), [200, 401, 200, 401]);

  partial = startPartialIntake(running, oldToken);
  await partial.headersAccepted;
  await publish(JSON.stringify([{ routeId, token: rotatedToken }, { routeId: secondRouteId, token: secondToken }]));
  const publishedAt = performance.now();
  const adopted = await eventually(async () => {
    const result = await binding(running, rotatedToken);
    return result.status === 200 && result.body;
  }, 'Expected the rotated credential to activate');
  t.diagnostic(`Observed local token activation in ${Math.round(performance.now() - publishedAt)} ms.`);
  assert.equal(adopted.routeId, routeId);
  assert.deepEqual(await authStatuses(), [401, 200, 200, 401]);
  const refused = await api(running, 'intake', oldToken, { ...ticket, requestId: 'after-rotation' });
  assert.equal(refused.status, 401);
  assert.equal((await refused.json()).error, 'UNAUTHORIZED');
  partial.sendRest();
  const accepted = await partial.result;
  assert.equal(accepted.status, 201);
  const replay = await api(running, 'intake', rotatedToken, ticket);
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), { ...accepted.body, duplicate: true });

  const signingSecret = newToken();
  const sourceEnv = join(directory, 'jira.env');
  const manifest = join(directory, 'sources.json');
  await writeFile(sourceEnv, `DALEEL_OPERATIONS_URL=${running.origin}\nDALEEL_INTAKE_TOKEN=${rotatedToken}\nDALEEL_JIRA_SIGNING_SECRET=${signingSecret}\nDALEEL_JIRA_PROJECT_ID=10112\nDALEEL_JIRA_PORT=0\n`, { mode: 0o600 });
  await writeFile(manifest, JSON.stringify({ version: 1, sources: [{ id: 'jira', connector: 'jira', routeId, envFile: 'jira.env' }] }), { mode: 0o600 });
  const env = { ...process.env };
  delete env.DALEEL_OPERATIONS_URL;
  delete env.DALEEL_INTAKE_TOKEN;
  const { stdout } = await run(process.execPath, [`--env-file=${sourceEnv}`, checkScript, '--route', routeId, '--profile', 'jira'],
    { env, windowsHide: true, timeout: 8000 });
  assert.equal(JSON.parse(stdout).status, 'covered');
  stack = spawn(process.execPath, [stackScript, '--manifest', manifest], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  stackClosed = once(stack, 'close');
  const lines = createInterface({ input: stack.stdout });
  const [ready] = await once(lines, 'line', { signal: AbortSignal.timeout(8000) });
  lines.close();
  const [source] = JSON.parse(ready).sources;
  assert.equal(source.routeId, routeId);
  const callback = JSON.stringify({ timestamp: Date.now(), webhookEvent: 'jira:issue_created', issue: { id: '123', fields: { project: { id: '10112' } } } });
  const webhook = await fetch(source.url, { method: 'POST', body: callback, headers: { 'content-type': 'application/json',
    'x-hub-signature': 'sha256=' + createHmac('sha256', signingSecret).update(callback).digest('hex') }, signal: AbortSignal.timeout(4000) });
  assert.equal(webhook.status, 200);
  assert.deepEqual(await webhook.json(), { accepted: true, duplicate: false });

  await publish('[]');
  await eventually(async () => (await binding(running, rotatedToken)).status === 401, 'Expected the intentional empty replacement to revoke intake');
  assert.deepEqual(await authStatuses(), [401, 401, 401, 401]);
  const operator = await api(running, 'snapshot', operatorToken);
  assert.equal(operator.status, 200);
  const { jobs } = await operator.json();
  assert.deepEqual(jobs.map(({ requestId }) => requestId).sort(), ['jira:10112:123', ticket.requestId]);
  const logs = JSON.stringify([...updates.mock.calls, ...errors.mock.calls].map(({ arguments: args }) => args));
  for (const secret of [operatorToken, oldToken, rotatedToken, secondToken, signingSecret]) assert(!logs.includes(secret));
  assert(!logs.includes(intakePath));
});

test('intake binding files remain static unless reloading is explicitly enabled', { timeout: 10_000 }, async (t) => {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-static-intake-file-'));
  const intakePath = join(directory, 'intake.json');
  const oldToken = newToken();
  const rotatedToken = newToken();
  let running;
  t.after(async () => {
    await running?.close();
    assert.equal(dirname(resolve(directory)), root);
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(intakePath, JSON.stringify([{ routeId, token: oldToken }]), { mode: 0o600 });
  const start = (env) => startDaleelOperations({ directory: join(directory, 'state'), port: 0, env });
  await assert.rejects(start({ DALEEL_OPERATIONS_RELOAD_INTAKE: '1' }), /requires DALEEL_OPERATIONS_INTAKE_FILE/);
  running = await start({ DALEEL_OPERATIONS_INTAKE_FILE: intakePath });
  const staged = join(directory, 'staged.json');
  await writeFile(staged, JSON.stringify([{ routeId, token: rotatedToken }]), { mode: 0o600 });
  await publishIntakeFile(staged, intakePath);
  await delay(2300);
  assert.equal((await binding(running, oldToken)).status, 200);
  assert.equal((await binding(running, rotatedToken)).status, 401);
});
