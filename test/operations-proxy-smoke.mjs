import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { SignJWT } from 'jose';
import { startDaleelOperations } from '../scripts/operations.mjs';

const repository = fileURLToPath(new URL('../', import.meta.url));
const pilotOrigin = 'https://ops.example.test';
const issuer = 'https://issuer.example.test';
const audience = 'daleel-operations-pilot';
const routeId = 'support-triage';
const roles = ['admin', 'reviewer', 'dispatcher', 'observer'];
const credentials = roles.map((role) => ({ id: `pilot-${role}`, role, token: `local-proxy-fixture-token-for-${role}-operations` }));
const tokenFor = (role) => credentials.find((operator) => operator.role === role).token;

function rawRequest(port, path, { token, origin, host = new URL(pilotOrigin).host, extra = {}, body } = {}) {
  const data = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const outgoing = request({
      host: '127.0.0.1', port, path, method: data ? 'POST' : 'GET', timeout: 10_000, agent: false,
      headers: {
        host, ...(token && { authorization: `Bearer ${token}` }), ...(origin && { origin }),
        ...(data && { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }), ...extra,
      },
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') }));
      response.on('error', reject);
    });
    outgoing.once('timeout', () => outgoing.destroy(new Error('Timed out waiting for the local proxy fixture')));
    outgoing.once('error', reject);
    outgoing.end(data);
  });
}

