import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { listenBuyerHttp } from '../dist/http.js';
import { createSupplierTransport, JOB_PATH, PROOF_PATH, sealJob, signingPublicKeyHex, verifySupplierProof } from '../dist/protocol.js';
import { createSupplierHandler, SqliteSupplierStore } from '../dist/supplier.js';

const SUPPLIER_TOKEN = 'local-daleel-fixture-token-a';
const CUSTOMER_TOKEN = 'local-daleel-fixture-token-b';
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const KEY_HEX = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex');

async function listen(t) {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

async function supplier(t, options = {}) {
  const { server, origin } = await listen(t);
  const executed = [];
  const handler = createSupplierHandler({
    origin,
    allowLoopbackHttp: true,
    accessToken: SUPPLIER_TOKEN,
    authorize: async (_context, key) => key === KEY_HEX,
    getSigningKey: async () => privateKey,
    executeJob: async (context, job) => { executed.push({ context, job }); },
    ...options,
  });
  server.on('request', handler);
  return { origin, executed, transport: createSupplierTransport({ origin, allowLoopbackHttp: true, accessToken: SUPPLIER_TOKEN }) };
}

function challenge(origin, add = {}) {
  return {
    tenantId: 'customer-a', routeId: 'support-triage', action: 'classify-ticket', requestId: 'ticket-1',
    origin, chainId: 'ccd:4221332d34e1694168c2a0c0b3fd0f27', tokenId: '2333', owner: 'test-operator',
    custodyEpoch: 'transfer-1', bindingRevision: 'attach-2', challengeId: randomUUID(), expiresAt: Date.now() + 20_000,
    ...add,
  };
}

async function prepare(transport, context, job) {
  const proof = await transport.requestProof(context);
  return sealJob(await verifySupplierProof(proof, context, KEY_HEX), job);
}

async function post(origin, path, body, accessToken = SUPPLIER_TOKEN) {
  return fetch(`${origin}${path}`, {
    method: 'POST', headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('a verified recipient decrypts one job and returns the same opaque receipt on a new delivery attempt', async (t) => {
  const { origin, executed, transport } = await supplier(t);
  const context = challenge(origin);
  const job = { title: 'Private fictional customer issue', category: 'logistics' };
  const envelope = await prepare(transport, context, job);
  assert.equal(envelope.includes(job.title), false);
  const first = await transport.deliver(context, envelope);
  assert.match(first.receiptId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(executed.map((entry) => entry.job), [job]);
  assert.equal(executed[0].context.requestId, context.requestId);
  await assert.rejects(transport.deliver(context, envelope), /409/);
  const repeat = challenge(origin);
  assert.deepEqual(await transport.deliver(repeat, await prepare(transport, repeat, job)), first);
  assert.equal(executed.length, 1);
});

test('the signed proof fixes every field and uses the exact active Ed25519 key', async (t) => {
  const { origin, transport } = await supplier(t);
  assert.equal(signingPublicKeyHex(privateKey), KEY_HEX);
  const context = challenge(origin);
  const proof = await transport.requestProof(context);
  for (const replacement of [
    { tenantId: 'customer-b' }, { routeId: 'billing' }, { action: 'export' }, { requestId: 'another-id' },
    { origin: 'https://separate.invalid' }, { chainId: 'ccd:elsewhere' }, { tokenId: '12' }, { owner: 'previous' },
    { custodyEpoch: 'previous' }, { bindingRevision: 'another-key' }, { challengeId: randomUUID() },
    { expiresAt: context.expiresAt + 1000 },
  ]) {
    await assert.rejects(verifySupplierProof(proof, { ...context, ...replacement }, KEY_HEX), /match/);
  }
  await assert.rejects(verifySupplierProof(proof, context, 'ab'.repeat(32)), /signature/);
  await assert.rejects(verifySupplierProof(proof, context, KEY_HEX, context.expiresAt), /Expired/);
  await assert.rejects(transport.requestProof(context), /409/);
  assert.equal((await post(origin, PROOF_PATH, { ...context, job: {} })).status, 400);
});

test('supplier final authorization runs again and holds a job when custody changes after proof issuance', async (t) => {
  let isAuthorized = true;
  let authorityReads = 0;
  const { origin, executed, transport } = await supplier(t, {
    authorize: () => { authorityReads++; return isAuthorized; },
  });
  const context = challenge(origin);
  const envelope = await prepare(transport, context, { note: 'synthetic' });
  isAuthorized = false;
  const response = await post(origin, JOB_PATH, { challenge: context, envelope });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: 'AUTHORITY_CHANGED' });
  assert.equal(authorityReads, 2);
  assert.equal(executed.length, 0);
  await assert.rejects(transport.deliver(context, envelope), /409/);
});

test('an issued envelope can only go to its one-use challenge and configured origin', async (t) => {
  const { origin, executed, transport } = await supplier(t);
  const first = challenge(origin, { requestId: 'first' });
  const second = challenge(origin, { requestId: 'second' });
  const firstEnvelope = await prepare(transport, first, { note: 'sample' });
  const secondEnvelope = await prepare(transport, second, { note: 'other sample' });
  await assert.rejects(transport.deliver(second, firstEnvelope), /400/);
  await assert.rejects(transport.deliver({ ...first, origin: 'https://redirect.invalid' }, firstEnvelope), /origin/);
  assert.equal(executed.length, 0);
  await transport.deliver(second, secondEnvelope);
  assert.equal(executed.length, 1);
});

test('per-tenant tokens and request claims keep separate buyers independent', async (t) => {
  const { origin, executed, transport } = await supplier(t, {
    accessToken: (tenantId) => ({ 'customer-a': SUPPLIER_TOKEN, 'customer-b': CUSTOMER_TOKEN })[tenantId],
  });
  const first = challenge(origin);
  const second = challenge(origin, { tenantId: 'customer-b' });
  await assert.rejects(transport.requestProof(second), /401/);
  const secondTransport = createSupplierTransport({ origin, allowLoopbackHttp: true, accessToken: CUSTOMER_TOKEN });
  await transport.deliver(first, await prepare(transport, first, { label: 'a' }));
  await secondTransport.deliver(second, await prepare(secondTransport, second, { label: 'b' }));
  assert.deepEqual(executed.map((entry) => entry.context.tenantId), ['customer-a', 'customer-b']);
});

test('SQLite keeps finished and uncertain claims through a reopen', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daleel-store-'));
  const file = join(dir, 'requests.sqlite');
  t.after(() => {
    for (const name of readdirSync(dir)) unlinkSync(join(dir, name));
    rmdirSync(dir);
  });
  const first = { tenantId: 'customer-a', routeId: 'support', action: 'classify', requestId: 'first' };
  const second = { ...first, requestId: 'second' };
  const store = new SqliteSupplierStore(file);
  assert.deepEqual(store.claim(first), { status: 'claimed' });
  assert.deepEqual(store.claim(second), { status: 'claimed' });
  store.complete(second, 'opaque-receipt');
  store.close();
  const reopened = new SqliteSupplierStore(file);
  try {
    assert.deepEqual(reopened.status({ ...first, requestId: 'unknown' }), { status: 'missing' });
    assert.deepEqual(reopened.status(second), { status: 'completed', receiptId: 'opaque-receipt' });
    assert.deepEqual(reopened.claim(first), { status: 'pending' });
    assert.deepEqual(reopened.claim(second), { status: 'completed', receiptId: 'opaque-receipt' });
    assert.deepEqual(reopened.claim({ ...second, action: 'different-action' }), { status: 'conflict' });
  } finally {
    reopened.close();
  }
});

test('loopback buyer accepts one authenticated private job and preserves app-level held outcomes', async (t) => {
  const called = [];
  const server = await listenBuyerHttp({
    port: 0, accessToken: CUSTOMER_TOKEN,
    gate: {
      async dispatch(request, loadJob) {
        called.push(request);
        if (request.requestId === 'held') return { status: 'held', reason: 'OWNER_CHANGED', evidenceId: 'e-1' };
        assert.deepEqual(await loadJob(), { name: 'Fictional case' });
        return { status: 'delivered', receiptId: 'rcpt-1', evidenceId: 'e-2' };
      },
    },
  });
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const job = { routeId: 'r', action: 'a', requestId: 'held', job: { name: 'Fictional case' } };
  assert.equal((await post(origin, '/v1/dispatch', job)).status, 401);
  assert.equal((await post(origin, '/v1/dispatch', { ...job, origin }, CUSTOMER_TOKEN)).status, 400);
  assert.equal((await post(origin, '/v1/dispatch', { ...job, job: 'x'.repeat(70_000) }, CUSTOMER_TOKEN)).status, 413);
  const held = await post(origin, '/v1/dispatch', job, CUSTOMER_TOKEN);
  assert.equal(held.status, 200);
  assert.equal((await held.json()).status, 'held');
  const delivered = await post(origin, '/v1/dispatch', { ...job, requestId: 'released' }, CUSTOMER_TOKEN);
  assert.equal((await delivered.json()).status, 'delivered');
  assert.equal(called.length, 2);
});

test('supplier transport requires HTTPS unless enabled for loopback and never follows a redirect', async (t) => {
  const redirected = await listen(t);
  let hits = 0;
  redirected.server.on('request', (_request, response) => { hits++; response.end(); });
  const initial = await listen(t);
  initial.server.on('request', (_request, response) => {
    response.writeHead(307, { location: `${redirected.origin}${PROOF_PATH}` });
    response.end();
  });
  assert.throws(() => createSupplierTransport({ origin: initial.origin, accessToken: SUPPLIER_TOKEN }), /HTTPS/);
  assert.throws(() => createSupplierTransport({ origin: 'http://example.com', accessToken: SUPPLIER_TOKEN, allowLoopbackHttp: true }), /HTTPS/);
  const transport = createSupplierTransport({ origin: initial.origin, accessToken: SUPPLIER_TOKEN, allowLoopbackHttp: true });
  await assert.rejects(transport.requestProof(challenge(initial.origin)));
  assert.equal(hits, 0);
});
