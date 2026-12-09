import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:http2';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { connectorIntakePresets, DaleelOperations, OperationsStore, SqliteGateStore, listenOperationsHttp } from '@malawadd/daleel';

const launcher = fileURLToPath(new URL('../scripts/source-stack.mjs', import.meta.url));
const jiraSecret = 'synthetic-signing-key-for-jira-source';
const flowSecret = 'synthetic-salesforce-flow-credential-at-least-32';
const routeTokens = { 'jira-pilot': 'synthetic-jira-route-bearer-secret', 'sf-pilot': 'synthetic-salesforce-route-bearer-secret' };
const organization = '00D000000000001EAA';
const recordType = '012000000000001AAA';
const caseId = '500000000000001AAA';

function openLauncher(path, ...args) {
  const proc = spawn(process.execPath, [launcher, '--manifest', path, ...args], { windowsHide: true,
    env: { ...process.env, DALEEL_INTAKE_TOKEN: 'configured-parent-credential-is-ignored' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines = createInterface({ input: proc.stdout });
  let errorText = '';
  let output = '';
  proc.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
  proc.stderr.setEncoding('utf8').on('data', (chunk) => { errorText += chunk; });
  return {
    proc, lines, closed: once(proc, 'close'), stderr: () => errorText, stdout: () => output,
    async stop() {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill();
      await this.closed;
      lines.close();
    },
  };
}

function send(url, body, headers) {
  return fetch(url, { method: 'POST', body, headers: { 'content-type': 'application/json', ...headers },
    signal: AbortSignal.timeout(5000) });
}

async function throughCaddy(onCleanup, directory, jira, salesforce) {
  const pocket = createServer().listen(0, '127.0.0.1');
  await once(pocket, 'listening');
  const port = pocket.address().port;
  await new Promise((done) => pocket.close(done));
  const caddyfile = join(directory, 'Caddyfile');
  const storage = join(directory, 'caddy-storage');
  const example = fileURLToPath(new URL('../examples/deployment/Caddyfile', import.meta.url));
  const quotedPath = (path) => JSON.stringify(path.replaceAll('\\', '/'));
  await writeFile(caddyfile, `{
    admin off
    skip_install_trust
    auto_https disable_redirects
    local_certs
    storage file_system {
      root ${quotedPath(storage)}
    }
  }
  import ${quotedPath(example)}
  `);
  const upstream = (source) => new URL(source.url).host;
  const child = spawn(process.env.DALEEL_TEST_CADDY, ['run', '--config', caddyfile, '--adapter', 'caddyfile'], {
    env: { ...process.env, APPDATA: directory, LOCALAPPDATA: directory, XDG_DATA_HOME: directory, XDG_CONFIG_HOME: directory,
      DALEEL_SOURCE_SITE: `localhost:${port}`, DALEEL_JIRA_UPSTREAM: upstream(jira), DALEEL_SALESFORCE_UPSTREAM: upstream(salesforce) },
    windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
  });
  const closed = once(child, 'close');
  let logs = '';
  child.stderr.setEncoding('utf8').on('data', (data) => { if (logs.length < 32 * 1024) logs += data; });
  let connection;
  onCleanup(async () => {
    connection?.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });
  const authority = `https://localhost:${port}`;
  for (let attempt = 0; attempt < 80 && !connection; attempt++) {
    if (child.exitCode !== null) assert.fail(logs);
    let candidate;
    try {
      const ca = await readFile(join(storage, 'pki', 'authorities', 'local', 'root.crt'));
      candidate = connect(authority, { ca });
      await once(candidate, 'connect', { signal: AbortSignal.timeout(250) });
      connection = candidate;
    } catch {
      candidate?.on('error', () => {});
      candidate?.destroy();
      await delay(75);
    }
  }
  assert(connection?.alpnProtocol === 'h2', logs);
  return async (path, method, body, headers = {}) => {
    const stream = connection.request({ ':path': path, ':method': method, ...headers }, { endStream: !body });
    stream.setTimeout(5000, () => stream.destroy(new Error('Caddy response deadline exceeded')));
    const response = once(stream, 'response');
    const content = (async () => {
      const chunks = [];
      for await (const chunk of stream) chunks.push(chunk);
      return Buffer.concat(chunks).toString('utf8');
    })();
    if (body) stream.end(body);
    const [[metadata], raw] = await Promise.all([response, content]);
    return { status: metadata[':status'], raw };
  };
}

test('source stack verifies route binding, launches independent adapters, and closes their sockets', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'daleel-source-stack-'));
  const store = new OperationsStore(':memory:', Buffer.alloc(32, 88));
  const gateStore = new SqliteGateStore(':memory:');
  let listener, started, stopProxy;
  t.after(async () => {
    try {
      await stopProxy?.();
      await started?.stop();
    }
    finally {
      await listener?.closeAfterHandlers();
      gateStore.close();
      store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
  const checkpoint = { height: '1', hash: 'c'.repeat(64), timeMs: Date.now() };
  for (const routeId of Object.keys(routeTokens)) {
    store.createRoute({ name: routeId, supplierToken: 'unused-synthetic-supplier-secret',
      ...(routeId === 'jira-pilot' ? { intakeContract: connectorIntakePresets.jira.contract } : {}),
      policy: { routeId, action: 'classify-ticket', tokenId: '1', origin: 'https://supplier.invalid', chainId: 'ccd:synthetic',
        enrollment: { owner: 'synthetic-owner', keyHex: 'b'.repeat(64), checkpoint }, expiresAt: checkpoint.timeMs + 600_000 },
    }, 'fixture-operator');
  }
  const service = new DaleelOperations({ mode: 'testnet', tenantId: 'synthetic-buyer', store, gateStore, allowedSupplierOrigins: [],
    chain: { async read() { throw new Error('Source stack must never read Concordium'); } } });
  listener = await listenOperationsHttp({ service, port: 0, operatorToken: 'synthetic-private-operations-operator',
    intake: Object.entries(routeTokens).map(([routeId, token]) => ({ routeId, token })) });
  const target = `DALEEL_OPERATIONS_URL=http://127.0.0.1:${listener.address().port}`;
  await writeFile(join(directory, 'jira.env'), `${target}\nDALEEL_INTAKE_TOKEN=${routeTokens['jira-pilot']}\nDALEEL_JIRA_PORT=0\nDALEEL_JIRA_SIGNING_SECRET=${jiraSecret}\nDALEEL_JIRA_PROJECT_ID=76603\n`);
  await writeFile(join(directory, 'salesforce.env'), `${target}\nDALEEL_INTAKE_TOKEN=${routeTokens['sf-pilot']}\nDALEEL_SALESFORCE_PORT=0\nDALEEL_SALESFORCE_FLOW_TOKEN=${flowSecret}\nDALEEL_SALESFORCE_ORG_ID=${organization}\nDALEEL_SALESFORCE_RECORD_TYPE_ID=${recordType}\n`);
  const sources = [
    { id: 'jira', connector: 'jira', routeId: 'jira-pilot', envFile: 'jira.env' },
    { id: 'service-cloud', connector: 'salesforce', routeId: 'sf-pilot', envFile: 'salesforce.env' },
  ];
  const manifest = join(directory, 'sources.json');
  const config = (sources) => writeFile(manifest, JSON.stringify({ version: 1, sources }));

  await config([{ ...sources[0], routeId: sources[1].routeId }, sources[1]]);
  started = openLauncher(manifest);
  const [wrongRoute] = await started.closed;
  assert.equal(wrongRoute, 1);
  assert.match(started.stderr(), /bound to a different route/);
  await started.stop();

  await config(sources);
  started = openLauncher(manifest, '--check');
  assert.equal((await started.closed)[0], 0);
  const report = JSON.parse(started.stdout());
  assert.deepEqual(report.sources.map(({ id, status }) => [id, status]), [['jira', 'covered'], ['service-cloud', 'unrestricted']]);
  assert(!started.stdout().includes(jiraSecret) && !Object.values(routeTokens).some((token) => started.stdout().includes(token)));
  assert(service.fleet().routes.every(({ counts }) => Object.values(counts).every((count) => count === 0)));
  await started.stop();

  await config([{ ...sources[0], connector: 'linear' }, sources[1]]);
  started = openLauncher(manifest, '--check');
  assert.equal((await started.closed)[0], 2);
  const mismatch = JSON.parse(started.stdout()).sources[0];
  assert.equal(mismatch.status, 'partial');
  assert(mismatch.issues.some(({ field, reason }) => field === 'issueId' && reason === 'missing_field'));
  await started.stop();

  await config(sources);

  started = openLauncher(manifest);
  const [line] = await Promise.race([once(started.lines, 'line', { signal: AbortSignal.timeout(15_000) }),
    started.closed.then(() => assert.fail(started.stderr() || 'Source stack stopped before readiness'))]);
  assert(!line.includes(jiraSecret) && !line.includes(flowSecret) && !Object.values(routeTokens).some((token) => line.includes(token)));
  const [jira, salesforce] = JSON.parse(line).sources;
  assert.deepEqual([jira.routeId, salesforce.routeId], ['jira-pilot', 'sf-pilot']);
  const jiraBody = JSON.stringify({ timestamp: Date.now(), webhookEvent: 'jira:issue_created',
    issue: { id: '5158', fields: { project: { id: '76603' }, description: 'Synthetic résumé مرحبا' } } }, null, 2);
  const jiraHeaders = { 'x-hub-signature': 'sha256=' + createHmac('sha256', jiraSecret).update(jiraBody).digest('hex') };
  const salesforceBody = JSON.stringify({ schema: 'daleel.salesforce.case-created.v1', orgId: organization, recordTypeId: recordType, caseId });
  const salesforceHeaders = { authorization: `Bearer ${flowSecret}` };
  if (process.env.DALEEL_TEST_CADDY) {
    const proxy = await throughCaddy((close) => { stopProxy = close; }, directory, jira, salesforce);
    for (const [source, body, headers] of [[jira, jiraBody, jiraHeaders], [salesforce, salesforceBody, salesforceHeaders]]) {
      const path = new URL(source.url).pathname;
      const result = await proxy(path, 'POST', body, { 'content-type': 'application/json', ...headers });
      assert.equal(result.status, 200);
      assert.deepEqual(JSON.parse(result.raw), { accepted: true, duplicate: false });
    }
    for (const path of ['/operations', '/mcp', '/v1/operations/intake', '/webhooks/jira/issue-created']) {
      const refused = await proxy(path, 'GET');
      assert.equal(refused.status, 404, path);
    }
    await stopProxy();
    stopProxy = undefined;
  } else {
    const deliveries = await Promise.all([send(jira.url, jiraBody, jiraHeaders), send(salesforce.url, salesforceBody, salesforceHeaders)]);
    for (const delivery of deliveries) assert.deepEqual(await delivery.json(), { accepted: true, duplicate: false });
  }
  assert.equal(service.jobByRequestId('jira-pilot', 'jira:76603:5158').status, 'queued');
  assert.equal(service.jobByRequestId('sf-pilot', `salesforce:${organization}:${caseId}`).status, 'queued');

  await started.stop();
  started = undefined;
  for (const url of [jira.url, salesforce.url]) {
    let closed = false;
    for (let check = 0; check < 40 && !closed; check++) {
      try { await (await fetch(url, { signal: AbortSignal.timeout(400) })).body?.cancel(); }
      catch { closed = true; }
      if (!closed) await delay(100);
    }
    assert.equal(closed, true, 'The adapter must close when its supervisor exits');
  }

  const occupied = createServer().listen(0, '127.0.0.1');
  await once(occupied, 'listening');
  try {
    const occupiedPort = occupied.address().port;
    const salesforceEnv = join(directory, 'salesforce.env');
    await writeFile(salesforceEnv, `DALEEL_SALESFORCE_PORT=${occupiedPort}\n` +
      (await readFile(salesforceEnv, 'utf8')).replace('DALEEL_SALESFORCE_PORT=0\n', ''));
    started = openLauncher(manifest);
    const [failure] = await started.closed;
    assert.equal(failure, 1);
    assert.match(started.stderr(), /Connector service-cloud (exited|did not report a ready listener)/);
  } finally { await new Promise((done) => occupied.close(done)); }
});