async function startConsole(env) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { createServer } from 'node:http';
    import { handler } from './demo-ui/build/handler.js';
    const control = process.env.DALEEL_FIXTURE_PROXY_CONTROL;
    if (control) await fetch(control, { signal: AbortSignal.timeout(2500) }).catch(() => {});
    const server = createServer(handler);
    server.listen(0, '127.0.0.1', () => console.log(server.address().port));
  `], { cwd: repository, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  // Configuration and credential diagnostics stay in the subprocess.
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout });
  const closed = once(child, 'exit');
  const close = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  };
  try {
    const deadline = AbortSignal.timeout(12_000);
    const port = await Promise.race([
      once(lines, 'line', { signal: deadline }).then(([line]) => Number(line)),
      closed.then(() => { throw new Error('The production console exited before opening its listener'); }),
    ]);
    assert(Number.isInteger(port) && port > 0);
    return { port, close };
  } catch (error) {
    await close();
    throw error;
  }
}

test('the production proxy console verifies assertions and preserves the backend operator role', async () => {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-proxy-console-'));
  let backend;
  let console;
  try {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const key = { ...publicKey.export({ format: 'jwk' }), kid: 'pilot-local', alg: 'RS256', use: 'sig' };
    const backendOperators = join(directory, 'operators.json');
    const mapping = join(directory, 'asserted-operators.json');
    const jwks = join(directory, 'jwks.json');
    await Promise.all([
      writeFile(backendOperators, JSON.stringify(credentials)),
      writeFile(mapping, JSON.stringify(credentials.map(({ id, token }) => ({ subject: id, token })))),
      writeFile(jwks, JSON.stringify({ keys: [key] })),
    ]);
    backend = await startDaleelOperations({ profile: 'fixture', port: 0, directory: join(directory, 'state'),
      env: { DALEEL_OPERATIONS_OPERATORS_FILE: backendOperators } });
    console = await startConsole({
      ORIGIN: pilotOrigin, DALEEL_OPERATIONS_URL: backend.origin, DALEEL_OPERATIONS_TOKEN: '',
      DALEEL_CONSOLE_AUTH_MODE: 'oidc-proxy', DALEEL_CONSOLE_OIDC_ISSUER: issuer, DALEEL_CONSOLE_OIDC_AUDIENCE: audience,
      DALEEL_CONSOLE_OIDC_JWKS_FILE: jwks, DALEEL_CONSOLE_OIDC_OPERATORS_FILE: mapping,
    });
    const claims = (subject, tokenAudience = audience) => new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: key.kid, typ: 'JWT' })
      .setIssuer(issuer).setAudience(tokenAudience).setSubject(subject).setIssuedAt().setExpirationTime('5m').sign(privateKey);
    const [reviewer, dispatcher, observer] = await Promise.all(['reviewer', 'dispatcher', 'observer'].map((role) => claims(`pilot-${role}`)));
    const read = (path, options) => rawRequest(console.port, path, options);
    const write = (token, body, origin = pilotOrigin) => read('/api/operations', { token, origin, body });
    assert.equal((await read('/operations', { extra: { 'x-auth-request-user': 'pilot-admin' } })).status, 403);
    assert.equal((await read('/operations/__data.json')).status, 403);
    assert.equal((await read('/api/operations/queue', { token: await claims('pilot-missing') })).status, 403);
    assert.equal((await read('/api/operations/operator', { token: await claims('pilot-reviewer', [audience, 'other']) })).status, 403);
    assert.equal((await read('/api/operations', { token: reviewer, host: 'wrong.example.test' })).status, 403);
    assert.equal((await read('/api/operations', { token: reviewer, origin: 'https://different.example.test' })).status, 403);
    assert.equal((await read('/api/operations', { token: reviewer, extra: { 'sec-fetch-site': 'same-site' } })).status, 403);
    assert.equal((await read('/replay', { token: reviewer })).status, 404);
    assert.equal((await read('/api/replay', { token: reviewer })).status, 404);
    const page = await read('/operations', { token: reviewer });
    assert.equal(page.status, 200);
    assert.match(page.body, /Support triage/);
    for (const token of [reviewer, ...credentials.map((operator) => operator.token)]) assert(!page.body.includes(token));
    const identity = JSON.parse((await read('/api/operations/operator', { token: reviewer })).body);
    assert.equal(identity.id, 'pilot-reviewer');
    assert.equal(identity.role, 'reviewer');

    const enqueue = { type: 'enqueue', routeId, requestId: 'proxy-approval', subject: 'Proxy verification job', payload: { fixture: true } };
    assert.equal((await write(reviewer, enqueue)).status, 403);
    assert.equal((await write(observer, enqueue)).status, 403);
    assert.equal((await write(dispatcher, enqueue, 'https://different.example.test')).status, 403);
    assert.equal((await write(dispatcher, enqueue)).status, 200);

    const backendAction = (body) => fetch(`${backend.origin}/v1/operations/action`, {
      method: 'POST', headers: { authorization: `Bearer ${tokenFor('admin')}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    for (let i = 0; i < 2; i++) {
      const result = await backendAction({ type: 'fixture-advance' });
      assert.equal(result.status, 200);
      await result.body.cancel();
    }
    const current = JSON.parse((await read('/api/operations', { token: reviewer })).body);
    const approve = { type: 'approve', routeId, reviewId: current.routes[0].review.id, note: 'Pilot review' };
    assert.equal((await write(dispatcher, approve)).status, 403);
    assert.equal((await write(reviewer, approve)).status, 200);
    const queue = JSON.parse((await read(`/api/operations/queue?routeId=${routeId}`, { token: observer })).body);
    const release = { type: 'release', routeId, jobIds: [queue.jobs[0].id] };
    assert.equal((await write(reviewer, release)).status, 403);
    assert.equal((await write(dispatcher, release)).status, 200);
    const audit = JSON.parse((await read(`/api/operations/audit?routeId=${routeId}`, { token: observer })).body);
    assert(audit.events.some(({ type, actor }) => type === 'successor_approved' && actor === 'operator:pilot-reviewer'));
    assert(audit.events.some(({ type, actor }) => type === 'job_delivered' && actor === 'operator:pilot-dispatcher'));
    await console.close();
    console = undefined;
    await backend.close();
    backend = await startDaleelOperations({ profile: 'fixture', port: 0, directory: join(directory, 'legacy-state'),
      env: { DALEEL_OPERATIONS_TOKEN: tokenFor('reviewer') } });
    const baseConfig = {
      ORIGIN: pilotOrigin, DALEEL_OPERATIONS_URL: backend.origin, DALEEL_OPERATIONS_TOKEN: tokenFor('reviewer'),
      DALEEL_CONSOLE_AUTH_MODE: 'oidc-proxy', DALEEL_CONSOLE_OIDC_ISSUER: issuer, DALEEL_CONSOLE_OIDC_AUDIENCE: audience,
      DALEEL_CONSOLE_OIDC_JWKS_FILE: jwks, DALEEL_CONSOLE_OIDC_OPERATORS_FILE: mapping,
    };
    console = await startConsole(baseConfig);
    const legacy = await read('/api/operations/operator', { token: reviewer });
    assert.equal(legacy.status, 403);
    assert.match(legacy.body, /named Operations operator/);
    await console.close();
    console = undefined;
    console = await startConsole({ ...baseConfig, DALEEL_CONSOLE_OIDC_JWKS_FILE: join(directory, 'absent.json') });
    const invalidConfig = await read('/api/operations', { token: reviewer });
    assert.equal(invalidConfig.status, 503);
    assert(!invalidConfig.body.includes(tokenFor('reviewer')) && !invalidConfig.body.includes('absent.json'));
  } finally {
    try { await console?.close(); }
    finally {
      await backend?.close();
      assert.equal(dirname(resolve(directory)), root);
      await rm(directory, { recursive: true, force: true });
    }
  }
});

