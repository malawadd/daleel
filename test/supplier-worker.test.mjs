import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  createLoopbackSupplierWorker, createRegistrySupplierAuthority, createSupplierHandler, createSupplierTransport,
  DaleelGate, SqliteGateStore, SqliteSupplierStore,
} from '../dist/index.js';
import { signingPublicKeyHex } from '../dist/protocol.js';

const workerToken = 'private-synthetic-worker-token-for-tests';
const supplierToken = 'private-synthetic-supplier-token-for-tests';
const tenantId = 'customer-a';
const routeId = 'support-triage';
const action = 'classify-ticket';
const request = (requestId) => ({ requestId, routeId, action });
const context = { ...request('case-a'), tenantId };
const ticket = { ticketId: '1234', category: 'delivery' };

async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((complete, fail) => {
    server.close((error) => error ? fail(error) : complete());
    server.closeAllConnections();
  }));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

async function supplier(t, workerUrl, completionEndpoint) {
  const { server, origin } = await listen(t);
  const { privateKey } = generateKeyPairSync('ed25519');
  const checkpoint = { height: '1', hash: 'a'.repeat(64), timeMs: Date.now() };
  const owner = 'fixture-provider';
  const keyHex = signingPublicKeyHex(privateKey);
  const policy = {
    routeId, action, chainId: 'ccd:fixture', tokenId: '1', origin, expiresAt: Date.now() + 60_000,
    enrollment: { checkpoint, owner, keyHex },
  };
  const chain = { async read() { return { checkpoint, owner, keyHex, active: true, events: [] }; } };
  const authorityStore = new SqliteGateStore(':memory:');
  const buyerStore = new SqliteGateStore(':memory:');
  const receipts = new SqliteSupplierStore(':memory:');
  t.after(() => { authorityStore.close(); buyerStore.close(); receipts.close(); });
  const authority = createRegistrySupplierAuthority({ chain, store: authorityStore, route: policy, tenantIds: [tenantId] });
  server.on('request', createSupplierHandler({
    origin, allowLoopbackHttp: true, accessToken: supplierToken, store: receipts,
    getSigningKey: () => privateKey,
    authorize: authority.authorize,
    executeJob: createLoopbackSupplierWorker({ endpoint: workerUrl, workerToken, completionEndpoint }),
  }));
  const gate = new DaleelGate({ tenantId, chain, store: buyerStore, routes: [{
    policy, transport: createSupplierTransport({ origin, allowLoopbackHttp: true, accessToken: supplierToken }),
  }] });
  return { gate, receipts };
}

test('the supplier archives a signed receipt only after its private worker confirms the matching completion', async (t) => {
  const calls = [];
  const { origin } = await listen(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    calls.push({ body, headers: req.headers, path: req.url });
    if (body.requestId === 'accepted-only') return res.writeHead(202).end('Private worker response');
    const key = body.requestId === 'mismatched-ack' ? '0'.repeat(64) : req.headers['idempotency-key'];
    res.writeHead(204, { 'Idempotency-Key': key }).end();
  });
  const { gate, receipts } = await supplier(t, `${origin}/private/action`);
  const delivered = await gate.dispatch(request('complete'), () => ticket);
  assert.equal(delivered.status, 'delivered');
  assert.equal(delivered.receiptSource, 'supplier_signature');
  assert.equal(typeof receipts.exportReceipt({ ...request('complete'), tenantId }), 'string');
  assert.deepEqual(await gate.dispatch(request('complete'), () => assert.fail('A completed job was loaded again')), delivered);

  for (const id of ['accepted-only', 'mismatched-ack']) {
    const uncertain = await gate.dispatch(request(id), () => ticket);
    assert.equal(uncertain.status, 'uncertain');
    assert.equal(uncertain.reason, 'DELIVERY_RECONCILIATION_REQUIRED');
    assert.equal(receipts.exportReceipt({ ...request(id), tenantId }), undefined);
    assert.equal((await gate.dispatch(request(id), () => assert.fail('An unresolved job was loaded again'))).status, 'uncertain');
  }
  assert.deepEqual(calls.map(({ body }) => body.requestId), ['complete', 'accepted-only', 'mismatched-ack']);
  assert.equal(new Set(calls.map(({ headers }) => headers['idempotency-key'])).size, 3);
  assert.equal(calls[0].headers.authorization, `Bearer ${workerToken}`);
  assert.match(calls[0].headers['idempotency-key'], /^[a-f0-9]{64}$/);
  assert.equal(calls[0].path, '/private/action');
  assert.deepEqual(calls[0].body, { tenantId, routeId, action, requestId: 'complete', job: ticket });
  assert.doesNotMatch(JSON.stringify(calls[0]), /private-synthetic-supplier-token-for-tests|fixture-provider|custodyEpoch/);
});

