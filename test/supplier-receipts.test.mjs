import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { JOB_PATH, PROOF_PATH, sealJob, signingPublicKeyHex, verifySupplierProof } from '../dist/protocol.js';
import {
  deliveryEnvelopeSha256, SUPPLIER_RECEIPT_HEADER, SUPPLIER_RECEIPT_VERSION, verifySupplierReceipt,
} from '../dist/receipts.js';
import { createSupplierHandler, MemorySupplierStore, SqliteSupplierStore } from '../dist/supplier.js';

const token = 'supplier-receipt-fixture-token';
const initialTime = Date.parse('2026-12-08T05:00:00Z');
const originalKey = generateKeyPairSync('ed25519').privateKey;
const successorKey = generateKeyPairSync('ed25519').privateKey;
const originalHex = signingPublicKeyHex(originalKey);
const successorHex = signingPublicKeyHex(successorKey);
const job = { marker: 'private-test-body', customerEmail: 'redacted@example.invalid' };

async function harness(t, options = {}) {
  let handler;
  const server = createServer((request, response) => handler(request, response));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((done, fail) => server.close((error) => error ? fail(error) : done())));
  handler = createSupplierHandler({
    origin, allowLoopbackHttp: true, accessToken: token,
    authorize: () => true, getSigningKey: () => originalKey, executeJob: () => {}, now: () => initialTime, ...options,
  });

  const post = async (path, body, headers = {}) => {
    const response = await fetch(new URL(path, origin), {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5_000),
    });
    return { status: response.status, body: await response.json() };
  };
  return {
    async prepare({ requestId = 'fixture-request', key = originalHex, now = initialTime, ...overrides } = {}) {
      const challenge = {
        tenantId: 'customer', routeId: 'support', action: 'triage', requestId,
        origin, chainId: 'ccd:fixture', tokenId: '42', owner: 'original-owner',
        custodyEpoch: 'original-custody', bindingRevision: 'original-binding',
        challengeId: randomUUID(), expiresAt: now + 15_000, ...overrides,
      };
      const response = await post(PROOF_PATH, challenge);
      assert.equal(response.status, 200);
      const verified = await verifySupplierProof(response.body.proof, challenge, key, now);
      return { challenge, proof: response.body.proof, envelope: await sealJob(verified, job) };
    },
    send({ challenge, envelope }, includeReceipt = true) {
      const headers = includeReceipt ? { [SUPPLIER_RECEIPT_HEADER]: SUPPLIER_RECEIPT_VERSION } : {};
      return post(JOB_PATH, { challenge, envelope }, headers);
    },
  };
}

async function withDatabase(run) {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-supplier-receipts-'));
  try { return await run(join(directory, 'supplier.sqlite')); }
  finally {
    assert.equal(dirname(resolve(directory)), root);
    await rm(directory, { recursive: true, force: true });
  }
}

test('supplier signs the original completed attempt even when expiry and key rotation happen during execution', async (t) => {
  let now = initialTime;
  let currentKey = originalKey;
  let executions = 0;
  await withDatabase(async (filename) => {
    let store = new SqliteSupplierStore(filename);
    try {
      const live = await harness(t, {
        store, now: () => now, getSigningKey: () => currentKey,
        executeJob(_context, received) {
          assert.deepEqual(received, job);
          executions++;
          now += 60_000;
          currentKey = successorKey;
        },
      });
      const attempt = await live.prepare();
      const { challenge, envelope } = attempt;
      const result = await live.send(attempt);
      assert.equal(result.status, 200);
      const { receiptId, signedReceipt } = result.body;
      const digest = deliveryEnvelopeSha256(envelope);
      assert.deepEqual(await verifySupplierReceipt(signedReceipt, challenge, digest, originalHex), {
        version: 1, challenge, envelopeSha256: digest, receiptId,
      });
      const payload = JSON.parse(Buffer.from(signedReceipt.split('.')[1], 'base64url').toString('utf8'));
      assert(!JSON.stringify(payload).includes(job.marker));
      assert(!JSON.stringify(payload).includes(job.customerEmail));
      assert(!JSON.stringify(payload).includes(envelope));
      await assert.rejects(verifySupplierReceipt(signedReceipt, challenge, digest, successorHex), /Invalid supplier receipt signature/);

      store.close();
      store = new SqliteSupplierStore(filename);
      assert.equal(store.exportReceipt(challenge), signedReceipt);
      assert.equal(store.exportReceipt({ ...challenge, tenantId: 'another-customer' }), undefined);
      assert.equal(store.exportReceipt({ ...challenge, routeId: 'another-route' }), undefined);
      assert.equal(store.exportReceipt({ ...challenge, action: 'another-action' }), undefined);
      assert.equal(executions, 1);
    } finally { store.close(); }
  });
});