test('the production console reaches real Operations through localhost without leaking to a process proxy', {
  skip: !process.allowedNodeEnvironmentFlags.has('--use-env-proxy'),
}, async (t) => {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-console-loopback-proxy-'));
  const captured = [];
  const capture = (request) => captured.push({ path: request.url, hasAuthorization: Boolean(request.headers.authorization) });
  const proxy = createServer((request, response) => {
    capture(request);
    response.writeHead(502).end();
  });
  proxy.on('connect', (request, socket) => {
    capture(request);
    socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  });
  let backend;
  let console;
  try {
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    const proxyOrigin = `http://127.0.0.1:${proxy.address().port}`;
    const operator = 'dedicated-synthetic-console-loopback-operator-token';
    backend = await startDaleelOperations({ directory, port: 0, env: { DALEEL_OPERATIONS_TOKEN: operator } });
    const backendUrl = new URL(backend.origin);
    backendUrl.hostname = 'localhost';
    const controlUrl = new URL('/proxy-control', backendUrl);
    const uiOrigin = 'http://localhost:3000';
    const uiHost = new URL(uiOrigin).host;
    const action = { type: 'enqueue', routeId, requestId: 'direct-console', subject: 'Synthetic console job', payload: { local: true } };
    const act = backend.service.act.bind(backend.service);
    let enqueueAttempts = 0;
    t.mock.method(backend.service, 'act', (operation, ...args) => {
      if (operation.type === 'enqueue' && operation.requestId === action.requestId) enqueueAttempts++;
      return act(operation, ...args);
    });
    console = await startConsole({ ORIGIN: uiOrigin, DALEEL_OPERATIONS_URL: backendUrl.origin, DALEEL_OPERATIONS_TOKEN: operator,
      DALEEL_CONSOLE_AUTH_MODE: 'local', DALEEL_FIXTURE_PROXY_CONTROL: controlUrl.href,
      NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxyOrigin, http_proxy: proxyOrigin, NO_PROXY: '', no_proxy: '',
    });
    assert.equal(captured.length, 1);
    assert([controlUrl.href, controlUrl.host].includes(captured[0].path));
    assert.equal(captured[0].hasAuthorization, false);

    const identity = await rawRequest(console.port, '/api/operations/operator', { host: uiHost });
    assert.equal(identity.status, 200);
    const submitted = await rawRequest(console.port, '/api/operations', { host: uiHost, origin: uiOrigin, body: action });
    assert.equal(submitted.status, 200);
    assert.equal(backend.service.jobByRequestId(routeId, action.requestId)?.status, 'queued');
    assert.equal(enqueueAttempts, 1);
    assert.equal(captured.length, 1);
    assert(!identity.body.includes(operator) && !submitted.body.includes(operator));
  } finally {
    await console?.close();
    await backend?.close();
    if (proxy.listening) await new Promise((done) => { proxy.close(done); proxy.closeAllConnections(); });
    assert.equal(dirname(resolve(directory)), root);
    await rm(directory, { recursive: true, force: true });
  }
});
