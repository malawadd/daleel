import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import test from 'node:test';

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
    assert.equal(reply.status, 201);
    await reply.body.cancel();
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
