import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { createServer as httpsServer, request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { SignJWT } from 'jose';
import { startDaleelOperations } from '../scripts/operations.mjs';

const run = promisify(execFile);
const repository = fileURLToPath(new URL('../', import.meta.url));
const proxyExecutable = process.env.DALEEL_OIDC_PROXY_BINARY;
const openssl = process.env.DALEEL_TEST_OPENSSL || 'openssl';
const audience = 'daleel-team-rehearsal';
const routeId = 'support-triage';
const users = {
  reviewer: { id: 'pilot-reviewer', userRole: 'reviewer' },
  dispatcher: { id: 'pilot-dispatcher', userRole: 'dispatcher' },
  admin: { id: 'pilot-admin', userRole: 'admin' },
};

function safeEnvironment(override = {}) {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(OAUTH2_PROXY_|DALEEL_|HOST$|PORT$|ORIGIN$|ADDRESS_HEADER$|PROTOCOL_HEADER$|HOST_HEADER$|PORT_HEADER$)/i.test(key)));
  return { ...inherited, ...override };
}

async function bind(server, host) {
  server.listen(0, host);
  await once(server, 'listening');
  return server.address().port;
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

function closeChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  const done = once(child, 'exit');
  child.kill();
  return done;
}

function sendJson(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(value));
}

function getAuthorization(request, form) {
  return /^Basic ([A-Za-z0-9+/=]+)$/.exec(request.headers.authorization ?? '')?.[1]
    ?? Buffer.from(`${form.get('client_id')}:${form.get('client_secret')}`).toString('base64');
}

async function identityProvider(tls, expectedRedirect, clientSecret) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'local-idp-fixture', alg: 'RS256', use: 'sig' };
  const keys = { keys: [jwk] };
  const codes = new Map();
  const completed = [];
  let issuer;
  const server = httpsServer(tls, async (request, response) => {
    try {
      const url = new URL(request.url, issuer);
      if (url.pathname === '/.well-known/openid-configuration') {
        return sendJson(response, 200, {
          issuer,
          authorization_endpoint: issuer + '/authorize',
          token_endpoint: issuer + '/token',
          jwks_uri: issuer + '/jwks',
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
        });
      }
      if (url.pathname === '/jwks') return sendJson(response, 200, keys);
      if (url.pathname === '/authorize' && request.method === 'GET') {
        const search = url.searchParams;
        const { state, nonce, code_challenge: challenge } = Object.fromEntries(search);
        assert.equal(search.get('client_id'), audience);
        assert.equal(search.get('redirect_uri'), expectedRedirect);
        assert.equal(search.get('response_type'), 'code');
        assert.equal(search.get('code_challenge_method'), 'S256');
        assert(state && nonce && challenge);
        const user = users[request.headers['x-local-test-role']];
        assert(user, 'The local identity fixture requires an explicit test user');
        const code = randomBytes(24).toString('base64url');
        codes.set(code, { user, nonce, challenge });
        const callback = new URL(expectedRedirect);
        callback.searchParams.set('code', code);
        callback.searchParams.set('state', state);
        return response.writeHead(302, { location: callback.href }).end();
      }
      if (url.pathname === '/token' && request.method === 'POST') {
        let body = '';
        for await (const chunk of request) body += String(chunk);
        const form = new URLSearchParams(body);
        assert.equal(Buffer.from(getAuthorization(request, form), 'base64').toString(), `${audience}:${clientSecret}`);
        assert.equal(form.get('redirect_uri'), expectedRedirect);
        assert.equal(form.get('grant_type'), 'authorization_code');
        const code = form.get('code');
        const entry = codes.get(code);
        assert(entry && codes.delete(code));
        assert.equal(createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url'), entry.challenge);
        const idToken = await new SignJWT({
          email: `${entry.user.id}@example.test`, email_verified: true, nonce: entry.nonce,
        }).setProtectedHeader({ alg: 'RS256', kid: jwk.kid, typ: 'JWT' })
          .setIssuer(issuer).setAudience(audience).setSubject(entry.user.id).setIssuedAt().setExpirationTime('5m').sign(privateKey);
        completed.push(entry.user.id);
        return sendJson(response, 200, { token_type: 'Bearer', expires_in: 300, access_token: randomBytes(32).toString('base64url'), id_token: idToken });
      }
      return sendJson(response, 404, { error: 'fixture_route_missing' });
    } catch {
      return sendJson(response, 400, { error: 'fixture_oidc_request_invalid' });
    }
  });
  issuer = `https://localhost:${await bind(server, 'localhost')}`;
  return { issuer, keys, completed, close: () => closeServer(server) };
}

