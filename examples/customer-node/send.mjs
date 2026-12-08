import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ConcordiumTestnetReader, createSupplierTransport, DaleelGate, SqliteGateStore, TESTNET_CHAIN_ID } from '@malawadd/daleel';

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} before sending a job.`);
  return value;
}

function fixtureOrigin() {
  const url = new URL(process.env.DALEEL_DEMO_BRIDGE ?? 'http://127.0.0.1:4401');
  if (url.pathname !== '/' || url.username || url.password || url.search || url.hash || url.protocol !== 'http:' ||
      !['127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('The demo bridge must be a loopback HTTP origin.');
  }
  return url.origin;
}

async function fixtureJson(origin, path, body) {
  const response = await fetch(`${origin}${path}`, {
    redirect: 'error', signal: AbortSignal.timeout(15_000),
    ...(body && {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }),
  });
  if (!response.ok) throw new Error(`The local demo bridge returned HTTP ${response.status}.`);
  return response.json();
}

async function config(useFixture) {
  if (useFixture) {
    const origin = fixtureOrigin();
    const fixture = await fixtureJson(origin, '/api/integration-config');
    return {
      ...fixture,
      allowLoopbackHttp: true,
      maxCheckpointAgeMs: Number.MAX_SAFE_INTEGER,
      chain: { read: (tokenId, after, until) => fixtureJson(origin, '/api/chain', { tokenId, after, until }) },
    };
  }
  const policy = JSON.parse(readFileSync(required('DALEEL_ROUTE_POLICY_FILE'), 'utf8'));
  if (policy?.chainId !== TESTNET_CHAIN_ID) throw new Error('The bundled reader supports Concordium Testnet policies.');
  return {
    policy,
    tenantId: required('DALEEL_TENANT_ID'),
    supplierAccessToken: required('DALEEL_SUPPLIER_TOKEN'),
    allowLoopbackHttp: process.env.DALEEL_ALLOW_LOOPBACK_HTTP === '1',
    chain: new ConcordiumTestnetReader(),
  };
}

async function run() {
  const parsed = parseArgs({
    allowPositionals: true,
    options: { fixture: { type: 'boolean' }, job: { type: 'string' }, help: { type: 'boolean' } },
  });
  if (parsed.values.help) {
    console.log('Usage: node send.mjs [--fixture] [--job path/to/job.json] <stable-request-id>');
    return;
  }
  const [requestId] = parsed.positionals;
  if (!requestId || parsed.positionals.length !== 1) throw new Error('Supply one stable request ID. Run with --help for usage.');
  const { policy, chain, tenantId, supplierAccessToken, allowLoopbackHttp, maxCheckpointAgeMs } = await config(parsed.values.fixture);
  const transport = createSupplierTransport({ origin: policy.origin, accessToken: supplierAccessToken, allowLoopbackHttp });
  const dbFile = resolve(process.env.DALEEL_GATE_DB ?? '.daleel-private/customer-node.sqlite');
  mkdirSync(dirname(dbFile), { recursive: true, mode: 0o700 });
  const store = new SqliteGateStore(dbFile);
  try {
    const gate = new DaleelGate({ tenantId, chain, store, maxCheckpointAgeMs, routes: [{ policy, transport }] });
    const request = { routeId: policy.routeId, action: policy.action, requestId };
    const result = await gate.dispatch(request, () => {
      // Existing applications can call their own case store here. Held requests never load the file.
      return parsed.values.job
        ? JSON.parse(readFileSync(parsed.values.job, 'utf8'))
        : { subject: 'Fictional delivery update', queue: 'shipping' };
    });
    console.log(JSON.stringify(result));
    if (result.status !== 'delivered') process.exitCode = 2;
  } finally {
    store.close();
  }
}

run().catch((error) => {
  console.error(error instanceof SyntaxError ? 'An input is not valid JSON.' : (error.code ?? error.message));
  process.exitCode = 1;
});
