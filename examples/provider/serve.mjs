import { createPrivateKey } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { join, resolve } from 'node:path';
import {
  ConcordiumTestnetReader, SqliteGateStore, SqliteSupplierStore, TESTNET_CHAIN_ID,
  createLoopbackSupplierWorker, createRegistrySupplierAuthority, createSupplierHandler,
} from '@malawadd/daleel';

function requireSetting(name) {
  if (!process.env[name]) throw new Error(`Set ${name} before starting the supplier`);
  return process.env[name];
}

const policy = JSON.parse(await readFile(requireSetting('DALEEL_ROUTE_POLICY_FILE'), 'utf8'));
const { successor: _buyerApproval, reviewedApproval: _buyerReview, ...route } = policy;
const origin = new URL(process.env.DALEEL_SUPPLIER_PUBLIC_ORIGIN ?? route.origin);
if (route.chainId !== TESTNET_CHAIN_ID || origin.protocol !== 'https:' || origin.username || origin.password ||
    origin.pathname !== '/' || origin.search || origin.hash) throw new Error('Set a Testnet policy and a valid HTTPS supplier origin');
route.origin = origin.origin;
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
const server = createServer({ ...tls, requestTimeout: 15_000, headersTimeout: 5000 }, handler);
const port = Number(process.env.DALEEL_SUPPLIER_PORT ?? (origin.port || 443));
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Set a valid supplier listen port');
server.listen(port, process.env.DALEEL_SUPPLIER_HOST ?? '127.0.0.1');
await once(server, 'listening');
console.log(`Daleel supplier ready for ${route.origin}`);

let pending;
function refresh() {
  if (pending) return;
  pending = authority.synchronize()
    .catch(() => console.error('Supplier authority refresh held'))
    .finally(() => { pending = undefined; });
}
refresh();
const timer = setInterval(refresh, 20_000);
timer.unref();
function shutdown() {
  clearInterval(timer);
  server.close(async () => {
    await pending;
    receipts.close();
    authorityStore.close();
  });
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
