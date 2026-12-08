import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createOperationsIntakeClient, DaleelOperations, listenOperationsHttp, OperationsStore, SqliteGateStore } from '../dist/index.js';

const actor = 'integration:source';
const intakeContract = { version: 1, fields: [{ name: 'ticketId', type: 'string', required: true, maxBytes: 100 }] };
const job = (requestId, payload = { ticketId: requestId }) => ({ requestId, subject: 'Synthetic request', payload });

function createPausedRoutes(store, routeIds) {
  const checkpoint = { height: '1', hash: 'a'.repeat(64), timeMs: Date.now() };
  for (const routeId of routeIds) {
    store.createRoute({ name: routeId, supplierToken: 'synthetic-supplier-credential', intakeContract,
      policy: { routeId, chainId: 'ccd:synthetic', tokenId: '1', origin: 'https://supplier.invalid', action: 'classify',
        enrollment: { owner: 'old-owner', keyHex: 'b'.repeat(64), checkpoint }, expiresAt: checkpoint.timeMs + 600_000 },
    }, 'operator');
    assert.equal(store.setPaused(routeId, 1, true, 'operator', 'Hold fixture delivery'), true);
  }
}

function createService(store, gateStore) {
  return new DaleelOperations({ store, gateStore, mode: 'testnet', tenantId: 'test-buyer', allowedSupplierOrigins: [],
    chain: { async read() { throw new Error('The test runs offline'); } } });
}

test('durable intake batches isolate validation failures and roll back storage failures', async (t) => {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-batched-intake-'));
  const path = join(directory, 'operations.sqlite');
  const key = Buffer.alloc(32, 61);
  const fullRoutes = ['source', 'second', 'third', 'fourth'];
  const probeRoute = 'probe';
  let store = new OperationsStore(path, key);
  const fixture = new DatabaseSync(path);
  const gateStore = new SqliteGateStore(':memory:');
  t.after(async () => {
    fixture.close();
    gateStore.close();
    store.close();
    assert.equal(dirname(resolve(directory)), root);
    await rm(directory, { recursive: true, force: true });
  });
  createPausedRoutes(store, [...fullRoutes, probeRoute]);
  const service = createService(store, gateStore);
  const enqueue = (requestId, payload, routeId = 'source') =>
    service.enqueueIntake({ routeId, ...job(requestId, payload) }, `integration:${routeId}`);

  const unmatched = assert.rejects(enqueue('unmatched', { unexpected: true }), { code: 'INTAKE_CONTRACT_MISMATCH' });
  const [original, replay] = await Promise.all([enqueue('original'), enqueue('original'), unmatched]);
  assert.equal(original.job.status, 'held');
  assert.equal(replay.job.id, original.job.id);
  assert.equal(replay.duplicate, true);
  await assert.rejects(enqueue('original', { ticketId: 'changed' }), { code: 'REQUEST_CONFLICT' });

  fixture.exec("CREATE TRIGGER reject_intake BEFORE INSERT ON ops_jobs WHEN NEW.request_id = 'fail' BEGIN SELECT RAISE(ABORT, 'Injected SQLite failure'); END");
  const results = await Promise.allSettled([enqueue('first'), enqueue('fail'), enqueue('last')]);
  assert(results.every(({ status }) => status === 'rejected'));
  for (const id of ['first', 'fail', 'last']) assert.equal(store.getJobByRequestId('source', id), undefined);
  assert.equal(store.queue({ routeId: 'source' }).counts.held, 1);
  assert.equal(store.auditPage({ routeId: 'source' }).events.filter(({ type }) => type === 'job_queued').length, 1);
  fixture.exec('DROP TRIGGER reject_intake');
  const retry = await enqueue('first');

  const fillRoute = (routeId) => Array.from({ length: 32 }, (_, index) => enqueue(`admitted-${index}`, undefined, routeId));
  const sourceAdmitted = fillRoute('source');
  await assert.rejects(enqueue('route-overflow'), { status: 503, code: 'INTAKE_BUSY' });
  const admitted = [...sourceAdmitted, ...fullRoutes.slice(1).flatMap(fillRoute)];
  await assert.rejects(enqueue('overflow', undefined, probeRoute), { status: 503, code: 'INTAKE_BUSY' });
  await Promise.all(admitted);
  assert.equal(store.getJobByRequestId(probeRoute, 'overflow'), undefined);
  assert.equal((await enqueue('overflow', undefined, probeRoute)).duplicate, false);

  store.close();
  store = new OperationsStore(path, key);
  assert.deepEqual([...fullRoutes, probeRoute].map((routeId) => store.queue({ routeId }).counts.held), [34, 32, 32, 32, 1]);
  assert.equal(store.getJobByRequestId('source', 'first').id, retry.job.id);
  assert.deepEqual(store.auditPage({ routeId: 'source', jobId: original.job.id }).events.map((event) => [event.type, event.actor]),
    [['job_held', actor], ['job_queued', actor]]);
});

