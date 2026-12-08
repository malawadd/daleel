import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createPrivateKey, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import {
  ConcordiumTestnetReader, createRegistrySupplierAuthority, createSupplierHandler,
  SqliteGateStore, SqliteSupplierStore, TESTNET_CHAIN_ID,
} from '@malawadd/daleel';
import { JOB_PATH } from '../dist/protocol.js';
import { startDaleelOperations } from './operations.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const script = fileURLToPath(import.meta.url);
const execute = promisify(execFile);
const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));
const { values } = parseArgs({ options: {
  'write-testnet': { type: 'boolean' }, session: { type: 'string' }, evidence: { type: 'string' }, 'lost-reply': { type: 'boolean' },
} });
assert(values['write-testnet'] && /^[a-z0-9][a-z0-9-]{0,39}$/.test(values.session ?? ''),
  'Usage: node scripts/operations-testnet.mjs --write-testnet --session NEW-NAME [--evidence FILE] [--lost-reply]');

const privateRoot = resolve(process.env.DALEEL_PRIVATE_DIR ?? join(project, '..', '.cutover-private'));
const chainJournal = join(privateRoot, 'daleel', values.session);
const operatorToken = () => randomBytes(32).toString('base64url');
const root = resolve(tmpdir());

async function generateLocalCertificate(directory) {
  const windowsOpenSSL = 'C:/Program Files/Git/usr/bin/openssl.exe';
  const openssl = process.env.DALEEL_OPENSSL_PATH ?? (process.platform === 'win32' && existsSync(windowsOpenSSL) ? windowsOpenSSL : 'openssl');
  const write = (filename, data) => writeFile(join(directory, filename), data, { mode: 0o600, flag: 'wx' });
  const open = (args) => execute(openssl, args, { cwd: directory, timeout: 30_000 });
  await write('root.cnf', '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ca\n[dn]\nCN=Daleel Temporary Operations Test Root\n[ca]\nbasicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n');
  await write('supplier.cnf', '[server]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1\nauthorityKeyIdentifier=keyid,issuer\n');
  await open(['req', '-new', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-config', 'root.cnf', '-keyout', 'root.key', '-out', 'root.pem']);
  await open(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=127.0.0.1', '-keyout', 'supplier.key', '-out', 'supplier.csr']);
  await open(['x509', '-req', '-in', 'supplier.csr', '-CA', 'root.pem', '-CAkey', 'root.key', '-set_serial', '1000', '-days', '1', '-extfile', 'supplier.cnf', '-extensions', 'server', '-out', 'supplier.pem']);
  await open(['verify', '-purpose', 'sslserver', '-CAfile', 'root.pem', 'supplier.pem']);
}

async function runWithTrustedCertificate(directory) {
  const args = [script, '--write-testnet', '--session', values.session, ...(values.evidence ? ['--evidence', resolve(values.evidence)] : [])];
  if (values['lost-reply']) args.push('--lost-reply');
  const child = spawn(process.execPath, args, {
    cwd: project, stdio: 'inherit',
    env: { ...process.env, NODE_EXTRA_CA_CERTS: join(directory, 'root.pem'), DALEEL_OPERATIONS_REHEARSAL_TEMP: directory },
  });
  const [exitCode, signal] = await once(child, 'exit');
  if (exitCode !== 0) throw new Error(`Testnet Operations rehearsal exited with ${signal ?? `code ${exitCode}`}`);
}

async function operate(action) {
  await execute(process.execPath, [join(project, 'scripts', 'testnet-rehearsal.mjs'), action, '--session', values.session], {
    cwd: project, timeout: 120_000,
  });
  return readJson(join(chainJournal, 'public-state.json'));
}

async function startSupplier(directory, initial, tenantId, supplierToken) {
  const original = initial.operators.outgoing;
  const keys = new Map(await Promise.all(Object.entries(initial.operators).map(async ([role, entry]) => [entry.owner,
    createPrivateKey({ key: await readJson(join(chainJournal, `${role}-runtime.jwk.json`)), format: 'jwk' })])));
  const chain = new ConcordiumTestnetReader();
  const authorityStore = new SqliteGateStore(join(directory, 'supplier-authority.sqlite'));
  const receiptStore = new SqliteSupplierStore(join(directory, 'supplier-receipts.sqlite'));
  const executed = [];
  const [key, cert] = await Promise.all(['supplier.key', 'supplier.pem'].map((filename) => readFile(join(directory, filename))));
  let handle;
  let dropReply = false;
  const server = createServer({ key, cert, requestTimeout: 20_000, headersTimeout: 5_000 }, (request, response) => {
    if (dropReply && request.url === JOB_PATH) {
      dropReply = false;
      const send = response.end;
      response.end = (...args) => response.statusCode === 200 ? response.destroy() : send.apply(response, args);
    }
    if (handle) handle(request, response);
    else response.writeHead(503).end();
  });
  const close = async () => {
    try {
      if (server.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    } finally {
      authorityStore.close();
      receiptStore.close();
    }
  };
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const policy = {
      origin: `https://127.0.0.1:${server.address().port}`, chainId: TESTNET_CHAIN_ID, tokenId: initial.tokenId,
      routeId: 'testnet-support-triage', action: 'classify-ticket', expiresAt: Date.now() + 2 * 60 * 60 * 1000,
      enrollment: { checkpoint: initial.before, owner: original.owner, keyHex: original.keyHex },
    };
    const authority = createRegistrySupplierAuthority({ chain, store: authorityStore, route: policy, tenantIds: [tenantId] });
    handle = createSupplierHandler({
      origin: policy.origin, accessToken: supplierToken, store: receiptStore, authorize: authority.authorize,
      getSigningKey: ({ owner }) => {
        const runtime = keys.get(owner);
        if (!runtime) throw new Error('The requested owner is outside this two-operator Testnet rehearsal');
        return runtime;
      },
      executeJob(context, job) {
        assert(job && typeof job === 'object' && job.synthetic === true, 'Expected a synthetic support ticket');
        executed.push({ tenantId: context.tenantId, routeId: context.routeId, action: context.action,
          requestId: context.requestId, owner: context.owner, custodyEpoch: context.custodyEpoch });
      },
    });
    return {
      policy, receipts: () => executed.map((entry) => ({ ...entry, ...receiptStore.status(entry) })),
      loseNextReply() { dropReply = true; },
      exportReceipt(requestId) {
        return receiptStore.exportReceipt({ tenantId, action: policy.action, routeId: policy.routeId, requestId });
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

async function rehearse(directory) {
  assert.equal(dirname(directory), root, 'The rehearsal CA was not generated in the expected temporary directory');
  const initial = await operate('prepare');
  assert(!initial.transferred, 'Use a fresh Testnet session that has not transferred an agent');
  assert.equal(initial.chainId, TESTNET_CHAIN_ID);
  console.log(`Registered Testnet agent ${initial.tokenId} with the original runtime key.`);
  const tenantId = 'operations-rehearsal';
  const supplierToken = operatorToken();
  const supplier = await startSupplier(directory, initial, tenantId, supplierToken);
  const { policy } = supplier;
  let running;
  try {
    const intakeToken = operatorToken();
    const intakeFile = join(directory, 'intake.json');
    await writeFile(intakeFile, JSON.stringify([{ token: intakeToken, routeId: policy.routeId }]), { mode: 0o600, flag: 'wx' });
    const env = {
      DALEEL_OPERATIONS_TENANT_ID: tenantId, DALEEL_OPERATIONS_TOKEN: operatorToken(), DALEEL_OPERATIONS_STORAGE_KEY: randomBytes(32).toString('hex'),
      DALEEL_OPERATIONS_SUPPLIER_ORIGINS: policy.origin, DALEEL_OPERATIONS_INTAKE_FILE: intakeFile,
    };
    const startOperations = () => startDaleelOperations({ profile: 'testnet', directory: join(directory, 'customer'), port: 0, env });
    running = await startOperations();
    const request = async (endpoint, token, body) => {
      const response = await fetch(`${running.origin}/v1/operations/${endpoint}`, {
        ...(body !== undefined && { method: 'POST', body: JSON.stringify(body) }),
        headers: { authorization: `Bearer ${token}`, ...(body !== undefined && { 'content-type': 'application/json' }) },
        redirect: 'error', signal: AbortSignal.timeout(45_000),
      });
      const data = await response.json();
      return { ok: response.ok, status: response.status, data };
    };
    const mustSucceed = async (promise) => {
      const { ok, status, data } = await promise;
      assert(ok, `Operations HTTP ${status}: ${data.error?.code ?? data.code ?? 'request failed'}`);
      return data;
    };
    const routeId = policy.routeId;
    const act = async (input) => (await mustSucceed(request('action', env.DALEEL_OPERATIONS_TOKEN, input))).snapshot;
    const snapshot = () => mustSucceed(request('snapshot', env.DALEEL_OPERATIONS_TOKEN));
    const intake = (requestId, subject) => mustSucceed(request('intake', intakeToken, {
      requestId, subject, payload: { synthetic: true, message: 'Fictional support data used only for the Testnet rehearsal.' },
    }));
    const job = (state, requestId) => state.jobs.find((candidate) => candidate.requestId === requestId);
    const release = (picked) => act({ type: 'release', routeId, jobIds: [picked.id] });

    const connected = await act({ type: 'connect', name: 'Testnet support supplier', policy, supplierToken });
    assert.equal(connected.routes[0].review.owner, initial.operators.outgoing.owner);
    await intake('initial-ticket', 'Original operator test ticket');
    const before = await release(job(await snapshot(), 'initial-ticket'));
    assert.equal(job(before, 'initial-ticket').status, 'delivered');
    assert.equal(supplier.receipts().length, 1);
    assert.equal(job(before, 'initial-ticket').result.receiptId, supplier.receipts()[0].receiptId);
    console.log('Delivered the original ticket to the first Testnet operator over HTTPS.');

    let missingReply;
    let reconciled;
    if (values['lost-reply']) {
      await intake('original-lost-reply', 'Original ticket with missing reply');
      supplier.loseNextReply();
      missingReply = job(await release(job(await snapshot(), 'original-lost-reply')), 'original-lost-reply');
      assert.equal(missingReply.status, 'uncertain');
      assert.equal(supplier.receipts().length, 2);
      assert.equal(typeof supplier.exportReceipt(missingReply.requestId), 'string');
      console.log('The original supplier archived a signed receipt before its HTTPS reply was lost.');
    }
    const originalExecutions = supplier.receipts().length;

    await intake('held-priority', 'Priority synthetic ticket');
    await intake('held-deferred', 'Deferred synthetic ticket');
    const transfer = await operate('transfer');
    const hold = await act({ type: 'observe', routeId });
    const detached = hold.routes[0].review;
    assert.equal(detached.owner, initial.operators.successor.owner);
    assert.equal(detached.keyHex, null);
    assert.equal(job(hold, 'held-priority').status, 'held');
    assert.equal(job(hold, 'held-deferred').status, 'held');
    assert.equal(supplier.receipts().length, originalExecutions);
    console.log('The finalized transfer held both tickets without an additional supplier execution.');

    await running.close();
    running = await startOperations();
    const restarted = await snapshot();
    assert.equal(job(restarted, 'held-priority').status, 'held');
    assert.equal(job(restarted, 'held-deferred').status, 'held');
    assert.equal(job(restarted, 'initial-ticket').result.receiptId, job(before, 'initial-ticket').result.receiptId);
    const bound = await operate('rebind');
    const review = await act({ type: 'observe', routeId });
    const attached = review.routes[0].review;
    assert.equal(attached.keyHex, initial.operators.successor.keyHex);
    if (missingReply) {
      const verified = await act({ type: 'reconcile', jobId: missingReply.id, signedReceipt: supplier.exportReceipt(missingReply.requestId) });
      reconciled = job(verified, missingReply.requestId);
      assert.equal(reconciled.status, 'delivered');
      assert.equal(reconciled.result.receiptSource, 'supplier_signature');
      assert.equal(reconciled.result.evidenceId, missingReply.result.evidenceId);
      assert.deepEqual(reconciled.result.checkpoint, missingReply.result.checkpoint);
      assert.equal(supplier.receipts().length, originalExecutions);
      console.log('The old signed receipt verified after successor binding, without an additional supplier execution.');
    }
    const stale = await request('action', env.DALEEL_OPERATIONS_TOKEN, {
      type: 'approve', routeId, reviewId: detached.id, note: 'Review from before successor attachment',
    });
    assert.equal(stale.status, 409);
    const approved = await act({ type: 'approve', routeId, reviewId: attached.id, note: 'Confirmed the successor account and attached runtime key on Testnet' });
    assert.equal(job(approved, 'held-priority').status, 'held');
    assert.equal(job(approved, 'held-deferred').status, 'held');
    assert.equal(supplier.receipts().length, originalExecutions);
    console.log('Restart preserved the queue and original receipt. The operator approved the reviewed successor without sending work.');

    const selected = await release(job(approved, 'held-priority'));
    const priority = job(selected, 'held-priority');
    assert.equal(priority.status, 'delivered');
    assert.equal(job(selected, 'held-deferred').status, 'held');
    const completed = supplier.receipts();
    assert.equal(completed.length, originalExecutions + 1);
    assert.equal(completed.at(-1).owner, initial.operators.successor.owner);
    assert.equal(completed.at(-1).receiptId, priority.result.receiptId);
    await release(priority);
    assert.equal(supplier.receipts().length, originalExecutions + 1);
    const approval = selected.routes[0].policy.reviewedApproval;
    const evidence = {
      verifiedAt: new Date().toISOString(), network: 'testnet', chainId: initial.chainId, tokenId: initial.tokenId,
      transactions: Object.fromEntries(['register', 'transfer', 'rebind'].map((key) => [key, bound.transactions[key]])),
      chainCheckpoints: { initial: initial.before, transfer: transfer.transferred, successor: bound.rebound },
      observedTransfer: { checkpoint: detached.checkpoint, owner: detached.owner, keyHex: detached.keyHex },
      successorApproval: { checkpoint: approval.checkpoint, owner: approval.owner, keyHex: approval.keyHex,
        custodyEpoch: approval.custodyEpoch, bindingRevision: approval.bindingRevision },
      delivered: [
        { requestId: 'initial-ticket', result: job(before, 'initial-ticket').result },
        ...(reconciled ? [{ requestId: reconciled.requestId, result: reconciled.result }] : []),
        { requestId: 'held-priority', result: priority.result },
      ],
      ...(reconciled && { historicalReconciliation: { statusBeforeImport: 'uncertain', verifiedAfterSuccessorBinding: true, sentAgain: false } }),
      deferredStatus: job(selected, 'held-deferred').status,
      supplierExecutions: completed.map(({ requestId, owner, receiptId }) => ({ requestId, owner, receiptId })),
      verifiedChecks: ['original delivery', 'two-job hold', 'customer service restart', 'stale review rejected',
        'manual approval without dispatch', 'selected release', 'repeat release deduplicated',
        ...(reconciled ? ['original signed receipt verified after transfer without replay'] : [])],
    };
    if (values.evidence) await writeFile(resolve(values.evidence), `${JSON.stringify(evidence, null, 2)}\n`, { flag: 'wx' });
    console.log(`Operations verified on Testnet agent ${initial.tokenId}: the selected ticket reached the successor, the other stayed held, and the repeat release did not deliver again.`);
  } finally {
    try { await running?.close(); } finally { await supplier.close(); }
  }
}

if (process.env.DALEEL_OPERATIONS_REHEARSAL_TEMP) {
  await rehearse(resolve(process.env.DALEEL_OPERATIONS_REHEARSAL_TEMP));
} else {
  assert(!existsSync(chainJournal), 'Choose a new Testnet session name so prior evidence remains undisturbed');
  if (values.evidence) assert(!existsSync(resolve(values.evidence)), 'Choose a new public evidence file');
  const directory = await mkdtemp(join(root, 'daleel-operations-testnet-'));
  try {
    await generateLocalCertificate(directory);
    await runWithTrustedCertificate(directory);
  } finally {
    assert.equal(dirname(resolve(directory)), root);
    await rm(directory, { recursive: true, force: true });
  }
}
