import { createPrivateKey } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { join, resolve } from 'node:path';
import {
  attachRequestDrain, ConcordiumTestnetReader, SqliteGateStore, SqliteSupplierStore, TESTNET_CHAIN_ID,
  createLoopbackSupplierWorker, createRegistrySupplierAuthority, createSupplierHandler,
} from '@malawadd/daleel';

export async function listenSupplierService({ server, handler, authority, authorityStore, receipts, port, host }) {
  attachRequestDrain(server, handler, { error: 'SUPPLIER_UNAVAILABLE' });
  let listening = false;
  let timer;
  let pending;
  let shutdown;
  function refresh() {
    if (pending) return;
    pending = authority.synchronize()
      .catch(() => console.error('Supplier authority refresh held'))
      .finally(() => { pending = undefined; });
  }
  const close = () => shutdown ??= (async () => {
    clearInterval(timer);
    const drained = await Promise.allSettled([listening ? server.closeAfterHandlers() : undefined, pending]);
    const errors = drained.filter(({ status }) => status === 'rejected').map(({ reason }) => reason);
    for (const ledger of [receipts, authorityStore]) {
      try { ledger.close(); }
      catch (error) { errors.push(error); }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'Multiple supplier resources could not be closed.');
  })();

  try {
    server.listen(port, host);
    await once(server, 'listening');
    listening = true;
    refresh();
    timer = setInterval(refresh, 20_000).unref();
    return { server, close };
  } catch (error) {
    try { await close(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Supplier startup and cleanup failed.'); }
    throw error;
  }
}

function requireSetting(name) {
  if (!process.env[name]) throw new Error(`Set ${name} before starting the supplier`);
  return process.env[name];
}

async function main() {
  const policy = JSON.parse(await readFile(requireSetting('DALEEL_ROUTE_POLICY_FILE'), 'utf8'));
  const { successor: _buyerApproval, reviewedApproval: _buyerReview, ...route } = policy;
  const origin = new URL(process.env.DALEEL_SUPPLIER_PUBLIC_ORIGIN ?? route.origin);
  if (route.chainId !== TESTNET_CHAIN_ID || origin.protocol !== 'https:' || origin.username || origin.password ||
      origin.pathname !== '/' || origin.search || origin.hash) throw new Error('Set a Testnet policy and a valid HTTPS supplier origin');
  route.origin = origin.origin;
  const port = Number(process.env.DALEEL_SUPPLIER_PORT ?? (origin.port || 443));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Set a valid supplier listen port');
  const tenant = requireSetting('DALEEL_TENANT_ID');
  const accessToken = requireSetting('DALEEL_SUPPLIER_TOKEN');
  const workerToken = requireSetting('DALEEL_SUPPLIER_WORKER_TOKEN');
  if (workerToken === accessToken) throw new Error('Use different buyer-facing and worker tokens');
  const executeJob = createLoopbackSupplierWorker({
    endpoint: requireSetting('DALEEL_SUPPLIER_WORKER_URL'),
    workerToken,
    timeoutMs: Number(process.env.DALEEL_SUPPLIER_WORKER_TIMEOUT_MS ?? 2000),
    completionEndpoint: process.env.DALEEL_SUPPLIER_WORKER_COMPLETION_URL || undefined,
  });
  const runtime = createPrivateKey({
    key: JSON.parse(await readFile(requireSetting('DALEEL_SUPPLIER_SIGNER_FILE'), 'utf8')), format: 'jwk',
  });
  if (runtime.asymmetricKeyType !== 'ed25519') throw new Error('Use the supplier’s registered Ed25519 runtime key');
  const tls = {
    cert: await readFile(requireSetting('DALEEL_SUPPLIER_TLS_CERT')),
    key: await readFile(requireSetting('DALEEL_SUPPLIER_TLS_KEY')),
  };
  const storage = resolve(process.env.DALEEL_SUPPLIER_DB_DIR ?? '.daleel-private/supplier');
  await mkdir(storage, { recursive: true, mode: 0o700 });
  const grpcHost = process.env.DALEEL_GRPC_HOST;
  const chain = new ConcordiumTestnetReader({
    replayBatchBlocks: Number(process.env.DALEEL_GRPC_REPLAY_BLOCKS ?? 64),
    ...(grpcHost && { endpoint: { host: grpcHost, port: Number(process.env.DALEEL_GRPC_PORT ?? 20000) } }),
  });
  const authorityStore = new SqliteGateStore(join(storage, 'authority.sqlite'));
  const receipts = new SqliteSupplierStore(join(storage, 'receipts.sqlite'));
  const authority = createRegistrySupplierAuthority({ chain, store: authorityStore, route, tenantIds: [tenant] });
  const handler = createSupplierHandler({
    origin: route.origin, accessToken, store: receipts, authorize: authority.authorize,
    getSigningKey: () => runtime,
    executeJob,
  });
  const { close } = await listenSupplierService({
    server: createServer({ ...tls, requestTimeout: 15_000, headersTimeout: 5000 }), handler, authority, authorityStore, receipts, port,
    host: process.env.DALEEL_SUPPLIER_HOST ?? '127.0.0.1',
  });
  console.log(`Daleel supplier ready for ${route.origin}`);
  let stopping;
  const shutdown = () => stopping ??= close().catch(() => {
    console.error('Daleel supplier shutdown could not finish.');
    process.exitCode = 1;
  });
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

if (import.meta.main) await main();
