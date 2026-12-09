import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  ConcordiumTestnetReader, DaleelOperations, listenOperationsHttp, OperationsStore, SqliteGateStore,
} from '@malawadd/daleel';
import { parseOperationsOperators, requireDistinctSuccessorOperators } from '../dist/operations/operators.js';
import { hasExactKeys, isAccessToken, isRecord, normalizeSupplierOrigin } from '../dist/protocol.js';
import { startOperationsFixture } from '../examples/operations/fixture.mjs';
import { finishOperationsState, lockOperationsState, prepareOperationsState, readOperationsStorageKey } from './operations-state.mjs';

export const fixtureOperatorToken = 'daleel-operations-local-fixture';
export const fixtureIntakeToken = 'daleel-operations-fixture-intake';
const intakeReloadIntervalMs = 1000;
const maxReloadableIntakeBytes = 64 * 1024;

function portNumber(value, name) {
  if (!/^\d{1,5}$/.test(String(value)) || Number(value) > 65_535) throw new Error(`${name} must be an integer from 0 through 65535.`);
  return Number(value);
}

function validToken(value, name, minimum = 32) {
  if (!isAccessToken(value) || value.length < minimum) throw new Error(`Set ${name} to a URL-safe random secret of at least ${minimum} characters.`);
  return value;
}

async function operatorCredentials(env, local, requireDistinctSuccessorReleaser) {
  const path = env.DALEEL_OPERATIONS_OPERATORS_FILE;
  if (path !== undefined) {
    if (env.DALEEL_OPERATIONS_TOKEN !== undefined) {
      throw new Error('Set DALEEL_OPERATIONS_OPERATORS_FILE or DALEEL_OPERATIONS_TOKEN, not both.');
    }
    let content;
    try {
      const file = await open(path, 'r');
      try {
        const metadata = await file.stat();
        if (!metadata.isFile() || metadata.size > 64 * 1024) throw new Error();
        content = await file.readFile('utf8');
        if (Buffer.byteLength(content, 'utf8') > 64 * 1024) throw new Error();
      } finally {
        await file.close();
      }
    } catch {
      throw new Error('DALEEL_OPERATIONS_OPERATORS_FILE must point to a readable private JSON file up to 64 KiB.');
    }
    let config;
    try { config = JSON.parse(content); }
    catch { throw new Error('The named Operations operator file must contain valid JSON.'); }
    const operators = parseOperationsOperators(config);
    if (requireDistinctSuccessorReleaser) requireDistinctSuccessorOperators(operators);
    return { operators };
  }
  if (requireDistinctSuccessorReleaser) requireDistinctSuccessorOperators();
  const operatorToken = local && env.DALEEL_OPERATIONS_TOKEN === undefined
    ? fixtureOperatorToken : validToken(env.DALEEL_OPERATIONS_TOKEN, 'DALEEL_OPERATIONS_TOKEN', local ? 16 : 32);
  if (!local && operatorToken === fixtureOperatorToken) throw new Error('Use a dedicated operator secret for Testnet.');
  return { operatorToken };
}