test('the SDK uses a fixed loopback worker, a finite deadline, and sanitized errors', async (t) => {
  let redirected = false;
  const target = await listen(t, (_req, res) => { redirected = true; res.writeHead(204).end(); });
  const source = await listen(t, (req, res) => {
    if (req.url === '/redirect') res.writeHead(307, { location: `${target.origin}/worker` }).end();
  });
  const run = (endpoint, timeoutMs = 2000) => createLoopbackSupplierWorker({ endpoint, workerToken, timeoutMs });
  for (const bad of ['http://localhost:7788/worker', 'https://127.0.0.1:7788/worker', 'http://127.0.0.1:0/worker',
    'http://127.0.0.1@external.example:7788/worker', 'http://127.0.0.1:7788/worker?secret=placeholder']) {
    assert.throws(() => run(bad), /literal loopback/);
  }
  assert.throws(() => run(`${source.origin}/worker`, 0), /deadline/);
  for (const completionEndpoint of [`${target.origin}/completion`, `${source.origin}/slow`]) {
    assert.throws(() => createLoopbackSupplierWorker({ endpoint: `${source.origin}/slow`, workerToken, completionEndpoint }), /same local worker origin/);
  }
  const message = { message: 'The local supplier worker did not confirm completion.' };
  await assert.rejects(run(`${source.origin}/redirect`)(context, ticket), message);
  assert.equal(redirected, false);
  await assert.rejects(run(`${source.origin}/slow`, 50)(context, ticket), message);
  await assert.rejects(run(`${source.origin}/slow`)(context, { value: 'x'.repeat(80_000) }), message);
});

test('a process-wide HTTP proxy cannot receive the worker request', async (t) => {
  let proxied = false;
  const proxy = await listen(t, (_req, res) => { proxied = true; res.writeHead(502).end(); });
  const worker = await listen(t, (req, res) => res.writeHead(204, { 'Idempotency-Key': req.headers['idempotency-key'] }).end());
  const moduleUrl = new URL('../dist/index.js', import.meta.url).href;
  const code = `
    import { createLoopbackSupplierWorker } from ${JSON.stringify(moduleUrl)};
    const execute = createLoopbackSupplierWorker({ endpoint: process.env.WORKER_ENDPOINT, workerToken: process.env.WORKER_TOKEN });
    await execute(${JSON.stringify(context)}, ${JSON.stringify(ticket)});
  `;
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', code], {
    env: { ...process.env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxy.origin, http_proxy: proxy.origin,
      NO_PROXY: '', no_proxy: '', WORKER_ENDPOINT: `${worker.origin}/worker`, WORKER_TOKEN: workerToken },
    timeout: 5000,
  });
  assert.equal(proxied, false);
});

test('a completion lookup requires the exact request hash and makes no second POST', async (t) => {
  const methods = [];
  const worker = await listen(t, (incoming, response) => {
    methods.push(incoming.method);
    incoming.resume();
    incoming.on('end', () => {
      if (incoming.method === 'POST') return response.writeHead(503).end();
      response.writeHead(204, {
        'Idempotency-Key': incoming.headers['idempotency-key'], 'X-Daleel-Request-SHA256': '0'.repeat(64),
      }).end();
    });
  });
  const { gate, receipts } = await supplier(t, `${worker.origin}/execute`, `${worker.origin}/completion`);
  const failed = await gate.dispatch(request('inexact'), () => ticket);
  assert.equal(failed.status, 'uncertain');
  assert.equal(receipts.exportReceipt({ ...request('inexact'), tenantId }), undefined);
  await gate.dispatch(request('inexact'), () => assert.fail('An unresolved job was loaded again'));
  assert.deepEqual(methods, ['POST', 'GET']);
});

