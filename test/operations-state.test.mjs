import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { OperationsStore, SqliteGateStore } from '@malawadd/daleel';
import { startDaleelOperations } from '../scripts/operations.mjs';
import {
  backupOperationsState, lockOperationsState, prepareOperationsState, readOperationsStorageKey, restoreOperationsState,
} from '../scripts/operations-state.mjs';

const temporaryRoot = resolve(tmpdir());
const key = Buffer.alloc(32, 32);
const tenantId = 'recovery-test';
const profile = 'testnet';
const env = {
  DALEEL_OPERATIONS_TENANT_ID: tenantId,
  DALEEL_OPERATIONS_TOKEN: 'dedicated-synthetic-operations-operator-token-test',
  DALEEL_OPERATIONS_STORAGE_KEY: key.toString('hex'),
  DALEEL_OPERATIONS_SUPPLIER_ORIGINS: 'https://supplier.example',
  DALEEL_GRPC_HOST: '127.0.0.1',
  DALEEL_GRPC_PORT: '1',
};
const routeId = 'recovery-route';
const requestId = 'stable-job';
const dispatchKey = JSON.stringify([tenantId, routeId, 'test', requestId]);
const checkpoint = { height: '5', hash: 'a'.repeat(64), timeMs: Date.now() - 1000 };
const successor = {
  owner: 'successor', keyHex: 'c'.repeat(64), custodyEpoch: 'transfer:6', bindingRevision: 'binding:8',
  checkpoint: { ...checkpoint, height: '8', hash: 'b'.repeat(64) }, expiresAt: Date.now() + 90_000,
};

async function inWorkspace(run) {
  const root = await mkdtemp(join(temporaryRoot, 'daleel-operations-state-'));
  try { await run(root); }
  finally {
    assert.equal(dirname(resolve(root)), temporaryRoot);
    await rm(root, { recursive: true, force: true });
  }
}

function start(directory, overrides = {}) {
  return startDaleelOperations({ profile, directory, port: 0, env: { ...env, ...overrides } });
}

async function prepared(directory) {
  const running = await start(directory);
  await running.close();
}

async function miss(path) {
  await assert.rejects(lstat(path), { code: 'ENOENT' });
}

test('live service and backup share exclusive state ownership', () => inWorkspace(async (root) => {
  const directory = join(root, 'live');
  const out = join(root, 'backup');
  const running = await start(directory);
  try {
    await assert.rejects(start(directory), /Operations state is in use/);
    await assert.rejects(backupOperationsState({ directory, out, key }), /Operations state is in use/);
    await miss(out);
  } finally { await running.close(); }
  await backupOperationsState({ directory, out, key });
  assert.deepEqual((await readdir(out)).sort(), ['authorization.sqlite', 'manifest.json', 'operations.sqlite']);
}));

test('known legacy pairs adopt once and initialized state refuses a missing or unrelated ledger', () => inWorkspace(async (root) => {
  const directory = join(root, 'legacy');
  await mkdir(directory);
  await writeFile(join(directory, 'profile.json'), JSON.stringify({ profile, tenantId }));
  new OperationsStore(join(directory, 'operations.sqlite'), key).close();
  new SqliteGateStore(join(directory, 'authorization.sqlite')).close();
  await prepared(directory);
  const upgraded = JSON.parse(await readFile(join(directory, 'profile.json'), 'utf8'));
  assert.equal(upgraded.phase, 'ready');
  assert.match(upgraded.deploymentId, /^[a-f0-9-]{36}$/);
  await prepared(directory);
  assert.deepEqual(JSON.parse(await readFile(join(directory, 'profile.json'), 'utf8')), upgraded);
  await assert.rejects(start(directory, { DALEEL_OPERATIONS_TENANT_ID: 'wrong-tenant' }), /different profile or tenant/);
  await assert.rejects(start(directory, { DALEEL_OPERATIONS_STORAGE_KEY: 'f'.repeat(64) }), /storage key does not match/);

  const authorization = join(directory, 'authorization.sqlite');
  const detached = join(root, 'detached.sqlite');
  await rename(authorization, detached);
  await assert.rejects(start(directory), /missing a database/);
  await miss(authorization);
  const other = join(root, 'unrelated');
  await prepared(other);
  await copyFile(join(other, 'authorization.sqlite'), authorization);
  await assert.rejects(start(directory), /do not match this deployment/);
}));

test('incomplete fresh initialization can resume while a legacy partial pair stays closed', () => inWorkspace(async (root) => {
  const initializing = join(root, 'initializing');
  const lock = await lockOperationsState(initializing, { create: true });
  try {
    await prepareOperationsState(lock.directory, { profile, tenantId }, key);
    new OperationsStore(join(initializing, 'operations.sqlite'), key).close();
  } finally { lock.close(); }
  await prepared(initializing);
  assert.equal(JSON.parse(await readFile(join(initializing, 'profile.json'), 'utf8')).phase, 'ready');

  const partial = join(root, 'partial-legacy');
  await mkdir(partial);
  await writeFile(join(partial, 'profile.json'), JSON.stringify({ profile, tenantId }));
  new OperationsStore(join(partial, 'operations.sqlite'), key).close();
  await assert.rejects(start(partial), /missing a database/);
  await miss(join(partial, 'authorization.sqlite'));
}));