async function getFixtureStorageKey(directory) {
  const file = join(directory, 'fixture-storage.key');
  let value;
  try {
    value = (await readFile(file, 'utf8')).trim();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const hasQueue = await lstat(join(directory, 'operations.sqlite')).then(() => true, (error) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
    if (hasQueue) throw new Error('The saved fixture storage key is missing. Supply its existing key or use a separate directory.');
    value = randomBytes(32).toString('hex');
    await writeFile(file, `${value}\n`, { flag: 'wx', mode: 0o600, flush: true });
  }
  return readOperationsStorageKey({ DALEEL_OPERATIONS_STORAGE_KEY: value });
}

function testnetOrigins(value) {
  if (!value) throw new Error('Set DALEEL_OPERATIONS_SUPPLIER_ORIGINS to the approved HTTPS supplier origins.');
  const listed = value.split(',').map((entry) => entry.trim());
  if (listed.length > 50 || listed.some((origin) => !origin)) throw new Error('Provide 1–50 comma-separated HTTPS supplier origins.');
  return [...new Set(listed.map((origin) => normalizeSupplierOrigin(origin)))];
}

function parseIntakeCredentials(entries, operatorTokens, exactFields = false) {
  if (!Array.isArray(entries) || entries.length > 100) throw new Error('The intake credential file must contain an array of up to 100 route credentials.');
  const tokens = new Set(operatorTokens);
  return entries.map((entry) => {
    if (exactFields && (!isRecord(entry) || !hasExactKeys(entry, ['routeId', 'token']) || typeof entry.routeId !== 'string')) {
      throw new Error('Each reloadable intake credential must contain only routeId and token.');
    }
    if (!entry || !/^[A-Za-z0-9._:-]{1,128}$/.test(entry.routeId ?? '')) throw new Error('Each intake credential requires a route ID.');
    const token = validToken(entry.token, 'each intake token');
    if (tokens.has(token)) throw new Error('Each intake credential must use a unique secret.');
    tokens.add(token);
    return { token, routeId: entry.routeId };
  });
}

function intakeFileIdentity(metadata) {
  return `${metadata.dev}:${metadata.ino}`;
}

function matchesIntakeFile(first, next) {
  return intakeFileIdentity(first) === intakeFileIdentity(next) && first.size === next.size &&
    first.mtimeNs === next.mtimeNs && first.ctimeNs === next.ctimeNs;
}

async function readReloadableIntake(path, operatorTokens) {
  let content;
  let identity;
  try {
    const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || before.ino === 0n || before.size > maxReloadableIntakeBytes) throw new Error();
      identity = intakeFileIdentity(before);
      content = Buffer.alloc(Number(before.size) + 1);
      let length = 0;
      while (length < content.length) {
        const { bytesRead } = await file.read(content, length, content.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length !== Number(before.size) || !matchesIntakeFile(before, await file.stat({ bigint: true })) ||
          !matchesIntakeFile(before, await stat(path, { bigint: true }))) throw new Error();
      content = content.subarray(0, length);
    } finally {
      await file.close();
    }
  } catch {
    content?.fill(0);
    throw new Error('DALEEL_OPERATIONS_INTAKE_FILE must point to a stable regular file up to 64 KiB on a filesystem with file identities.');
  }

  try {
    const entries = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(content));
    const bindings = parseIntakeCredentials(entries, operatorTokens, true);
    const revision = createHash('sha256').update(content).digest('hex');
    return { identity, revision, bindings };
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) throw new Error('The intake credential file must contain valid UTF-8 JSON.');
    throw error;
  } finally {
    content.fill(0);
  }
}

function startIntakeReload(path, operatorTokens, initial, replaceBindings) {
  let { identity, revision } = initial;
  let candidate;
  let pending;
  let stopped = false;
  let failed = false;
  const refresh = () => {
    if (pending || stopped) return;
    pending = readReloadableIntake(path, operatorTokens).then((snapshot) => {
      if (stopped) return;
      if (snapshot.identity === identity) {
        candidate = undefined;
        if (snapshot.revision !== revision) throw new Error('Replace the intake credential file with a staged file.');
        if (failed) console.log('Operations intake credential file is valid again.');
        failed = false;
        return;
      }
      if (!candidate || snapshot.identity !== candidate.identity || snapshot.revision !== candidate.revision) {
        candidate = { identity: snapshot.identity, revision: snapshot.revision };
        return;
      }
      replaceBindings(snapshot.bindings);
      ({ identity, revision } = snapshot);
      candidate = undefined;
      failed = false;
      console.log('Operations applied an intake credential file replacement.');
    }).catch(() => {
      candidate = undefined;
      if (!stopped && !failed) console.error('Operations intake credential reload failed. The last valid bindings remain active. Publish a valid replacement file.');
      failed = true;
    }).finally(() => { pending = undefined; });
  };
  const timer = setInterval(refresh, intakeReloadIntervalMs).unref();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await pending;
  };
}

function startMonitor(service, intervalMs) {
  let pending;
  let failed = false;
  const refresh = () => {
    if (pending) return;
    pending = Promise.resolve().then(() => service.synchronize('authority-monitor')).then(() => { failed = false; }).catch(() => {
      if (!failed) console.error('Operations authority monitor could not finish its refresh.');
      failed = true;
    }).finally(() => { pending = undefined; });
  };
  const timer = setInterval(refresh, intervalMs).unref();
  refresh();
  return async () => {
    clearInterval(timer);
    await pending;
  };
}