function submitPipeline(port, entries) {
  const requests = entries.map(({ token, requestId }, index) => {
    const body = JSON.stringify(job(requestId));
    return [
      'POST /v1/operations/intake HTTP/1.1', `Host: 127.0.0.1:${port}`,
      `Connection: ${index === entries.length - 1 ? 'close' : 'keep-alive'}`,
      `Authorization: Bearer ${token}`, 'Content-Type: application/json', `Content-Length: ${Buffer.byteLength(body)}`, '', body,
    ].join('\r\n');
  });
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port, signal: AbortSignal.timeout(8000) }, () => {
      socket.write(requests.join(''));
    });
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.once('error', reject);
    socket.once('end', () => resolve(Buffer.concat(chunks)));
  });
}

function readPipelineResponses(stream) {
  const responses = [];
  for (let start = 0; start < stream.length;) {
    const headerEnd = stream.indexOf('\r\n\r\n', start);
    assert(headerEnd > start);
    const headers = stream.subarray(start, headerEnd).toString();
    const status = Number(/^HTTP\/1\.1 (\d{3}) /.exec(headers)?.[1]);
    const length = Number(/^content-length: (\d+)\r?$/im.exec(headers)?.[1]);
    assert(Number.isSafeInteger(status) && Number.isSafeInteger(length));
    const bodyStart = headerEnd + 4;
    start = bodyStart + length;
    assert(start <= stream.length);
    const body = JSON.parse(stream.subarray(bodyStart, start).toString());
    const retryAfter = /^retry-after: (\d+)\r?$/im.exec(headers)?.[1];
    responses.push({ status, body, retryAfter });
  }
  return responses;
}

test('a pipelined burst cannot exhaust another route and durable acknowledgements survive reopening', async (t) => {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-route-intake-'));
  const path = join(directory, 'operations.sqlite');
  const key = Buffer.alloc(32, 62);
  const intake = ['burst', 'quiet'].map((routeId) => ({ routeId, token: `synthetic-intake-credential-${routeId}` }));
  const gateStore = new SqliteGateStore(':memory:');
  let store = new OperationsStore(path, key);
  let server;
  t.after(async () => {
    await server?.closeAfterHandlers();
    gateStore.close();
    store.close();
    assert.equal(dirname(resolve(directory)), root);
    await rm(directory, { recursive: true, force: true });
  });
  const listen = () => listenOperationsHttp({ service: createService(store, gateStore), intake, port: 0,
    operatorToken: 'synthetic-operator-credential' });
  createPausedRoutes(store, intake.map(({ routeId }) => routeId));
  server = await listen();

  const burst = Array.from({ length: 128 }, (_, index) => ({ token: intake[0].token, requestId: `burst-${index}` }));
  const quiet = { token: intake[1].token, requestId: 'quiet-1' };
  const responses = readPipelineResponses(await submitPipeline(server.address().port, [...burst, quiet, quiet]));
  assert.equal(responses.length, burst.length + 2);
  const burstResponses = responses.slice(0, -2);
  const rejectedIndex = burstResponses.findIndex(({ status }) => status === 503);
  assert(rejectedIndex >= 32);
  assert(burstResponses.every(({ status, body, retryAfter }) => status === 201 ? body.status === 'held'
    : status === 503 && body.error === 'INTAKE_BUSY' && retryAfter === '1'));
  const accepted = burstResponses.filter(({ status }) => status === 201);
  const [quietNew, quietReplay] = responses.slice(-2);
  assert.equal(quietNew.status, 201);
  assert.equal(quietReplay.status, 200);
  assert.deepEqual(quietReplay.body, { ...quietNew.body, duplicate: true });
  const rejectedId = burst[rejectedIndex].requestId;
  assert.equal(store.getJobByRequestId('burst', rejectedId), undefined);

  await server.closeAfterHandlers();
  server = undefined;
  store.close();
  store = new OperationsStore(path, key);
  server = await listen();
  assert.equal(store.queue({ routeId: 'burst' }).counts.held, accepted.length);
  assert.equal(store.queue({ routeId: 'quiet' }).counts.held, 1);
  const origin = `http://127.0.0.1:${server.address().port}`;
  const burstClient = createOperationsIntakeClient({ origin, intakeToken: intake[0].token });
  const quietClient = createOperationsIntakeClient({ origin, intakeToken: intake[1].token });
  assert.deepEqual(await burstClient.enqueue(job('burst-0')), { ...responses[0].body, duplicate: true });
  assert.deepEqual(await quietClient.enqueue(job(quiet.requestId)), quietReplay.body);
  assert.equal((await burstClient.enqueue(job(rejectedId))).duplicate, false);
});