async function startConsole(env) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { createServer } from 'node:http';
    import { handler } from './demo-ui/build/handler.js';
    const server = createServer(handler);
    server.listen(0, '127.0.0.1', () => console.log(server.address().port));
  `], { cwd: repository, env: safeEnvironment(env), stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const lines = createInterface({ input: child.stdout });
  try {
    const deadline = AbortSignal.timeout(10_000);
    const port = await Promise.race([
      once(lines, 'line', { signal: deadline }).then(([line]) => Number(line)),
      once(child, 'exit', { signal: deadline }).then(() => { throw new Error('The Operations console stopped'); }),
    ]);
    assert(Number.isInteger(port) && port > 0);
    return { port, close: () => closeChild(child) };
  } catch (error) {
    await closeChild(child);
    throw error;
  }
}

function call(url, ca, { headers = {}, body } = {}) {
  const bytes = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const outgoing = httpsRequest(url, {
      ca, timeout: 5000, method: bytes === undefined ? 'GET' : 'POST',
      headers: bytes === undefined ? headers : { ...headers, 'content-type': 'application/json', 'content-length': Buffer.byteLength(bytes) },
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') }));
      response.on('error', reject);
    });
    outgoing.once('timeout', () => outgoing.destroy(new Error('The local TLS request timed out')));
    outgoing.once('error', reject);
    outgoing.end(bytes);
  });
}

function session({ origin, idp, ca, role }) {
  const cookies = new Map();
  const request = async (target, options = {}) => {
    const url = new URL(target, origin);
    assert([origin, idp].includes(url.origin), 'Unexpected redirect from the isolated identity fixture');
    const headers = { ...options.headers };
    if (url.origin === origin && cookies.size) headers.cookie = [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
    if (url.origin === idp && role) headers['x-local-test-role'] = role;
    const result = await call(url, ca, { ...options, headers });
    if (url.origin === origin) {
      for (const line of result.headers['set-cookie'] ?? []) {
        const [pair] = line.split(';', 1);
        const equal = pair.indexOf('=');
        assert(equal > 0);
        assert.match(line, /; Secure/i);
        assert.match(line, /; HttpOnly/i);
        if (pair.slice(equal + 1)) cookies.set(pair.slice(0, equal), pair.slice(equal + 1));
        else cookies.delete(pair.slice(0, equal));
      }
    }
    return { ...result, url };
  };
  return {
    request,
    async signIn() {
      let current = await request('/operations');
      for (let follow = 0; follow < 8 && current.headers.location; follow += 1) {
        assert(current.status >= 300 && current.status < 400);
        current = await request(new URL(current.headers.location, current.url));
      }
      return current;
    },
  };
}

test('OAuth2 Proxy signs in distinct buyers over TLS and forwards their correct Operations permissions', {
  skip: !proxyExecutable && 'Set DALEEL_OIDC_PROXY_BINARY to a verified OAuth2 Proxy executable',
  timeout: 60_000,
}, async () => {
  const temporaryRoot = resolve(tmpdir());
  const directory = await mkdtemp(join(temporaryRoot, 'daleel-real-oidc-'));
  const keyFile = join(directory, 'fixture-key.pem');
  const certFile = join(directory, 'fixture-cert.pem');
  const clientSecret = randomBytes(32).toString('base64url');
  const credentials = Object.values(users).map(({ id, userRole: role }) => ({ id, role, token: randomBytes(42).toString('base64url') }));
  const tokens = new Map(credentials.map(({ id, token }) => [id, token]));
  let backend;
  let console;
  let idp;
  let proxy;
  try {
    const opensslConfig = join(directory, 'openssl.cnf');
    await writeFile(opensslConfig, '[req]\ndistinguished_name = fixture_subject\n[fixture_subject]\n');
    await run(openssl, [
      'req', '-config', opensslConfig, '-new', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=Local Daleel OIDC Fixture',
      '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
      '-keyout', keyFile, '-out', certFile,
    ], { cwd: directory, timeout: 10_000, windowsHide: true });
    const tls = { key: await readFile(keyFile), cert: await readFile(certFile) };
    const reserved = httpServer();
    const port = await bind(reserved, '127.0.0.1');
    await closeServer(reserved);
    const origin = `https://127.0.0.1:${port}`;
    const redirect = origin + '/oauth2/callback';
    idp = await identityProvider(tls, redirect, clientSecret);
    const roster = join(directory, 'operators.json');
    const jwks = join(directory, 'idp-public-keys.json');
    const mapping = join(directory, 'asserted-operators.json');
    await Promise.all([
      writeFile(roster, JSON.stringify(credentials)),
      writeFile(jwks, JSON.stringify(idp.keys)),
      writeFile(mapping, JSON.stringify(credentials.map(({ id: subject, token }) => ({ subject, token })))),
    ]);
    backend = await startDaleelOperations({ profile: 'fixture', port: 0, directory: join(directory, 'state'), env: {
      DALEEL_OPERATIONS_OPERATORS_FILE: roster, DALEEL_OPERATIONS_REQUIRE_DISTINCT_RELEASER: '1',
    } });
    console = await startConsole({
      ORIGIN: origin, DALEEL_OPERATIONS_URL: backend.origin, DALEEL_CONSOLE_AUTH_MODE: 'oidc-proxy',
      DALEEL_CONSOLE_OIDC_ISSUER: idp.issuer, DALEEL_CONSOLE_OIDC_AUDIENCE: audience,
      DALEEL_CONSOLE_OIDC_JWKS_FILE: jwks, DALEEL_CONSOLE_OIDC_OPERATORS_FILE: mapping,
    });
    proxy = spawn(proxyExecutable, [
      '--provider=oidc', `--oidc-issuer-url=${idp.issuer}`, `--provider-ca-file=${certFile}`,
      `--client-id=${audience}`, `--redirect-url=${redirect}`, '--email-domain=example.test',
      `--https-address=127.0.0.1:${port}`, '--http-address=127.0.0.1:0',
      `--tls-cert-file=${certFile}`, `--tls-key-file=${keyFile}`, `--upstream=http://127.0.0.1:${console.port}`,
      '--insecure-oidc-skip-nonce=false', '--code-challenge-method=S256', '--skip-provider-button=true',
      '--cookie-secure=true', '--cookie-httponly=true', '--cookie-samesite=lax',
      '--skip-claims-from-profile-url=true', '--pass-authorization-header=true', '--pass-basic-auth=false',
      '--pass-user-headers=false', '--skip-jwt-bearer-tokens=false', '--request-logging=false',
    ], { env: safeEnvironment({
      OAUTH2_PROXY_CLIENT_SECRET: clientSecret, OAUTH2_PROXY_COOKIE_SECRET: randomBytes(32).toString('base64url'),
    }), stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    const ca = tls.cert;
    let startupError = '';
    let launchFailed = false;
    proxy.once('error', () => { launchFailed = true; });
    proxy.stderr.on('data', (chunk) => {
      if (startupError.length < 8192) startupError += chunk.toString('utf8').slice(0, 8192 - startupError.length);
    });
    let readiness;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      assert(!launchFailed, 'The configured OAuth2 Proxy executable could not start');
      assert.equal(proxy.exitCode, null, startupError.trim().split('\n').at(-1)?.replaceAll(clientSecret, '[redacted]') || 'OAuth2 Proxy stopped during startup');
      readiness = await call(origin + '/ping', ca).catch(() => undefined);
      if (readiness?.status === 200) break;
      await delay(200);
    }
    assert.equal(readiness?.status, 200);
    startupError = '';

    const anon = await call(origin + '/operations', ca, { headers: { 'x-auth-request-user': 'pilot-admin' } });
    assert.equal(anon.status, 302);
    const sessions = Object.fromEntries(Object.keys(users).map((role) => [role, session({ origin, idp: idp.issuer, ca, role })]));
    for (const [role, buyer] of Object.entries(sessions)) {
      const signedIn = await buyer.signIn();
      assert.equal(signedIn.status, 200, `${role} did not complete the local OAuth handshake`);
      assert.match(signedIn.body, /Support triage/);
      const identity = JSON.parse((await buyer.request('/api/operations/operator')).body);
      assert.equal(identity.id, users[role].id);
      assert.equal(identity.role, role);
      for (const token of tokens.values()) assert(!signedIn.body.includes(token));
    }
    assert.deepEqual(idp.completed, Object.values(users).map(({ id }) => id));

    const mutate = (role, body, requestOrigin = origin) => sessions[role].request('/api/operations', { body, headers: { origin: requestOrigin } });
    const enqueue = { type: 'enqueue', routeId, requestId: 'real-proxy-job', subject: 'Team pilot', payload: { synthetic: true } };
    assert.equal((await mutate('dispatcher', enqueue, idp.issuer)).status, 403);
    assert.equal((await mutate('reviewer', enqueue)).status, 403);
    assert.equal((await mutate('dispatcher', enqueue)).status, 200);
    for (let cycle = 0; cycle < 2; cycle += 1) assert.equal((await mutate('admin', { type: 'fixture-advance' })).status, 200);
    const snapshot = JSON.parse((await sessions.reviewer.request('/api/operations')).body);
    assert.equal((await mutate('admin', { type: 'approve', routeId, reviewId: snapshot.routes[0].review.id, note: 'Rehearsal review' })).status, 200);
    const queue = JSON.parse((await sessions.dispatcher.request('/api/operations/queue?routeId=' + routeId)).body);
    const release = { type: 'release', routeId, jobIds: [queue.jobs[0].id] };
    const sameBuyer = await mutate('admin', release);
    assert.equal(sameBuyer.status, 403);
    assert.match(sameBuyer.body, /different named operator/);
    assert.equal((await mutate('dispatcher', release)).status, 200);
    const audit = JSON.parse((await sessions.admin.request('/api/operations/audit?routeId=' + routeId)).body);
    assert(audit.events.some(({ type, actor }) => type === 'successor_approved' && actor === 'operator:pilot-admin'));
    assert(audit.events.some(({ type, actor }) => type === 'job_delivered' && actor === 'operator:pilot-dispatcher'));
  } finally {
    if (proxy) await closeChild(proxy);
    await console?.close();
    await backend?.close();
    await idp?.close();
    assert.equal(dirname(resolve(directory)), temporaryRoot);
    await rm(directory, { recursive: true, force: true });
  }
});