test('receipt verification pins all original challenge fields, ciphertext commitment and signing purpose', async (t) => {
  const live = await harness(t);
  const attempt = await live.prepare();
  const completed = await live.send(attempt);
  assert.equal(completed.status, 200);
  const { signedReceipt } = completed.body;
  const { challenge, envelope, proof } = attempt;
  const digest = deliveryEnvelopeSha256(envelope);
  for (const field of ['tenantId', 'routeId', 'action', 'requestId', 'origin', 'chainId', 'owner', 'custodyEpoch', 'bindingRevision', 'challengeId']) {
    await assert.rejects(verifySupplierReceipt(signedReceipt, { ...challenge, [field]: 'another' }, digest, originalHex), /original delivery/);
  }
  await assert.rejects(verifySupplierReceipt(signedReceipt, { ...challenge, tokenId: '43' }, digest, originalHex), /original delivery/);
  await assert.rejects(verifySupplierReceipt(signedReceipt, { ...challenge, expiresAt: challenge.expiresAt + 1 }, digest, originalHex), /original delivery/);
  await assert.rejects(verifySupplierReceipt(signedReceipt, challenge, deliveryEnvelopeSha256(`${envelope}A`), originalHex), /original delivery/);
  await assert.rejects(verifySupplierReceipt(proof, challenge, digest, originalHex), /receipt purpose/);
  const signatureStart = signedReceipt.lastIndexOf('.') + 1;
  const changed = `${signedReceipt.slice(0, signatureStart)}${signedReceipt[signatureStart] === 'A' ? 'B' : 'A'}${signedReceipt.slice(signatureStart + 1)}`;
  await assert.rejects(verifySupplierReceipt(changed, challenge, digest, originalHex), /Invalid supplier receipt signature/);
  await assert.rejects(verifySupplierReceipt('ű'.repeat(5000), challenge, digest, originalHex), /Invalid supplier receipt/);
});

test('legacy response shape and custom stores remain compatible without signing duplicate attempts', async (t) => {
  const store = new MemorySupplierStore();
  let executions = 0;
  const live = await harness(t, { store, executeJob() { executions++; } });
  const first = await live.prepare();
  const legacy = await live.send(first, false);
  assert.equal(legacy.status, 200);
  assert.deepEqual(Object.keys(legacy.body), ['receiptId']);
  const signedReceipt = store.exportReceipt(first.challenge);
  assert.ok(signedReceipt);

  const duplicate = await live.prepare();
  assert.notEqual(first.challenge.challengeId, duplicate.challenge.challengeId);
  assert.deepEqual(await live.send(duplicate), legacy);
  assert.equal(store.exportReceipt(duplicate.challenge), signedReceipt);
  assert.equal(executions, 1);

  let signerCalls = 0;
  const legacyStore = { claim: store.claim.bind(store), complete: store.complete.bind(store) };
  const custom = await harness(t, { store: legacyStore, getSigningKey() { signerCalls++; return originalKey; } });
  const customAttempt = await custom.prepare({ requestId: 'custom-request' });
  const customResult = await custom.send(customAttempt);
  assert.equal(customResult.status, 200);
  assert.deepEqual(Object.keys(customResult.body), ['receiptId']);
  assert.equal(store.exportReceipt(customAttempt.challenge), undefined);
  assert.equal(signerCalls, 1);
});

