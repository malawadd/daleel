import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import {
  attachRequestDrain, createLoopbackSupplierWorker, createRegistrySupplierAuthority, createSupplierHandler, createSupplierTransport, DaleelGate,
  SqliteGateStore, SqliteSupplierStore, verifySupplierReceipt,
} from '../dist/index.js';
import { JOB_PATH, signingPublicKeyHex } from '../dist/protocol.js';
import { dispatchStorageKey } from '../dist/store.js';
import { listenSupplierService } from '../examples/provider/serve.mjs';

test('the request drain only attaches to a server without a request listener', () => {
  const handler = () => {};
  const unavailable = { error: 'SUPPLIER_UNAVAILABLE' };
  assert.throws(() => attachRequestDrain(createServer(handler), handler, unavailable), /before adding a request listener/);
  const server = attachRequestDrain(createServer(), handler, unavailable);
  assert.throws(() => attachRequestDrain(server, handler, unavailable), /before adding a request listener/);
  assert.equal(server.listenerCount('request'), 1);
});

test('the supplier keeps its ledgers open for a worker commit and signed receipt after buyer disconnect', { timeout: 20_000 }, async (t) => {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-supplier-shutdown-'));
  const receiptsPath = join(directory, 'receipts.sqlite');
  const receipts = new SqliteSupplierStore(receiptsPath);
  const authorityStore = new SqliteGateStore(join(directory, 'authority.sqlite'));
  const buyerStore = new SqliteGateStore(join(directory, 'buyer.sqlite'));
  const workerStore = new DatabaseSync(join(directory, 'worker.sqlite'));
  workerStore.exec('PRAGMA synchronous = FULL; CREATE TABLE completed (idempotency_key TEXT PRIMARY KEY)');
  const workerToken = 'synthetic-shutdown-worker-token';
  const supplierToken = 'synthetic-shutdown-supplier-token';
  const workerReceived = Promise.withResolvers();
  const allowCommit = Promise.withResolvers();
  const allowRefresh = Promise.withResolvers();
  const handlerFinished = Promise.withResolvers();
  const abortedBuyer = new AbortController();
  let supplierStarting = false;
  let served;
  const worker = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const part of request) chunks.push(part);
      assert.equal(request.method, 'POST');
      assert.equal(request.headers.authorization, `Bearer ${workerToken}`);
      const idempotencyKey = request.headers['idempotency-key'];
      assert.match(idempotencyKey, /^[a-f0-9]{64}$/);
      workerReceived.resolve(JSON.parse(Buffer.concat(chunks)));
      await allowCommit.promise;
      workerStore.prepare('INSERT INTO completed VALUES (?)').run(idempotencyKey);
      response.writeHead(204, { 'Idempotency-Key': idempotencyKey }).end();
    } catch (error) {
      workerReceived.reject(error);
      response.destroy();
    }
  });
  t.after(async () => {
    abortedBuyer.abort();
    allowCommit.resolve();
    allowRefresh.resolve();
    try { await served?.close(); }
    finally {
      if (worker.listening) await new Promise((done) => worker.close(done));
      if (!supplierStarting) {
        receipts.close();
        authorityStore.close();
      }
      workerStore.close();
      buyerStore.close();
      assert.equal(dirname(resolve(directory)), root);
      await rm(directory, { recursive: true, force: true });
    }
  });

  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  const workerUrl = `http://127.0.0.1:${worker.address().port}/execute`;
  const options = { requestTimeout: 15_000, headersTimeout: 5000 };
  const tlsDirectory = process.env.DALEEL_TEST_SUPPLIER_TLS_DIR;
  const server = tlsDirectory ? createSecureServer({ ...options,
    key: await readFile(join(tlsDirectory, 'supplier.key')), cert: await readFile(join(tlsDirectory, 'supplier.pem')),
  }) : createServer(options);
  let handler;
  let authority;
  let refreshed = false;
  supplierStarting = true;
  served = await listenSupplierService({
    server, host: '127.0.0.1', port: 0, receipts, authorityStore,
    async handler(request, response) {
      await handler(request, response);
      if (request.url === JOB_PATH) handlerFinished.resolve();
    },
    authority: { async synchronize() {
      await allowRefresh.promise;
      await authority.synchronize();
      refreshed = true;
    } },
  });
  const origin = `${tlsDirectory ? 'https' : 'http'}://127.0.0.1:${server.address().port}`;
  const tenantId = 'fixture-buyer';
  const dispatch = { routeId: 'fixture-route', action: 'classify-ticket', requestId: 'shutdown:worker-commit' };
  const scope = { tenantId, ...dispatch };
  const { privateKey } = generateKeyPairSync('ed25519');
  const checkpoint = { height: '1', hash: 'a'.repeat(64), timeMs: Date.now() };
  const enrollment = { checkpoint, owner: 'fixture-supplier', keyHex: signingPublicKeyHex(privateKey) };
  const policy = { routeId: dispatch.routeId, action: dispatch.action, chainId: 'ccd:fixture', tokenId: '1', origin,
    enrollment, expiresAt: Date.now() + 60_000 };
  const chain = { chainId: policy.chainId, async read() { return { ...enrollment, active: true, events: [] }; } };
  authority = createRegistrySupplierAuthority({ chain, store: authorityStore, route: policy, tenantIds: [tenantId] });
  handler = createSupplierHandler({ origin, allowLoopbackHttp: !tlsDirectory, accessToken: supplierToken, store: receipts,
    authorize: authority.authorize, getSigningKey: () => privateKey,
    executeJob: createLoopbackSupplierWorker({ endpoint: workerUrl, workerToken, timeoutMs: 10_000 }) });
  const transport = createSupplierTransport({ origin, allowLoopbackHttp: !tlsDirectory, accessToken: supplierToken });
  const buyer = new DaleelGate({ tenantId, chain, store: buyerStore, routes: [{ policy, transport }] });
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input, init) => String(input) === `${origin}${JOB_PATH}`
    ? originalFetch(input, { ...init, signal: AbortSignal.any([init.signal, abortedBuyer.signal]) })
    : originalFetch(input, init));
  const job = { ticketId: 'Synthetic-42' };
  const pending = buyer.dispatch(dispatch, () => job);
  const request = await Promise.race([workerReceived.promise, pending.then(() => {
    throw new Error('Dispatch finished before the worker could commit.');
  })]);
  assert.deepEqual(request, { ...scope, job });
  const attempt = buyerStore.getSendAttempt(dispatchStorageKey(tenantId, dispatch));
  assert(attempt);
  assert.equal(receipts.status(scope).status, 'pending');
  abortedBuyer.abort();
  assert.equal((await pending).status, 'uncertain');

  const socketsClosed = once(server, 'close');
  const closing = served.close();
  assert.equal(served.close(), closing);
  let drained = false;
  void closing.then(() => { drained = true; }, () => {});
  await socketsClosed;
  await setImmediate();
  assert.equal(drained, false);
  assert.equal(workerStore.prepare('SELECT COUNT(*) AS count FROM completed').get().count, 0);
  assert.equal(receipts.exportReceipt(scope), undefined);

  allowCommit.resolve();
  await handlerFinished.promise;
  const signed = receipts.exportReceipt(scope);
  assert.equal(typeof signed, 'string');
  await verifySupplierReceipt(signed, attempt.challenge, attempt.envelopeSha256, attempt.keyHex);
  assert.equal(workerStore.prepare('SELECT COUNT(*) AS count FROM completed').get().count, 1);
  assert.equal(drained, false);

  allowRefresh.resolve();
  await closing;
  assert.equal(refreshed, true);
  const reopened = new SqliteSupplierStore(receiptsPath);
  try { assert.equal(reopened.exportReceipt(scope), signed); }
  finally { reopened.close(); }
});
