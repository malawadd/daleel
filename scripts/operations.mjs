import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  ConcordiumTestnetReader, DaleelOperations, listenOperationsHttp, OperationsStore, SqliteGateStore,
} from '@malawadd/daleel';
import { isAccessToken, normalizeSupplierOrigin } from '../dist/protocol.js';
import { startOperationsFixture } from '../examples/operations/fixture.mjs';

export const fixtureOperatorToken = 'daleel-operations-local-fixture';
export const fixtureIntakeToken = 'daleel-operations-fixture-intake';

function portNumber(value, name) {
  if (!/^\d{1,5}$/.test(String(value)) || Number(value) > 65_535) throw new Error(`${name} must be an integer from 0 through 65535.`);
  return Number(value);
}

function validToken(value, name, minimum = 32) {
  if (!isAccessToken(value) || value.length < minimum) throw new Error(`Set ${name} to a URL-safe random secret of at least ${minimum} characters.`);
  return value;
}

function readStorageKey(value) {
  if (!/^[a-fA-F0-9]{64}$/.test(value ?? '')) throw new Error('DALEEL_OPERATIONS_STORAGE_KEY must be a 32-byte hexadecimal key.');
  return Buffer.from(value, 'hex');
}

async function getFixtureStorageKey(directory, supplied) {
  if (supplied !== undefined) return readStorageKey(supplied);
  const file = join(directory, 'fixture-storage.key');
  const candidate = randomBytes(32).toString('hex');
  try {
    await writeFile(file, `${candidate}\n`, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  return readStorageKey((await readFile(file, 'utf8')).trim());
}

async function bindProfile(directory, profile, tenantId) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'profile.json');
  try {
    await writeFile(path, `${JSON.stringify({ profile, tenantId })}\n`, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const saved = JSON.parse(await readFile(path, 'utf8'));
    if (saved.profile !== profile || saved.tenantId !== tenantId) {
      throw new Error('This Operations directory belongs to a different profile or tenant. Choose a separate directory.');
    }
  }
}

function testnetOrigins(value) {
  if (!value) throw new Error('Set DALEEL_OPERATIONS_SUPPLIER_ORIGINS to the approved HTTPS supplier origins.');
  const listed = value.split(',').map((entry) => entry.trim());
  if (listed.length > 50 || listed.some((origin) => !origin)) throw new Error('Provide 1–50 comma-separated HTTPS supplier origins.');
  return [...new Set(listed.map((origin) => normalizeSupplierOrigin(origin)))];
}

async function intakeCredentials(path, operatorToken) {
  if (!path) return [];
  const entries = JSON.parse(await readFile(path, 'utf8'));
  if (!Array.isArray(entries) || entries.length > 100) throw new Error('The intake credential file must contain an array of up to 100 route credentials.');
  const tokens = new Set([operatorToken]);
  return entries.map((entry) => {
    if (!entry || !/^[A-Za-z0-9._:-]{1,128}$/.test(entry.routeId ?? '')) throw new Error('Each intake credential requires a route ID.');
    const token = validToken(entry.token, 'each intake token');
    if (tokens.has(token)) throw new Error('Each intake credential must use a unique secret.');
    tokens.add(token);
    return { token, routeId: entry.routeId };
  });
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
  const operatorToken = local && env.DALEEL_OPERATIONS_TOKEN === undefined
    ? fixtureOperatorToken : validToken(env.DALEEL_OPERATIONS_TOKEN, 'DALEEL_OPERATIONS_TOKEN', local ? 16 : 32);
  if (!local && operatorToken === fixtureOperatorToken) throw new Error('Use a dedicated operator secret for Testnet.');
  const permittedOrigins = local ? undefined : testnetOrigins(env.DALEEL_OPERATIONS_SUPPLIER_ORIGINS);
  const monitorMs = Number(env.DALEEL_OPERATIONS_MONITOR_MS ?? 20_000);
  if (!local && (!Number.isInteger(monitorMs) || monitorMs < 15_000 || monitorMs > 120_000)) {
    throw new Error('DALEEL_OPERATIONS_MONITOR_MS must be from 15000 through 120000.');
  }

  await bindProfile(directory, profile, tenantId);
  const storageKey = local ? await getFixtureStorageKey(directory, env.DALEEL_OPERATIONS_STORAGE_KEY)
    : readStorageKey(env.DALEEL_OPERATIONS_STORAGE_KEY);
  let fixture;
  let server;
  let gateStore;
  let store;
  let stopMonitor;
  let shutdown;
  const close = () => shutdown ??= (async () => {
    try {
      await Promise.all([
        server ? new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())) : undefined,
        stopMonitor?.(),
      ]);
    } finally {
      try { await fixture?.close(); }
      finally {
        gateStore?.close();
        store?.close();
      }
    }
  })();

  try {
    fixture = local ? await startOperationsFixture({ directory, supplierPort, tenantId }) : undefined;
    const chain = fixture?.chain ?? new ConcordiumTestnetReader({
      ...(env.DALEEL_GRPC_HOST || env.DALEEL_GRPC_PORT ? {
        endpoint: { host: env.DALEEL_GRPC_HOST || 'grpc.testnet.concordium.com', port: portNumber(env.DALEEL_GRPC_PORT ?? 20000, 'Concordium gRPC port') },
      } : {}),
    });
    store = new OperationsStore(join(directory, 'operations.sqlite'), storageKey);
    gateStore = new SqliteGateStore(join(directory, 'authorization.sqlite'));
    const service = new DaleelOperations({
      mode: profile, tenantId, chain, store, gateStore,
      allowedSupplierOrigins: fixture ? [fixture.origin] : permittedOrigins,
      ...(fixture && { fixture: { stage: fixture.stage, advance: fixture.advance }, maxCheckpointAgeMs: Number.MAX_SAFE_INTEGER }),
    });
    if (fixture && !(await service.snapshot()).routes.some(({ id }) => id === fixture.offer.policy.routeId)) {
      await service.act({ type: 'connect', ...fixture.offer }, 'fixture-operator');
    }
    const intake = await intakeCredentials(env.DALEEL_OPERATIONS_INTAKE_FILE, operatorToken);
    if (fixture && !env.DALEEL_OPERATIONS_INTAKE_FILE) {
      intake.push({ token: fixtureIntakeToken, routeId: fixture.offer.policy.routeId });
    }
    server = await listenOperationsHttp({ service, operatorToken, port, intake });
    if (!fixture) stopMonitor = startMonitor(service, monitorMs);
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('The Operations listener did not bind to a TCP port');
    return { origin: `http://127.0.0.1:${address.port}`, operatorToken, service, fixture, close };
  } catch (error) {
    await close();
    throw error;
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
