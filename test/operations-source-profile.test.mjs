import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { connectorIntakePresets, createOperationsIntakeClient, DaleelOperations, listenOperationsHttp, OperationsStore, SqliteGateStore } from '@malawadd/daleel';

const run = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/check-intake-profile.mjs', import.meta.url));

test('source preflight checks the selected authenticated route without queueing work or printing credentials', async (t) => {
  const store = new OperationsStore(':memory:', Buffer.alloc(32, 79));
  const gateStore = new SqliteGateStore(':memory:');
  let server;
  t.after(async () => {
    await server?.closeAfterHandlers();
    gateStore.close();
    store.close();
  });
  const checkpoint = { height: '1', hash: 'c'.repeat(64), timeMs: Date.now() };
  const jira = connectorIntakePresets.jira.contract;
  const routes = [
    ['compatible', jira], ['same-contract', jira], ['unrestricted', undefined],
    ['narrow', { version: 1, fields: [
      { name: 'ticketId', type: 'string', required: true, maxBytes: 10 },
      { name: 'different', type: 'boolean', required: true },
    ] }],
  ];
  const tokens = new Map([...routes.map(([routeId]) => routeId), 'missing'].map((routeId) => [routeId, `synthetic-distinct-intake-secret-${routeId}`]));
  const intake = Array.from(tokens, ([routeId, token]) => ({ routeId, token }));
  for (const [routeId, intakeContract] of routes) {
    store.createRoute({ name: routeId, supplierToken: 'synthetic-unused-supplier-token', intakeContract,
      policy: { routeId, action: 'classify', origin: 'https://supplier.invalid', chainId: 'ccd:fixture', tokenId: '1',
        enrollment: { owner: 'synthetic-owner', keyHex: 'b'.repeat(64), checkpoint }, expiresAt: checkpoint.timeMs + 600_000 },
    }, 'fixture-operator');
  }
  const service = new DaleelOperations({ mode: 'testnet', tenantId: 'test', store, gateStore, allowedSupplierOrigins: [],
    chain: { async read() { throw new Error('This check requires no chain calls'); } },
  });
  assert.equal(store.setPaused('compatible', 1, true, 'fixture-operator', 'Hold sandbox releases'), true);
  server = await listenOperationsHttp({ service, intake, port: 0, operatorToken: 'synthetic-named-operator-secret' });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const invoke = (routeId, token = tokens.get(routeId)) => run(process.execPath, [script, '--profile', 'jira', '--route', routeId],
    { windowsHide: true, timeout: 8000, env: { ...process.env, DALEEL_OPERATIONS_URL: origin, DALEEL_INTAKE_TOKEN: token } });
  const client = createOperationsIntakeClient({ origin, intakeToken: tokens.get('compatible') });
  const contract = await client.contract();
  assert.deepEqual(await client.binding(), { routeId: 'compatible', lifecycle: 'active', paused: true, ...contract });
  assert.deepEqual(Object.keys(contract).sort(), ['contract', 'contractDigest', 'maxPayloadBytes', 'maxRequestBytes']);

  const bindingRequest = (suffix, token, method) => fetch(`${origin}/v1/operations/intake/binding${suffix}`, {
    method, headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000),
  });
  const binding = await bindingRequest('', tokens.get('compatible'));
  assert.equal(binding.status, 200);
  assert.equal(binding.headers.get('cache-control'), 'no-store');
  await binding.json();
  const filtered = await bindingRequest('?routeId=same-contract', tokens.get('compatible'));
  assert.equal(filtered.status, 400);
  assert.equal((await filtered.json()).error, 'INVALID_QUERY');
  const wrongMethod = await bindingRequest('', tokens.get('compatible'), 'POST');
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'GET');
  await wrongMethod.json();
  const missing = createOperationsIntakeClient({ origin, intakeToken: tokens.get('missing') });
  await assert.rejects(missing.binding(), { code: 'ROUTE_NOT_FOUND', status: 404 });

  for (const [routeId, expected] of [['compatible', 'covered'], ['unrestricted', 'unrestricted']]) {
    const { stdout } = await invoke(routeId);
    const result = JSON.parse(stdout);
    assert.equal(result.status, expected);
    assert.equal(result.routeId, routeId);
    assert.equal(result.lifecycle, 'active');
    assert.equal(result.paused, routeId === 'compatible');
    assert(!stdout.includes(tokens.get(routeId)));
  }
  await assert.rejects(invoke('compatible', tokens.get('same-contract')), ({ code, stdout, stderr }) => {
    assert.equal(code, 2);
    assert(!`${stdout}${stderr}`.includes(tokens.get('same-contract')));
    assert.deepEqual(JSON.parse(stdout), {
      profile: 'jira', status: 'route_mismatch', expectedRouteId: 'compatible', routeId: 'same-contract',
      lifecycle: 'active', paused: false, contractDigest: contract.contractDigest, issues: [],
    });
    return true;
  });
  await service.act({ type: 'drain-route', routeId: 'same-contract', note: 'Check stopped intake' }, 'fixture-operator');
  await assert.rejects(invoke('same-contract'), ({ code, stdout }) => {
    assert.equal(code, 2);
    const result = JSON.parse(stdout);
    assert.equal(result.status, 'inactive');
    assert.equal(result.lifecycle, 'draining');
    return true;
  });
  await service.act({ type: 'retire-route', routeId: 'same-contract', note: 'Check retired source binding' }, 'fixture-operator');
  assert.equal((await createOperationsIntakeClient({ origin, intakeToken: tokens.get('same-contract') }).binding()).lifecycle, 'retired');
  await assert.rejects(invoke('narrow'), ({ code, stdout, stderr }) => {
    assert.equal(code, 2);
    assert(!`${stdout}${stderr}`.includes(tokens.get('narrow')));
    assert.deepEqual(JSON.parse(stdout).issues.map(({ reason }) => reason), ['smaller_byte_limit', 'missing_field', 'extra_required_field']);
    return true;
  });
  const denied = 'synthetic-named-operator-secret';
  await assert.rejects(invoke('compatible', denied), ({ code, stderr }) => code === 1 && stderr.includes('UNAUTHORIZED') && !stderr.includes(denied));
  assert.deepEqual(service.snapshot(false).jobs, []);
});