test('the Python worker commits once and the supplier recovers a lost acknowledgement with a read-only request', {
  skip: process.env.DALEEL_TEST_PYTHON ? false : 'Set DALEEL_TEST_PYTHON to a Python executable to test the cross-language path',
}, async (t) => {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-private-worker-'));
  const database = join(directory, 'worker.sqlite');
  const legacy = new DatabaseSync(database);
  try {
    legacy.exec('CREATE TABLE completed (idempotency_key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, classification TEXT NOT NULL)');
  } finally { legacy.close(); }
  const path = fileURLToPath(new URL('../examples/provider/worker.py', import.meta.url));
  const child = spawn(process.env.DALEEL_TEST_PYTHON, [path, '--port', '0', '--database', database], {
    env: { ...process.env, DALEEL_SUPPLIER_WORKER_TOKEN: workerToken }, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
  });
  const lines = createInterface({ input: child.stdout });
  t.after(async () => {
    lines.close();
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const done = once(child, 'exit');
      child.kill();
      await done;
    }
    assert.equal(dirname(resolve(directory)), root);
    await rm(directory, { recursive: true, force: true });
  });
  const [endpoint] = await once(lines, 'line', { signal: AbortSignal.timeout(5000) });
  assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d+\/v1\/supplier-work$/);
  const exchanges = [];
  const worker = await listen(t, (incoming, response) => {
    const upstream = httpRequest(new URL(incoming.url, endpoint), {
      method: incoming.method, headers: incoming.headers, agent: false,
    }, (reply) => {
      exchanges.push({ method: incoming.method, status: reply.statusCode });
      reply.resume();
      if (incoming.method === 'POST') return response.destroy();
      response.writeHead(reply.statusCode, reply.headers).end();
    });
    upstream.on('error', () => response.destroy());
    incoming.pipe(upstream);
  });
  const { gate, receipts } = await supplier(t, `${worker.origin}/v1/supplier-work`, `${worker.origin}/v1/supplier-work/completion`);
  const conversation = { conversationId: '5d0819f9-74f3-4400-8ed7-e357a0987025', eventType: 'CONVERSATION_TAG_ADDED' };
  const dispatch = await gate.dispatch(request(context.requestId), () => conversation);
  assert.equal(dispatch.status, 'delivered');
  assert.equal(dispatch.receiptSource, 'supplier_signature');
  assert.equal(typeof receipts.exportReceipt(context), 'string');
  assert.deepEqual(exchanges, [{ method: 'POST', status: 204 }, { method: 'GET', status: 204 }]);

  const run = createLoopbackSupplierWorker({ endpoint, workerToken });
  await run(context, conversation);
  await assert.rejects(run(context, { ...conversation, category: 'billing' }), /did not confirm/);
  const db = new DatabaseSync(database);
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM completed').get().count, 1);
    assert.equal(db.prepare('SELECT classification FROM completed').get().classification, 'general');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM completion_digests').get().count, 1);
    db.exec('BEGIN');
    db.prepare('INSERT INTO completed VALUES (?, ?, ?)').run('older-worker', 'older-fingerprint', 'general');
    db.exec('ROLLBACK');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM completion_digests').get().count, 1);
    const recorded = db.prepare('SELECT idempotency_key, request_digest FROM completion_digests').get();
    db.prepare('UPDATE completed SET fingerprint = ? WHERE idempotency_key = ?').run('a-different-completion', recorded.idempotency_key);
    const stale = await fetch(`${endpoint}/completion`, {
      headers: { authorization: `Bearer ${workerToken}`, 'Idempotency-Key': recorded.idempotency_key,
        'X-Daleel-Request-SHA256': recorded.request_digest },
      signal: AbortSignal.timeout(2000),
    });
    assert.equal(stale.status, 404);
    await run({ ...context, requestId: 'legacy-ticket' }, ticket);
    await run({ ...context, requestId: 'new-issue' }, { issueId: '685de91e-64ee-4dee-b76e-dc47a4f5655d', eventType: 'issue.created' });
    await run({ ...context, requestId: 'standard-source' }, { sourceId: 'partner', resourceId: 'a'.repeat(128), eventType: 'task.ready' });
    await assert.rejects(run({ ...context, requestId: 'oversize-reference' }, { resourceId: 'a'.repeat(129) }), /did not confirm/);
    assert.deepEqual(db.prepare('SELECT classification FROM completed ORDER BY classification').all().map(({ classification }) => classification),
      ['delivery', 'general', 'general', 'general']);
  } finally {
    db.close();
  }
});
