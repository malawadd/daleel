import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const repository = fileURLToPath(new URL('../', import.meta.url));
const npm = process.env.npm_execpath;
if (!npm) throw new Error('Run npm run test:pack');
if (process.argv.length > 3 || (process.argv[2] && !process.argv[2].endsWith('.tgz'))) {
  throw new Error('Usage: npm run test:pack -- [local-package.tgz]');
}
const candidate = process.argv[2] ? resolve(process.argv[2]) : undefined;
const temporaryRoot = resolve(tmpdir());
const consumer = await mkdtemp(join(temporaryRoot, 'daleel-package-'));
let bridge;

async function checkClient(file, executable, args, env) {
  const entry = join(consumer, basename(file));
  await copyFile(join(repository, file), entry);
  const { stdout } = await run(executable, [entry, ...args], { cwd: consumer, env, timeout: 30_000 });
  const result = JSON.parse(stdout);
  assert.equal(result.status, 'delivered');
  assert.ok(result.receiptId);
}

try {
  const packArgs = candidate ? ['--dry-run', '--ignore-scripts', candidate] : ['--pack-destination', consumer];
  const { stdout } = await run(process.execPath, [npm, 'pack', '--json', ...packArgs], { cwd: repository, timeout: 120_000 });
  const [artifact] = JSON.parse(stdout);
  assert.equal(artifact.name, '@malawadd/daleel');
  const files = artifact.files.map(({ path }) => path);
  assert.ok(files.includes('dist/index.js') && files.includes('dist/index.d.ts') && files.includes('LICENSE'));
  assert.ok(files.includes('dist/evidence-web.js') && files.includes('dist/evidence-web.d.ts'));
  assert.ok(files.every((path) => path.startsWith('dist/') || ['package.json', 'README.md', 'LICENSE'].includes(path)), 'Package includes unexpected files');
  await writeFile(join(consumer, 'package.json'), JSON.stringify({
    type: 'module', private: true, overrides: { '@concordium/web-sdk': { uuid: '11.1.1' } },
  }));
  const archive = candidate ?? join(consumer, artifact.filename);
  await run(process.execPath, [npm, 'install', '--ignore-scripts', '--no-fund', '--no-audit', archive], { cwd: consumer, timeout: 120_000 });
  await run(process.execPath, ['--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    import {
      attachRequestDrain, createLoopbackSupplierWorker, createOperationsIntakeClient, DaleelOperations, listenDixaWebhook,
      listenIntercomWebhook, listenJiraWebhook, listenLinearWebhook, listenSalesforceCaseWebhook,
      listenStandardWebhooks, listenZendeskWebhook, preflightConcordiumSupplier,
      verifyHandoverEvidence, verifyHandoverEvidenceOnTestnet, verifySupplierReceipt,
    } from '@malawadd/daleel';
    import { verifyHandoverEvidenceWeb } from '@malawadd/daleel/evidence-web';
    for (const api of [
      attachRequestDrain, createLoopbackSupplierWorker, createOperationsIntakeClient, DaleelOperations, listenDixaWebhook,
      listenIntercomWebhook, listenJiraWebhook, listenLinearWebhook, listenSalesforceCaseWebhook,
      listenStandardWebhooks, listenZendeskWebhook, preflightConcordiumSupplier,
      verifyHandoverEvidence, verifyHandoverEvidenceOnTestnet, verifyHandoverEvidenceWeb, verifySupplierReceipt,
    ]) {
      assert.equal(typeof api, 'function');
    }
  `], { cwd: consumer, timeout: 30_000 });

  const integration = join(consumer, 'integration.ts');
  await writeFile(integration, `
    import {
      connectorIntakePresets, createOperationsIntakeClient,
      type OperationsIntakeClient, type OpsIntakeBindingInfo, type OpsIntakeRequestStatus,
    } from '@malawadd/daleel';
    import { verifyHandoverEvidenceWeb } from '@malawadd/daleel/evidence-web';

    const current = createOperationsIntakeClient({ origin: 'http://127.0.0.1:4410', intakeToken: 'synthetic-intake-token' });
    const existing: OperationsIntakeClient = {
      enqueue: current.enqueue, status: current.status, contract: current.contract,
    };
    async function recover(): Promise<[OpsIntakeBindingInfo, OpsIntakeRequestStatus]> {
      await existing.contract();
      return Promise.all([current.binding(), current.statusByRequestId('synthetic:case-42')]);
    }
    export { connectorIntakePresets, recover, verifyHandoverEvidenceWeb };
  `);
  await run(process.execPath, [join(repository, 'node_modules', 'typescript', 'bin', 'tsc'),
    '--strict', '--noEmit', '--skipLibCheck', '--target', 'ES2022', '--module', 'NodeNext', integration,
  ], { cwd: consumer, timeout: 30_000 });

  const demo = join(repository, 'scripts', 'demo.mjs');
  bridge = spawn(process.execPath, [demo, '--port', '0', '--buyer-port', '0'], { cwd: repository, stdio: ['ignore', 'pipe', 'inherit'] });
  const lines = createInterface({ input: bridge.stdout });
  const urls = await new Promise((resolveUrls, reject) => {
    const timeout = setTimeout(() => reject(new Error('The packaged demo did not start in time')), 15_000);
    const started = {};
    bridge.once('exit', () => { clearTimeout(timeout); reject(new Error('The demo exited while starting')); });
    bridge.once('error', (error) => { clearTimeout(timeout); reject(error); });
    lines.on('line', (line) => {
      const url = line.match(/http:\/\/127\.0\.0\.1:\d+(?:\/v1\/dispatch)?/)?.[0];
      if (line.startsWith('Daleel fixture bridge')) started.bridge = url;
      if (line.startsWith('Python example buyer')) started.buyer = url;
      if (started.bridge && started.buyer) { clearTimeout(timeout); resolveUrls(started); }
    });
  });
  const config = await (await fetch(`${urls.bridge}/api/integration-config`)).json();
  await checkClient('examples/customer-node/send.mjs', process.execPath, ['--fixture', 'clean-node'], {
    ...process.env, DALEEL_DEMO_BRIDGE: urls.bridge, DALEEL_GATE_DB: join(consumer, 'independent-node.sqlite'),
  });
  await checkClient('examples/customer-http/send.py', process.platform === 'win32' ? 'python' : 'python3', ['clean-python'], {
    ...process.env, DALEEL_BUYER_URL: urls.buyer, DALEEL_BUYER_TOKEN: config.buyerAccessToken,
  });
  const state = await (await fetch(`${urls.bridge}/api/replay`)).json();
  assert.deepEqual(state.supplierReceipts.map(({ tenantId }) => tenantId).sort(), ['http-example', 'node-example']);
  console.log(`Verified ${artifact.filename} from an independent installation, including TypeScript declarations. Node and Python each delivered one encrypted job.`);
} finally {
  if (bridge && bridge.exitCode === null && bridge.signalCode === null) {
    const exit = once(bridge, 'exit');
    bridge.kill();
    await exit;
  }
  if (dirname(consumer) === temporaryRoot && basename(consumer).startsWith('daleel-package-')) {
    await rm(consumer, { recursive: true, force: true });
  }
}
