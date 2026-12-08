import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { signingPublicKeyHex } from '../dist/protocol.js';
import { deliveryEnvelopeSha256, issueSupplierReceipt, verifySupplierReceipt } from '../dist/receipts.js';
import { SqliteSupplierStore } from '../dist/supplier.js';

const run = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/supplier-receipt.mjs', import.meta.url));
const request = { tenantId: 'tenant-one', routeId: 'triage', action: 'classify-ticket', requestId: 'original-work' };
const challenge = {
  ...request, origin: 'https://original.example', chainId: 'ccd:fixture', tokenId: '42', owner: 'original-operator',
  custodyEpoch: 'initial-custody', bindingRevision: 'initial-binding', challengeId: 'attempt-one', expiresAt: 9_000,
};
const attempt = { challengeId: challenge.challengeId, envelopeSha256: deliveryEnvelopeSha256('exact-encrypted-envelope') };
const key = generateKeyPairSync('ed25519').privateKey;

async function withDirectory(work) {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel receipt cli '));
  try { await work(directory); }
  finally {
    assert.equal(dirname(resolve(directory)), root);
    await rm(directory, { recursive: true, force: true });
  }
}

function invoke(database, out, scope = request) {
  return run(process.execPath, ['--disable-warning=ExperimentalWarning', script,
    '--database', database, '--tenant', scope.tenantId, '--route', scope.routeId,
    '--action', scope.action, '--request', scope.requestId, '--out', out,
  ], { timeout: 10_000, windowsHide: true });
}

function safeFailure(error, message) {
  assert.equal(error.code, 1);
  assert.equal(error.stdout, '');
  assert.match(error.stderr, message);
  assert(!error.stderr.includes(request.requestId));
  return true;
}

async function archive(store) {
  const signed = await issueSupplierReceipt(challenge, attempt.envelopeSha256, 'opaque-receipt-id', key);
  assert.deepEqual(store.claimDelivery(request, attempt), { status: 'claimed' });
  store.completeDelivery(request, attempt, 'opaque-receipt-id', signed);
  return signed;
}

test('receipt export preserves exact bytes, never overwrites, and leaves a closed SQLite database alone', async () => {
  await withDirectory(async (directory) => {
    const database = join(directory, 'supplier archive #1.sqlite');
    const out = join(directory, 'receipt output.jws');
    const store = new SqliteSupplierStore(database);
    let signed;
    try { signed = await archive(store); }
    finally { store.close(); }

    const original = await readFile(database);
    const originalFiles = await readdir(directory);
    const result = await invoke(database, out);
    assert.equal(result.stdout.trim(), 'Archived supplier receipt saved.');
    assert(!result.stdout.includes(signed));
    assert(!result.stdout.includes(request.requestId));
    const saved = await readFile(out);
    assert.deepEqual(saved, Buffer.from(`${signed}\n`, 'ascii'));
    const verified = await verifySupplierReceipt(saved.toString('ascii').trim(), challenge, attempt.envelopeSha256, signingPublicKeyHex(key));
    assert.equal(verified.receiptId, 'opaque-receipt-id');

    await assert.rejects(invoke(database, out), (error) => safeFailure(error, /output file already exists/));
    await assert.rejects(invoke(database, database), (error) => safeFailure(error, /output file already exists/));
    assert.deepEqual(await readFile(out), saved);
    assert.deepEqual(await readFile(database), original);
    assert.deepEqual((await readdir(directory)).sort(), [...originalFiles, 'receipt output.jws'].sort());
  });
});

test('receipt export reads committed rows from a live WAL and leaves missing scope unresolved', async () => {
  await withDirectory(async (directory) => {
    const database = join(directory, 'live.sqlite');
    const out = join(directory, 'live.jws');
    const unavailable = join(directory, 'unavailable.jws');
    const store = new SqliteSupplierStore(database);
    try {
      const signed = await archive(store);
      assert.ok((await readdir(directory)).includes('live.sqlite-wal'));
      const walBefore = await readFile(`${database}-wal`);
      const mainBefore = await readFile(database);
      await invoke(database, out);
      assert.equal(await readFile(out, 'ascii'), `${signed}\n`);
      await assert.rejects(invoke(database, unavailable, { ...request, tenantId: 'tenant-two' }),
        (error) => safeFailure(error, /No signed supplier receipt is archived/));
      await assert.rejects(readFile(unavailable), { code: 'ENOENT' });
      assert.deepEqual(await readFile(`${database}-wal`), walBefore);
      assert.deepEqual(await readFile(database), mainBefore);
    } finally { store.close(); }
  });
});

test('receipt export is safe on legacy databases, missing paths, and malformed archive rows', async () => {
  await withDirectory(async (directory) => {
    const legacyFile = join(directory, 'legacy.sqlite');
    const missingFile = join(directory, 'absent.sqlite');
    const out = join(directory, 'nothing.jws');
    const legacy = new DatabaseSync(legacyFile);
    try {
      legacy.exec(`CREATE TABLE supplier_requests (
        tenant_id TEXT, route_id TEXT, request_id TEXT, action TEXT, receipt_id TEXT,
        PRIMARY KEY(tenant_id, route_id, request_id)
      ) STRICT;`);
      legacy.prepare('INSERT INTO supplier_requests VALUES (?, ?, ?, ?, ?)').run(
        request.tenantId, request.routeId, request.requestId, request.action, 'legacy-unsigned-receipt',
      );
    } finally { legacy.close(); }

    const original = await readFile(legacyFile);
    await assert.rejects(invoke(legacyFile, out), (error) => safeFailure(error, /No signed supplier receipt is archived/));
    assert.deepEqual(await readFile(legacyFile), original);
    await assert.rejects(invoke(missingFile, out), (error) => safeFailure(error, /existing supplier database file/));
    await assert.rejects(readFile(missingFile), { code: 'ENOENT' });

    const corruptFile = join(directory, 'malformed.sqlite');
    const corrupt = new SqliteSupplierStore(corruptFile);
    try {
      corrupt.claimDelivery(request, attempt);
      corrupt.completeDelivery(request, attempt, 'opaque-receipt-id', 'A'.repeat(9000));
    } finally { corrupt.close(); }
    await assert.rejects(invoke(corruptFile, out), (error) => safeFailure(error, /archived supplier receipt is malformed/));
    await assert.rejects(readFile(out), { code: 'ENOENT' });
    assert.deepEqual((await readdir(directory)).sort(), ['legacy.sqlite', 'malformed.sqlite']);
  });
});
