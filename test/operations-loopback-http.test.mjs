import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import test from 'node:test';
import { createOperationsIntakeClient } from '../dist/index.js';
import { postWebhookIntake } from '../dist/connectors/webhook-intake.js';
import { requestOperationsLoopback } from '../dist/operations/loopback-http.js';

const jobId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const token = 'synthetic-intake-only-for-loopback-test';
const job = { requestId: 'source:synthetic', subject: 'Synthetic case', payload: { ticketId: '123' } };

async function serve(t, handler, connect) {
  const server = createServer(handler);
  if (connect) server.on('connect', connect);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((done) => { server.close(done); server.closeAllConnections(); }));
  return `http://127.0.0.1:${server.address().port}`;
}

test('short intake calls reuse a proxy-free socket and make one POST when it resets', async (t) => {
  const sockets = new Set();
  const attempts = [];
  const origin = await serve(t, async (request, response) => {
    sockets.add(request.socket);
    assert.equal(request.headers.authorization, `Bearer ${token}`);
    if (request.method === 'POST') {
      const chunks = [];
      for await (const part of request) chunks.push(part);
      const { requestId } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      attempts.push(requestId);
      if (requestId === 'source:reset') return request.socket.destroy();
      response.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ id: jobId, status: 'queued', duplicate: false }));
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: jobId, status: 'queued', updatedAt: 1000 }));
  });
  const client = createOperationsIntakeClient({ origin, intakeToken: token });
  for (let index = 0; index < 10; index++) assert.equal((await client.status(jobId)).status, 'queued');
  assert.equal(sockets.size, 1);
  const target = new URL('/v1/operations/intake', origin);
  for (let index = 0; index < 6; index++) {
    const body = JSON.stringify({ ...job, requestId: `source:job-${index}` });
    assert.equal(await postWebhookIntake(target, token, body, AbortSignal.timeout(2500)), 201);
    // Let the acknowledgement reader return the completed socket to the pool.
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert(sockets.size <= 2);

  await assert.rejects(client.enqueue({ ...job, requestId: 'source:reset' }), { code: 'NETWORK_ERROR', retryable: true });
  assert.equal(attempts.filter((id) => id === 'source:reset').length, 1);
  assert.equal((await client.status(jobId)).status, 'queued');
});

test('loopback intake and signed webhook forwarding stay on the local socket with an active process proxy', {
  skip: !process.allowedNodeEnvironmentFlags.has('--use-env-proxy'),
}, async (t) => {
  const proxied = [];
  const proxy = await serve(t, (request, response) => {
    proxied.push({ authorization: request.headers.authorization, path: request.url });
    response.writeHead(502).end();
  }, (request, socket) => {
    proxied.push({ authorization: request.headers.authorization, path: request.url });
    socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  });
  const requests = [];
  const endpoint = await serve(t, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({ path: request.url, bearer: request.headers.authorization, body: Buffer.concat(chunks).toString() });
    const status = request.method === 'POST' ? 201 : 200;
    const body = request.method === 'POST' ? { id: jobId, status: 'queued', duplicate: false }
      : { id: jobId, status: 'queued', updatedAt: 1000 };
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  });
  const moduleUrl = new URL('../dist/index.js', import.meta.url).href;
  const webhookModule = new URL('../dist/connectors/webhook-intake.js', import.meta.url).href;
  const code = `
    import assert from 'node:assert/strict';
    import { createOperationsIntakeClient } from ${JSON.stringify(moduleUrl)};
    import { postWebhookIntake } from ${JSON.stringify(webhookModule)};
    const { FIXTURE_OPERATIONS_ORIGIN: origin, FIXTURE_SOURCE_KEY: token } = process.env;
    await fetch(origin + '/proxy-check', { signal: AbortSignal.timeout(2500) }).catch(() => {});
    const job = ${JSON.stringify(job)};
    const client = createOperationsIntakeClient({ origin, intakeToken: token });
    const queued = await client.enqueue(job);
    assert.equal((await client.status(queued.id)).status, 'queued');
    const reply = await postWebhookIntake(new URL('/v1/operations/intake', origin), token, JSON.stringify(job), AbortSignal.timeout(3000));
    assert.equal(reply, 201);
  `;
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', code], {
    env: { ...process.env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxy, http_proxy: proxy, NO_PROXY: '', no_proxy: '',
      FIXTURE_OPERATIONS_ORIGIN: endpoint, FIXTURE_SOURCE_KEY: token },
    timeout: 10_000,
  });
  assert.equal(proxied.length, 1);
  assert.equal(proxied[0].authorization, undefined);
  assert([`${endpoint}/proxy-check`, new URL(endpoint).host].includes(proxied[0].path));
  assert.deepEqual(requests, [
    { path: '/v1/operations/intake', bearer: `Bearer ${token}`, body: JSON.stringify(job) },
    { path: `/v1/operations/intake/status?jobId=${jobId}`, bearer: `Bearer ${token}`, body: '' },
    { path: '/v1/operations/intake', bearer: `Bearer ${token}`, body: JSON.stringify(job) },
  ]);
});

test('localhost selects a family before a POST and never retries after that POST reaches a listener', async (t) => {
  const calls = [];
  const ipv6 = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    calls.push({ family: 6, method: request.method, body: Buffer.concat(chunks).toString() });
    if (request.method === 'POST') request.socket.destroy();
    else response.writeHead(204).end();
  });
  ipv6.listen(0, '::1');
  try { await once(ipv6, 'listening'); }
  catch (error) {
    if (['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(error.code)) return t.skip('IPv6 loopback is unavailable');
    throw error;
  }
  t.after(() => new Promise((done) => ipv6.close(done)));
  const port = ipv6.address().port;
  const ipv4 = createServer((request, response) => {
    calls.push({ family: 4, method: request.method });
    request.resume();
    response.writeHead(204).end();
  });
  ipv4.listen(port, '127.0.0.1');
  await once(ipv4, 'listening');
  t.after(() => new Promise((done) => ipv4.close(done)));

  const body = JSON.stringify({ subject: 'Résumé' });
  const signal = AbortSignal.timeout(3000);
  const literal = await requestOperationsLoopback(new URL(`http://[::1]:${port}/fixture`), {
    method: 'GET', headers: {}, signal,
  });
  assert.equal(literal.status, 204);
  await assert.rejects(requestOperationsLoopback(new URL(`http://localhost:${port}/fixture`), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body, signal,
  }), { code: 'ECONNRESET' });
  assert.deepEqual(calls, [{ family: 6, method: 'GET', body: '' }, { family: 6, method: 'POST', body }]);
});
