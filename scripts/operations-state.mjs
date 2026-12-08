import { createHash, createHmac, hkdfSync, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

const schema = 1;
const manifestSchema = 'daleel.operations-backup.v1';
const profileName = 'profile.json';
const lockName = 'operations-state.lock.sqlite';
const manifestName = 'manifest.json';
const metadataTable = 'daleel_operations_pair';
const identifier = /^[A-Za-z0-9._:-]{1,128}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const hash = /^[a-f0-9]{64}$/;
const files = [
  {
    name: 'operations.sqlite', role: 'operations',
    tables: {
      ops_meta: ['singleton', 'salt', 'key_check'],
      ops_routes: ['id', 'policy', 'supplier_token', 'paused', 'version'],
      ops_jobs: ['id', 'route_id', 'request_id', 'payload', 'fingerprint', 'status', 'evidence'],
      ops_audit: ['id', 'kind', 'route_id', 'details'],
    },
    workingTables: ['ops_routes', 'ops_jobs', 'ops_audit'],
  },
  {
    name: 'authorization.sqlite', role: 'authorization',
    tables: {
      daleel_authority: ['policy', 'revision', 'state'],
      daleel_delivery: ['request', 'evidence_id', 'checkpoint', 'status', 'receipt_id'],
    },
    workingTables: ['daleel_authority', 'daleel_delivery'],
  },
];

function record(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function validProfile(profile, tenantId) {
  return (profile === 'fixture' || profile === 'testnet') && typeof tenantId === 'string' && identifier.test(tenantId);
}

function equalHex(a, b) {
  return typeof a === 'string' && hash.test(a) && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

function assertKey(key) {
  if (!(key instanceof Uint8Array) || key.length !== 32) throw new Error('A 32-byte Operations storage key is required.');
}

export async function readOperationsStorageKey(env, { optional = false } = {}) {
  const { DALEEL_OPERATIONS_STORAGE_KEY: inline, DALEEL_OPERATIONS_STORAGE_KEY_FILE: path } = env;
  if (inline !== undefined && path !== undefined) throw new Error('Set only one Operations storage key source.');
  if (inline === undefined && path === undefined && optional) return undefined;
  let value = inline;
  if (path !== undefined) {
    try { value = (await readFile(path, 'utf8')).trim(); }
    catch { throw new Error('The Operations storage key file could not be read.'); }
  }
  if (typeof value !== 'string' || !/^[a-fA-F0-9]{64}$/.test(value)) {
    throw new Error('Set DALEEL_OPERATIONS_STORAGE_KEY or DALEEL_OPERATIONS_STORAGE_KEY_FILE to a 32-byte hexadecimal key.');
  }
  return Buffer.from(value, 'hex');
}

async function regularFile(path) {
  try {
    const status = await lstat(path);
    if (!status.isFile()) throw new Error('An Operations state entry is not a regular file.');
    return status;
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

/** The OS drops SQLite's write lock when the owning process dies. */
export async function lockOperationsState(directory, { create = false } = {}) {
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = await realpath(directory);
  const lock = join(path, lockName);
  if (!await regularFile(lock)) {
    try { await writeFile(lock, '', { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    await regularFile(lock);
  }
  const database = new DatabaseSync(lock);
  try {
    // A dedicated lock database has no application writes and does not enter WAL mode.
    database.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;');
  } catch (error) {
    database.close();
    if ((error.errcode & 255) === 5 || (error.errcode & 255) === 6) {
      throw new Error('Operations state is in use. Stop the service or maintenance command first.');
    }
    throw error;
  }
  return { directory: path, close: () => database.close() };
}

async function readJson(path) {
  const info = await regularFile(path);
  if (!info) return undefined;
  if (info.size > 16 * 1024) throw new Error('Operations state metadata exceeds its size limit.');
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new Error('Operations state metadata is unreadable.');
  }
}

async function readProfile(directory) {
  const value = await readJson(join(directory, profileName));
  if (value === undefined) return undefined;
  if (record(value, ['profile', 'tenantId']) && validProfile(value.profile, value.tenantId)) {
    return { ...value, phase: 'legacy' };
  }
  if (!record(value, ['schema', 'profile', 'tenantId', 'deploymentId', 'phase']) || value.schema !== schema ||
    !validProfile(value.profile, value.tenantId) || typeof value.deploymentId !== 'string' || !uuid.test(value.deploymentId) ||
    !['initializing', 'adopting', 'ready'].includes(value.phase)) throw new Error('Unsupported Operations state profile.');
  return value;
}

async function writeProfile(directory, state) {
  const temp = join(directory, `.profile-${randomUUID()}.tmp`);
  try {
    await writeFile(temp, `${JSON.stringify(state)}\n`, { flag: 'wx', mode: 0o600, flush: true });
    await rename(temp, join(directory, profileName));
  } finally {
    await rm(temp, { force: true });
  }
}

function columns(database, table) {
  return database.prepare(`PRAGMA table_info(${table})`).all().map(({ name }) => name);
}

function validateSchema(database, spec) {
  for (const [table, expected] of Object.entries(spec.tables)) {
    const actual = columns(database, table);
    if (expected.some((name) => !actual.includes(name))) throw new Error(`Unsupported ${spec.role} database schema.`);
  }
}

function validateIdentity(database, spec, state, optional = false) {
  if (!columns(database, metadataTable).length && optional) return;
  const identity = database.prepare(`SELECT schema, deployment_id, profile, tenant_id, role FROM ${metadataTable} WHERE singleton = 1`).get();
  if (!identity || identity.schema !== schema || identity.deployment_id !== state.deploymentId ||
      identity.profile !== state.profile || identity.tenant_id !== state.tenantId || identity.role !== spec.role) {
    throw new Error('The Operations databases do not match this deployment profile.');
  }
}

function validateStorageKey(database, key, optional = false) {
  if (!columns(database, 'ops_meta').length && optional) return;
  const check = database.prepare('SELECT salt, key_check FROM ops_meta WHERE singleton = 1').get();
  if (!check && optional) return;
  if (!(check?.salt instanceof Uint8Array) || check.salt.length !== 32 || !(check.key_check instanceof Uint8Array) || check.key_check.length !== 32) {
    throw new Error('The Operations storage key metadata is invalid.');
  }
  // The v0.2 OperationsStore's persisted verifier. Using it here keeps backup checks read-only.
  const identityKey = Buffer.from(hkdfSync('sha256', key, check.salt, 'daleel operations index v1', 32));
  try {
    const expected = createHmac('sha256', identityKey).update('daleel operations key verification v1').digest();
    if (!timingSafeEqual(expected, check.key_check)) throw new Error('The Operations storage key does not match.');
  } finally {
    identityKey.fill(0);
  }
}

function verifyIntegrity(database) {
  const integrity = database.prepare('PRAGMA integrity_check').all();
  if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok' || database.prepare('PRAGMA foreign_key_check').get()) {
    throw new Error('An Operations database failed its integrity checks.');
  }
}

function inspectDatabase(path, spec, state, key, { integrity = false } = {}) {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    if (state.phase === 'initializing') {
      for (const table of spec.workingTables) {
        if (columns(database, table).length && database.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) {
          throw new Error('Interrupted initialization contains Operations records. Restore a verified backup.');
        }
      }
    } else {
      validateSchema(database, spec);
    }
    if (integrity) verifyIntegrity(database);
    if (state.phase === 'legacy') {
      if (columns(database, metadataTable).length) throw new Error('The legacy profile does not match the paired databases.');
    } else {
      validateIdentity(database, spec, state, state.phase !== 'ready');
    }
    if (spec.role === 'operations') validateStorageKey(database, key, state.phase === 'initializing');
  } finally {
    database.close();
  }
}

async function inspectPair(directory, state, key, { integrity = false } = {}) {
  for (const spec of files) {
    const path = join(directory, spec.name);
    if (!await regularFile(path)) {
      if (state.phase === 'initializing' && !await regularFile(`${path}-wal`)) continue;
      throw new Error('The initialized Operations directory is missing a database. Restore the complete pair.');
    }
    inspectDatabase(path, spec, state, key, { integrity });
  }
}

/** Caller holds the directory lock until all database handles and listeners are closed. */
export async function prepareOperationsState(directory, { profile, tenantId }, key) {
  assertKey(key);
  if (!validProfile(profile, tenantId)) throw new Error('Invalid Operations profile and tenant.');
  const state = await readProfile(directory);
  if (state && (state.profile !== profile || state.tenantId !== tenantId)) {
    throw new Error('This Operations directory belongs to a different profile or tenant. Choose a separate directory.');
  }
  if (state) {
    await inspectPair(directory, state, key, { integrity: state.phase === 'legacy' });
    if (state.phase !== 'legacy') return state;
  } else {
    for (const { name } of files) {
      for (const suffix of ['', '-wal', '-shm']) {
        if (await regularFile(join(directory, `${name}${suffix}`))) {
          throw new Error('Operations databases exist without a profile. Restore a verified backup.');
        }
      }
    }
  }
  const planned = { schema, profile, tenantId, deploymentId: randomUUID(), phase: state ? 'adopting' : 'initializing' };
  await writeProfile(directory, planned);
  return planned;
}

export async function finishOperationsState(directory, state) {
  if (state.phase === 'ready') return;
  for (const spec of files) {
    const database = new DatabaseSync(join(directory, spec.name));
    try {
      database.exec(`
        PRAGMA synchronous = FULL;
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS ${metadataTable} (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1), schema INTEGER NOT NULL,
          deployment_id TEXT NOT NULL, profile TEXT NOT NULL, tenant_id TEXT NOT NULL, role TEXT NOT NULL
        ) STRICT;
      `);
      database.prepare(`INSERT INTO ${metadataTable} VALUES (1, ?, ?, ?, ?, ?) ON CONFLICT (singleton) DO NOTHING`)
        .run(schema, state.deploymentId, state.profile, state.tenantId, spec.role);
      validateIdentity(database, spec, state);
      database.exec('COMMIT');
    } finally {
      database.close();
    }
  }
  await writeProfile(directory, { ...state, phase: 'ready' });
}

async function fileDigest(path) {
  const digest = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    bytes += chunk.length;
    digest.update(chunk);
  }
  return { bytes, sha256: digest.digest('hex') };
}

function authenticate(manifest, key) {
  const derived = Buffer.from(hkdfSync('sha256', key, manifest.deploymentId, 'daleel operations backup manifest v1', 32));
  try {
    return createHmac('sha256', derived).update(JSON.stringify(manifest)).digest('hex');
  } finally {
    derived.fill(0);
  }
}

function validateManifest(value, key) {
  if (!record(value, ['schema', 'profile', 'tenantId', 'deploymentId', 'createdAt', 'databases', 'authentication']) ||
    value.schema !== manifestSchema || value.profile !== 'testnet' || !validProfile(value.profile, value.tenantId) ||
    typeof value.deploymentId !== 'string' || !uuid.test(value.deploymentId) ||
    !Number.isSafeInteger(value.createdAt) || value.createdAt < 0 || !Array.isArray(value.databases) ||
    value.databases.length !== files.length) throw new Error('Unsupported Operations backup manifest.');
  const databases = value.databases.map((item, index) => {
    const spec = files[index];
    if (!record(item, ['name', 'role', 'schema', 'bytes', 'sha256']) || item.name !== spec.name || item.role !== spec.role ||
      item.schema !== schema || !Number.isSafeInteger(item.bytes) || item.bytes < 1 ||
      typeof item.sha256 !== 'string' || !hash.test(item.sha256)) throw new Error('Invalid Operations backup database manifest.');
    return { name: item.name, role: item.role, schema: item.schema, bytes: item.bytes, sha256: item.sha256 };
  });
  const manifest = {
    schema: manifestSchema, profile: value.profile, tenantId: value.tenantId,
    deploymentId: value.deploymentId, createdAt: value.createdAt, databases,
  };
  if (!equalHex(value.authentication, authenticate(manifest, key))) {
    throw new Error('Backup authentication failed. Check the storage key and bundle.');
  }
  return manifest;
}

async function assertAbsent(path) {
  try { await lstat(path); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  throw new Error('Choose a new Operations backup or restore directory.');
}

async function stagedDirectory(destination, write) {
  await assertAbsent(destination);
  const staging = await mkdtemp(join(dirname(destination), '.daleel-state-'));
  let published = false;
  try {
    const result = await write(staging);
    await assertAbsent(destination);
    await rename(staging, destination);
    published = true;
    return result;
  } finally {
    if (!published) await rm(staging, { recursive: true, force: true });
  }
}

export async function backupOperationsState({ directory, out, key }) {
  assertKey(key);
  const lock = await lockOperationsState(directory);
  try {
    const profile = await readProfile(lock.directory);
    if (profile?.profile !== 'testnet' || profile.phase !== 'ready') {
      throw new Error('Backup requires an initialized Testnet Operations directory. Start and stop the current service once first.');
    }
    await inspectPair(lock.directory, profile, key, { integrity: true });
    return await stagedDirectory(resolve(out), async (staging) => {
      const databases = [];
      for (const { name, role } of files) {
        const output = join(staging, name);
        await writeFile(output, '', { flag: 'wx', mode: 0o600 });
        const database = new DatabaseSync(join(lock.directory, name), { readOnly: true });
        try { await backup(database, output); }
        finally { database.close(); }
        databases.push({ name, role, schema, ...await fileDigest(output) });
      }
      const { tenantId, deploymentId } = profile;
      const manifest = { schema: manifestSchema, profile: profile.profile, tenantId, deploymentId, createdAt: Date.now(), databases };
      await writeFile(join(staging, manifestName), `${JSON.stringify({ ...manifest, authentication: authenticate(manifest, key) }, null, 2)}\n`, {
        flag: 'wx', mode: 0o600, flush: true,
      });
      return manifest;
    });
  } finally {
    lock.close();
  }
}

export async function restoreOperationsState({ bundle, directory, key }) {
  assertKey(key);
  bundle = await realpath(bundle);
  const manifest = validateManifest(await readJson(join(bundle, manifestName)), key);
  const expected = [manifestName, ...files.map(({ name }) => name)].sort();
  const actual = (await readdir(bundle)).sort();
  if (actual.length !== expected.length || actual.some((entry, index) => entry !== expected[index])) {
    throw new Error('The backup bundle contains unexpected or missing files.');
  }
  return stagedDirectory(resolve(directory), async (staging) => {
    for (const { name, bytes, sha256 } of manifest.databases) {
      const path = join(bundle, name);
      if ((await regularFile(path))?.size !== bytes) throw new Error('Backup file size does not match the manifest.');
      const destination = join(staging, name);
      await copyFile(path, destination, constants.COPYFILE_EXCL);
      const digest = await fileDigest(destination);
      if (digest.bytes !== bytes || digest.sha256 !== sha256) throw new Error('Backup file digest does not match the manifest.');
    }
    const { profile, tenantId, deploymentId } = manifest;
    const state = { schema, profile, tenantId, deploymentId, phase: 'ready' };
    await inspectPair(staging, state, key, { integrity: true });
    const { OperationsStore } = await import('@malawadd/daleel');
    const store = new OperationsStore(join(staging, 'operations.sqlite'), key);
    let paused = 0;
    try {
      for (const route of store.listRoutes()) {
        if (!route.paused) {
          if (!store.setPaused(route.id, route.version, true, 'operations-recovery', 'Restored from a verified backup')) {
            throw new Error('A restored route could not be paused.');
          }
          paused++;
        }
      }
    } finally {
      store.close();
    }
    await writeProfile(staging, state);
    return { manifest, paused };
  });
}

async function cli() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    directory: { type: 'string' }, out: { type: 'string' }, bundle: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  const usage = [
    'node scripts/operations-state.mjs backup --directory SOURCE --out BUNDLE',
    'node scripts/operations-state.mjs restore --bundle BUNDLE --directory NEW',
    'Set DALEEL_OPERATIONS_STORAGE_KEY or DALEEL_OPERATIONS_STORAGE_KEY_FILE.',
  ].join('\n');
  if (values.help) { console.log(usage); return; }
  const [command] = positionals;
  if (positionals.length !== 1 || !values.directory ||
    (command === 'backup' ? !values.out || values.bundle : command !== 'restore' || !values.bundle || values.out)) {
    throw new Error(usage);
  }
  const key = await readOperationsStorageKey(process.env);
  try {
    if (command === 'backup') {
      await backupOperationsState({ directory: values.directory, out: values.out, key });
      console.log('Verified Operations backup created.');
    } else {
      const { paused } = await restoreOperationsState({ bundle: values.bundle, directory: values.directory, key });
      console.log(`Operations state restored. Paused ${paused} previously active route(s).`);
    }
  } finally {
    key.fill(0);
  }
}

if (import.meta.main) {
  try { await cli(); }
  catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
