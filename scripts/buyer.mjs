import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { ConcordiumTestnetReader, createSupplierTransport, DaleelGate, listenBuyerHttp, SqliteGateStore, TESTNET_CHAIN_ID } from '@malawadd/daleel';

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} before starting the buyer.`);
  return value;
}

async function start() {
  const policy = JSON.parse(readFileSync(required('DALEEL_ROUTE_POLICY_FILE'), 'utf8'));
  if (policy?.chainId !== TESTNET_CHAIN_ID) throw new Error('The bundled buyer supports Concordium Testnet policies.');
  const tenantId = required('DALEEL_TENANT_ID');
  const accessToken = required('DALEEL_BUYER_TOKEN');
  const transport = createSupplierTransport({
    origin: policy.origin,
    accessToken: required('DALEEL_SUPPLIER_TOKEN'),
    allowLoopbackHttp: process.env.DALEEL_ALLOW_LOOPBACK_HTTP === '1',
  });
  const port = Number(process.env.DALEEL_BUYER_PORT ?? 7357);
  const dbFile = resolve(process.env.DALEEL_GATE_DB ?? '.daleel-private/buyer.sqlite');
  mkdirSync(dirname(dbFile), { recursive: true, mode: 0o700 });
  const store = new SqliteGateStore(dbFile);
  try {
    const gate = new DaleelGate({ tenantId, chain: new ConcordiumTestnetReader(), store, routes: [{ policy, transport }] });
    const server = await listenBuyerHttp({ gate, accessToken, port });
    const address = server.address();
    console.log(`Daleel buyer listening at http://${address.address}:${address.port}/v1/dispatch`);
    const shutdown = () => server.close(() => store.close());
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  } catch (error) {
    store.close();
    throw error;
  }
}

start().catch((error) => {
  console.error(error instanceof SyntaxError ? 'The configured route policy is not valid JSON.' : (error.code ?? error.message));
  process.exitCode = 1;
});