test('an abrupt process exit releases the lease and both WAL histories restore together with routes paused', () => inWorkspace(async (root) => {
  const directory = join(root, 'origin');
  const bundle = join(root, 'bundle');
  const restored = join(root, 'restored');
  await prepared(directory);
  const childCode = `
    import { OperationsStore, SqliteGateStore } from '@malawadd/daleel';
    import { join } from 'node:path';
    import { lockOperationsState } from './scripts/operations-state.mjs';
    const directory = process.argv[1];
    const data = JSON.parse(process.argv[2]);
    const lease = await lockOperationsState(directory);
    const store = new OperationsStore(join(directory, 'operations.sqlite'), Buffer.alloc(32, 32));
    const gate = new SqliteGateStore(join(directory, 'authorization.sqlite'));
    const { routeId, requestId, dispatchKey, checkpoint, successor } = data;
    store.createRoute({ name: 'Recoverable test route', supplierToken: 'synthetic-private-supplier-bearer', policy: {
      routeId, tokenId: '77', chainId: 'test', action: 'test', origin: 'https://supplier.example',
      enrollment: { checkpoint, owner: 'original', keyHex: 'd'.repeat(64) }, expiresAt: successor.expiresAt,
    } }, 'tester');
    store.saveReview(routeId, { ...successor, status: 'held', id: 'test-review', observedAt: Date.now() }, 1);
    store.approve(routeId, 1, successor, 'tester', 'Synthetic review');
    store.enqueue({ routeId, requestId, subject: 'Synthetic private queue title', payload: { privateBody: 'synthetic queued content' } }, 'tester');
    gate.beginDelivery(dispatchKey, 'gate-verified-evidence', checkpoint);
    gate.recordDelivery(dispatchKey, 'gate-verified-evidence', 'gate-receipt');
    console.log(store.handoverEvidence(routeId, 'testnet').fingerprint);
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', childCode, directory,
    JSON.stringify({ routeId, requestId, dispatchKey, checkpoint, successor })], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exit = once(child, 'exit');
  let fingerprint;
  try {
    const [record] = await Promise.race([
      once(child.stdout, 'data', { signal: AbortSignal.timeout(7000) }),
      exit.then(() => { throw new Error('The WAL writer stopped before writing both databases.'); }),
    ]);
    fingerprint = record.toString().trim();
    assert.match(fingerprint, /^sha256:[a-f0-9]{64}$/);
    await lstat(join(directory, 'operations.sqlite-wal'));
    await lstat(join(directory, 'authorization.sqlite-wal'));
    await assert.rejects(backupOperationsState({ directory, out: bundle, key }), /Operations state is in use/);
  } finally {
    child.kill();
    await exit;
  }
  await backupOperationsState({ directory, out: bundle, key });
  assert.deepEqual((await readdir(bundle)).sort(), ['authorization.sqlite', 'manifest.json', 'operations.sqlite']);
  const manifest = await readFile(join(bundle, 'manifest.json'), 'utf8');
  assert.doesNotMatch(manifest, /synthetic|private|dedicated/);

  await assert.rejects(restoreOperationsState({ bundle, directory: restored, key: Buffer.alloc(32, 33) }), /Backup authentication failed/);
  await miss(restored);
  const result = await restoreOperationsState({ bundle, directory: restored, key });
  assert.equal(result.paused, 1);
  const store = new OperationsStore(join(restored, 'operations.sqlite'), key);
  const gate = new SqliteGateStore(join(restored, 'authorization.sqlite'));
  try {
    const [job] = store.listJobs();
    assert.equal(job.requestId, requestId);
    assert.equal(store.getRoute(routeId).paused, true);
    assert.equal(store.claim(job.id, 'tester'), undefined);
    assert.equal(store.handoverEvidence(routeId, 'testnet').fingerprint, fingerprint);
    assert.equal(store.listAudit().some(({ type, actor }) => type === 'route_paused' && actor === 'operations-recovery'), true);
    assert.equal(gate.getDelivery(dispatchKey).receiptId, 'gate-receipt');
    assert.equal(store.enqueue({ routeId, requestId, subject: 'Synthetic private queue title', payload: { privateBody: 'synthetic queued content' } }, 'retry').duplicate, true);
  } finally {
    gate.close();
    store.close();
  }
  await assert.rejects(restoreOperationsState({ bundle, directory: restored, key }), /Choose a new/);
  const damaged = join(root, 'damaged');
  await mkdir(damaged);
  for (const file of await readdir(bundle)) await copyFile(join(bundle, file), join(damaged, file));
  const unrelated = join(root, 'unrelated');
  await prepared(unrelated);
  await copyFile(join(unrelated, 'authorization.sqlite'), join(damaged, 'authorization.sqlite'));
  const rejected = join(root, 'rejected');
  await assert.rejects(restoreOperationsState({ bundle: damaged, directory: rejected, key }), /Backup file (size|digest)/);
  await miss(rejected);
  const changedManifest = { ...JSON.parse(manifest), tenantId: 'modified-tenant' };
  await writeFile(join(damaged, 'manifest.json'), JSON.stringify(changedManifest));
  await assert.rejects(restoreOperationsState({ bundle: damaged, directory: rejected, key }), /Backup authentication failed/);
  await miss(rejected);
}));

test('a key file is an alternative to inline configuration', () => inWorkspace(async (root) => {
  const secretFile = join(root, 'storage-secret');
  await writeFile(secretFile, `${key.toString('hex')}\n`, { mode: 0o600 });
  assert.deepEqual(await readOperationsStorageKey({ DALEEL_OPERATIONS_STORAGE_KEY_FILE: secretFile }), key);
  await assert.rejects(readOperationsStorageKey({ ...env, DALEEL_OPERATIONS_STORAGE_KEY_FILE: secretFile }), /only one/);
  const running = await start(join(root, 'file-key'), {
    DALEEL_OPERATIONS_STORAGE_KEY: undefined,
    DALEEL_OPERATIONS_STORAGE_KEY_FILE: secretFile,
  });
  await running.close();
}));