/** Start the customer-owned, loopback Operations service. This module is also used by the end-to-end tests. */
export async function startDaleelOperations({ profile, directory, port, supplierPort, env = process.env } = {}) {
  profile ??= env.DALEEL_OPERATIONS_PROFILE ?? 'fixture';
  if (profile !== 'fixture' && profile !== 'testnet') throw new Error('Operations profile must be fixture or testnet.');
  const local = profile === 'fixture';
  directory = resolve(directory ?? env.DALEEL_OPERATIONS_DIR ?? (local ? '.daleel-private/operations' : '.daleel-private/operations-testnet'));
  port = portNumber(port ?? env.DALEEL_OPERATIONS_PORT ?? 4410, 'Operations port');
  supplierPort = portNumber(supplierPort ?? env.DALEEL_OPERATIONS_FIXTURE_SUPPLIER_PORT ?? 0, 'Fixture supplier port');
  const tenantId = env.DALEEL_OPERATIONS_TENANT_ID ?? (local ? 'ops-fixture-customer' : undefined);
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(tenantId ?? '')) throw new Error('Set DALEEL_OPERATIONS_TENANT_ID to the agreed supplier tenant identifier.');
  const twoPerson = env.DALEEL_OPERATIONS_REQUIRE_DISTINCT_RELEASER ?? '0';
  if (twoPerson !== '0' && twoPerson !== '1') throw new Error('DALEEL_OPERATIONS_REQUIRE_DISTINCT_RELEASER must be 0 or 1.');
  const verifiedCanary = env.DALEEL_OPERATIONS_REQUIRE_VERIFIED_CANARY ?? '0';
  if (verifiedCanary !== '0' && verifiedCanary !== '1') throw new Error('DALEEL_OPERATIONS_REQUIRE_VERIFIED_CANARY must be 0 or 1.');
  const requireDistinctSuccessorReleaser = twoPerson === '1';
  const operatorAuth = await operatorCredentials(env, local, requireDistinctSuccessorReleaser);
  const operatorTokens = operatorAuth.operators?.map(({ token }) => token) ?? [operatorAuth.operatorToken];
  const reloadIntake = env.DALEEL_OPERATIONS_RELOAD_INTAKE ?? '0';
  if (reloadIntake !== '0' && reloadIntake !== '1') throw new Error('DALEEL_OPERATIONS_RELOAD_INTAKE must be 0 or 1.');
  const intakeFile = env.DALEEL_OPERATIONS_INTAKE_FILE;
  if (reloadIntake === '1' && !intakeFile) throw new Error('DALEEL_OPERATIONS_RELOAD_INTAKE requires DALEEL_OPERATIONS_INTAKE_FILE.');
  const reloadPath = reloadIntake === '1' ? resolve(intakeFile) : undefined;
  const initialIntake = reloadPath ? await readReloadableIntake(reloadPath, operatorTokens) : undefined;
  const intake = initialIntake?.bindings ?? (intakeFile ? parseIntakeCredentials(JSON.parse(await readFile(intakeFile, 'utf8')), operatorTokens) : []);
  const permittedOrigins = local ? undefined : testnetOrigins(env.DALEEL_OPERATIONS_SUPPLIER_ORIGINS);
  const monitorMs = Number(env.DALEEL_OPERATIONS_MONITOR_MS ?? 20_000);
  if (!local && (!Number.isInteger(monitorMs) || monitorMs < 15_000 || monitorMs > 120_000)) {
    throw new Error('DALEEL_OPERATIONS_MONITOR_MS must be from 15000 through 120000.');
  }
  const replayBatchBlocks = Number(env.DALEEL_GRPC_REPLAY_BLOCKS ?? 64);
  if (!local && (!Number.isInteger(replayBatchBlocks) || replayBatchBlocks < 1 || replayBatchBlocks > 512)) {
    throw new Error('DALEEL_GRPC_REPLAY_BLOCKS must be from 1 through 512.');
  }

  let stateLock;
  let storageKey;
  let fixture;
  let server;
  let gateStore;
  let store;
  let service;
  let stopMonitor;
  let stopIntakeReload;
  let shutdown;
  const close = () => shutdown ??= (async () => {
    const drained = await Promise.allSettled([stopIntakeReload?.(), server?.closeAfterHandlers(), service?.stopHeldQueues(), stopMonitor?.()]);
    const errors = drained.filter(({ status }) => status === 'rejected').map(({ reason }) => reason);
    for (const resource of [fixture, gateStore, store, stateLock]) {
      try { await resource?.close(); }
      catch (error) { errors.push(error); }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'Multiple Operations resources could not be closed.');
  })();

  try {
    storageKey = await readOperationsStorageKey(env, { optional: local });
    stateLock = await lockOperationsState(directory, { create: true });
    directory = stateLock.directory;
    storageKey ??= await getFixtureStorageKey(directory);
    const state = await prepareOperationsState(directory, { profile, tenantId }, storageKey);
    store = new OperationsStore(join(directory, 'operations.sqlite'), storageKey);
    gateStore = new SqliteGateStore(join(directory, 'authorization.sqlite'));
    await finishOperationsState(directory, state);
    fixture = local ? await startOperationsFixture({ directory, supplierPort, tenantId }) : undefined;
    const chain = fixture?.chain ?? new ConcordiumTestnetReader({
      replayBatchBlocks,
      ...(env.DALEEL_GRPC_HOST || env.DALEEL_GRPC_PORT ? {
        endpoint: { host: env.DALEEL_GRPC_HOST || 'grpc.testnet.concordium.com', port: portNumber(env.DALEEL_GRPC_PORT ?? 20000, 'Concordium gRPC port') },
      } : {}),
    });
    service = new DaleelOperations({
      mode: profile, tenantId, chain, store, gateStore, requireDistinctSuccessorReleaser,
      requireVerifiedSuccessorCanary: verifiedCanary === '1',
      allowedSupplierOrigins: fixture ? [fixture.origin] : permittedOrigins,
      ...(fixture && { fixture: { stage: fixture.stage, advance: fixture.advance }, maxCheckpointAgeMs: Number.MAX_SAFE_INTEGER }),
    });
    service.recoverInterruptedDeliveries('operations-startup');
    if (fixture && !(await service.snapshot()).routes.some(({ id }) => id === fixture.offer.policy.routeId)) {
      await service.act({ type: 'connect', ...fixture.offer }, 'fixture-operator');
    }
    if (fixture && !intakeFile) {
      intake.push({ token: fixtureIntakeToken, routeId: fixture.offer.policy.routeId });
    }
    server = await listenOperationsHttp({ service, ...operatorAuth, port, intake });
    if (reloadPath) stopIntakeReload = startIntakeReload(reloadPath, operatorTokens, initialIntake, server.replaceIntakeBindings);
    if (fixture) {
      void service.resumeHeldQueues().catch(() => {
        console.error('Operations could not resume marking held fixture work.');
      });
    } else stopMonitor = startMonitor(service, monitorMs);
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('The Operations listener did not bind to a TCP port');
    return { origin: `http://127.0.0.1:${address.port}`, operatorToken: operatorAuth.operatorToken, service, fixture, close };
  } catch (error) {
    try { await close(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Operations startup and cleanup failed.'); }
    throw error;
  } finally {
    storageKey?.fill(0);
  }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: {
      profile: { type: 'string' }, directory: { type: 'string' }, port: { type: 'string' },
      'supplier-port': { type: 'string' }, help: { type: 'boolean' },
    } });
    if (values.help) {
      console.log('Usage: node scripts/operations.mjs [--profile fixture|testnet] [--directory PATH] [--port PORT] [--supplier-port PORT]');
    } else {
      const running = await startDaleelOperations({ ...values, supplierPort: values['supplier-port'] });
      console.log(`Daleel Operations ${running.fixture ? 'fixture' : 'Testnet'} listening at ${running.origin}`);
      const shutdown = () => { running.close().catch(() => { process.exitCode = 1; }); };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    }
  } catch (error) {
    console.error(error instanceof SyntaxError ? 'Operations configuration is not valid JSON.' : (error.code ?? error.message));
    process.exitCode = 1;
  }
}