test('missing or changed signer stops before applying a job, and ambiguous execution never yields a receipt', async (t) => {
  let currentKey = originalKey;
  let mode = 'success';
  let executions = 0;
  const store = new MemorySupplierStore();
  const live = await harness(t, {
    store,
    getSigningKey: () => {
      if (mode === 'signer-unavailable') throw new Error('unavailable');
      return currentKey;
    },
    executeJob: () => {
      executions++;
      if (mode === 'unknown-execution') throw new Error('outcome unknown after downstream call');
    },
  });
  const beforeRotation = await live.prepare({ requestId: 'changing-key' });
  currentKey = successorKey;
  assert.deepEqual(await live.send(beforeRotation), { status: 409, body: { error: 'AUTHORITY_CHANGED' } });
  assert.deepEqual(store.status(beforeRotation.challenge), { status: 'missing' });

  currentKey = originalKey;
  const beforeOutage = await live.prepare({ requestId: 'signer-outage' });
  mode = 'signer-unavailable';
  assert.deepEqual(await live.send(beforeOutage), { status: 503, body: { error: 'SUPPLIER_SIGNING_KEY_UNAVAILABLE' } });
  assert.deepEqual(store.status(beforeOutage.challenge), { status: 'missing' });
  assert.equal(executions, 0);

  mode = 'unknown-execution';
  const unknown = await live.prepare({ requestId: 'uncertain-work' });
  assert.equal((await live.send(unknown)).status, 500);
  assert.deepEqual(store.status(unknown.challenge), { status: 'pending' });
  assert.equal(store.exportReceipt(unknown.challenge), undefined);
  assert.deepEqual(await live.send(await live.prepare({ requestId: 'uncertain-work' })), { status: 409, body: { error: 'REQUEST_ALREADY_CLAIMED' } });
  assert.equal(executions, 1);
});

test('SQLite migration preserves legacy rows and locks completion to the originally claimed attempt', async () => {
  await withDatabase(async (filename) => {
    const old = new DatabaseSync(filename);
    try {
      old.exec(`CREATE TABLE supplier_requests (
        tenant_id TEXT NOT NULL, route_id TEXT NOT NULL, request_id TEXT NOT NULL, action TEXT NOT NULL, receipt_id TEXT,
        PRIMARY KEY (tenant_id, route_id, request_id)
      ) STRICT;`);
      const seed = old.prepare('INSERT INTO supplier_requests VALUES (?, ?, ?, ?, ?)');
      seed.run('customer', 'support', 'old-pending', 'triage', null);
      seed.run('customer', 'support', 'old-completed', 'triage', 'legacy-id');
    } finally { old.close(); }

    const store = new SqliteSupplierStore(filename);
    try {
      const request = { tenantId: 'customer', routeId: 'support', action: 'triage', requestId: 'new-work' };
      const oldPending = { ...request, requestId: 'old-pending' };
      const oldCompleted = { ...request, requestId: 'old-completed' };
      assert.deepEqual(store.status(oldPending), { status: 'pending' });
      assert.deepEqual(store.status(oldCompleted), { status: 'completed', receiptId: 'legacy-id' });
      assert.equal(store.exportReceipt(oldCompleted), undefined);
      store.complete(oldPending, 'old-result');

      const attempt = { challengeId: 'first-attempt', envelopeSha256: 'a'.repeat(64) };
      const replacement = { challengeId: 'replacement-attempt', envelopeSha256: 'b'.repeat(64) };
      assert.deepEqual(store.claimDelivery(request, attempt), { status: 'claimed' });
      assert.deepEqual(store.claimDelivery(request, replacement), { status: 'pending' });
      assert.throws(() => store.complete(request, 'bypass-archive'), /not pending/);
      assert.throws(() => store.completeDelivery(request, replacement, 'wrong-id', 'wrong-receipt'), /not pending/);
      store.completeDelivery(request, attempt, 'first-id', 'first-receipt');
      assert.throws(() => store.completeDelivery(request, attempt, 'new-id', 'new-receipt'), /not pending/);
      assert.deepEqual(store.status(request), { status: 'completed', receiptId: 'first-id' });
      assert.equal(store.exportReceipt(request), 'first-receipt');
    } finally { store.close(); }
  });
});
