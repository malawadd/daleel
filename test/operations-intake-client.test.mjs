import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { createOperationsIntakeClient, OperationsIntakeClientError } from '../dist/index.js';
import { describeIntakeContract, MAX_OPERATIONS_INTAKE_REQUEST_BYTES } from '../dist/operations/intake-contract.js';
import { MAX_JOB_BYTES } from '../dist/protocol.js';
import { fixtureIntakeToken, startDaleelOperations } from '../scripts/operations.mjs';

const syntheticToken = 'synthetic-route-level-client-token-secret';
const routeId = 'support-triage';
const ticket = {
  requestId: 'client-integration-ticket',
  subject: 'Synthetic support ticket',
  payload: { ticketId: '5158', eventType: 'ticket.created' },
};

function isError(code, status, retryable = false) {
  return (error) => {
    assert(error instanceof OperationsIntakeClientError);
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    assert.equal(error.retryable, retryable);
    assert.equal(Object.hasOwn(error, 'cause'), false);
    assert.doesNotMatch(String(error.stack), /private-upstream|private-abort|synthetic-route-level-client-token-secret/);
    return true;
  };
}

async function openHandler(handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    close() {
      return new Promise((done, fail) => {
        server.close((error) => error ? fail(error) : done());
        server.closeAllConnections();
      });
    },
  };
}

function reply(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=UTF-8' });
  response.end(JSON.stringify(body));
}

test('the packaged client enqueues, detects duplicates and observes held and released jobs through real Operations', async () => {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-intake-client-'));
  let running;
  try {
    running = await startDaleelOperations({ directory, env: {}, port: 0 });
    const client = createOperationsIntakeClient({ origin: running.origin, intakeToken: fixtureIntakeToken });
    async function act(data) {
      const response = await fetch(new URL('/v1/operations/action', running.origin), {
        method: 'POST', body: JSON.stringify(data),
        headers: { authorization: `Bearer ${running.operatorToken}`, 'content-type': 'application/json' },
        signal: AbortSignal.timeout(10_000),
      });
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      return body.snapshot;
    }

    await act({ type: 'pause', routeId, paused: true, note: 'Review before vendor work leaves the queue' });
    const acknowledgment = await client.enqueue(ticket);
    assert.equal(acknowledgment.status, 'held');
    assert.equal(acknowledgment.duplicate, false);
    assert.deepEqual(await client.enqueue(ticket), { ...acknowledgment, duplicate: true });
    await assert.rejects(client.enqueue({ ...ticket, subject: 'Different subject' }), isError('REQUEST_CONFLICT', 409));
    const held = await client.status(acknowledgment.id.toUpperCase());
    assert.deepEqual(Object.keys(held).sort(), ['id', 'status', 'updatedAt']);
    assert.equal(held.status, 'held');
    assert.deepEqual(await client.statusByRequestId(ticket.requestId), { ...held, requestId: ticket.requestId });
    await assert.rejects(client.statusByRequestId('bad request ID'), isError('INVALID_REQUEST_ID'));
    await assert.rejects(client.statusByRequestId('unseen-request'), isError('JOB_NOT_FOUND', 404));
    const paused = await act({ type: 'release', routeId, jobIds: [held.id] });
    assert.equal(paused.jobs[0].status, 'held');
    assert.equal(running.fixture.receipts().length, 0);
    await act({ type: 'pause', routeId, paused: false, note: 'Apply reviewed work' });
    await act({ type: 'release', routeId, jobIds: [held.id] });
    const delivered = await client.status(held.id);
    assert.equal(delivered.status, 'delivered');
    assert(delivered.updatedAt >= held.updatedAt);
    assert.equal(running.fixture.receipts().length, 1);
    await assert.rejects(client.status(randomUUID()), isError('JOB_NOT_FOUND', 404));
    const operatorClient = createOperationsIntakeClient({ origin: running.origin, intakeToken: running.operatorToken });
    await assert.rejects(operatorClient.status(held.id), isError('UNAUTHORIZED', 401));
    await act({ type: 'drain-route', routeId, note: 'No new supplier jobs' });
    await assert.rejects(client.enqueue({ ...ticket, requestId: 'new-job' }), isError('ROUTE_DRAINING', 410));
    await act({ type: 'retire-route', routeId, note: 'Completed supplier exit' });
    await assert.rejects(client.enqueue({ ...ticket, requestId: 'new-job' }), isError('ROUTE_RETIRED', 410));
    assert.deepEqual(await client.status(held.id), delivered);
    assert.deepEqual(await client.statusByRequestId(ticket.requestId), { ...delivered, requestId: ticket.requestId });
  } finally {
    try { await running?.close(); }
    finally {
      assert.equal(dirname(resolve(directory)), root);
      await rm(directory, { recursive: true, force: true });
    }
  }
});

test('client rejects redirects without sending the bearer to a new origin and sanitizes remote errors', async () => {
  let redirected = 0;
  const other = await openHandler((_request, response) => {
    redirected++;
    reply(response, 200, {});
  });
  let mode = 'redirect';
  let calls = 0;
  const origin = await openHandler((request, response) => {
    calls++;
    assert.equal(request.headers.authorization, `Bearer ${syntheticToken}`);
    if (mode === 'redirect') {
      response.writeHead(307, { location: `${other.origin}/private-upstream-location` }).end();
    } else if (mode === 'contract') {
      reply(response, 422, { error: 'INTAKE_CONTRACT_MISMATCH', message: `private-upstream ${syntheticToken}` });
    } else if (mode === 'temporary') {
      reply(response, 503, { error: 'private-upstream-error-name', message: syntheticToken });
    } else {
      reply(response, 418, { error: syntheticToken, message: 'private-upstream-error-body' });
    }
  });
  try {
    const client = createOperationsIntakeClient({ origin: `${origin.origin}/`, intakeToken: syntheticToken });
    await assert.rejects(client.enqueue(ticket), isError('REDIRECT_REJECTED', 307));
    assert.equal(redirected, 0);
    mode = 'contract';
    await assert.rejects(client.enqueue(ticket), isError('INTAKE_CONTRACT_MISMATCH', 422));
    mode = 'temporary';
    await assert.rejects(client.enqueue(ticket), isError('SERVICE_UNAVAILABLE', 503, true));
    mode = 'unexpected';
    await assert.rejects(client.status(randomUUID()), isError('HTTP_ERROR', 418));
    assert.equal(calls, 4);
  } finally { await Promise.all([origin.close(), other.close()]); }
});

test('client validates successful response shapes and caps both fixed-length and streamed response bodies', async () => {
  const id = randomUUID();
  let mode = 'extra';
  const endpoint = await openHandler((_request, response) => {
    const good = { id, status: 'held', updatedAt: 1500 };
    if (mode === 'extra') reply(response, 200, { ...good, note: 'private-upstream-note' });
    else if (mode === 'wrong-id') reply(response, 200, { ...good, id: randomUUID() });
    else if (mode === 'time') reply(response, 200, { ...good, updatedAt: Number.MAX_SAFE_INTEGER });
    else if (mode === 'invalid-json') response.writeHead(200, { 'content-type': 'application/json' }).end('{');
    else if (mode === 'bad-ack') reply(response, 201, { id, status: 'queued', duplicate: true });
    else if (mode === 'length') {
      const large = JSON.stringify(good).padEnd(5000);
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': large.length }).end(large);
    } else {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write(JSON.stringify(good));
      response.end(' '.repeat(5000));
    }
  });
  try {
    const client = createOperationsIntakeClient({ origin: endpoint.origin, intakeToken: syntheticToken });
    for (const current of ['extra', 'wrong-id', 'time', 'invalid-json', 'length', 'chunked']) {
      mode = current;
      await assert.rejects(client.status(id), isError('INVALID_RESPONSE', 200));
    }
    mode = 'bad-ack';
    await assert.rejects(client.enqueue(ticket), isError('INVALID_RESPONSE', 201));
  } finally { await endpoint.close(); }
});

test('contract discovery validates scope, digest, limits and the bounded response', async () => {
  const fields = Array.from({ length: 64 }, (_, index) => ({
    name: `f${String(index).padStart(2, '0')}${'x'.repeat(61)}`, type: 'string', required: false, maxBytes: 1024,
  }));
  const { intakeContract, intakeContractDigest } = describeIntakeContract({ version: 1, fields });
  const contract = { contract: intakeContract, contractDigest: intakeContractDigest,
    maxPayloadBytes: MAX_JOB_BYTES, maxRequestBytes: MAX_OPERATIONS_INTAKE_REQUEST_BYTES };
  const valid = JSON.stringify(contract);
  assert(Buffer.byteLength(valid) > 4096 && Buffer.byteLength(valid) <= 8192);
  let body = valid;
  let chunked = false;
  const server = await openHandler((request, response) => {
    assert.equal(request.method, 'GET');
    assert.equal(request.url, '/v1/operations/intake/contract');
    assert.equal(request.headers.authorization, `Bearer ${syntheticToken}`);
    response.writeHead(200, { 'content-type': 'application/json',
      ...(!chunked && { 'content-length': Buffer.byteLength(body) }) });
    if (chunked) {
      response.write(body.slice(0, 4096));
      response.end(body.slice(4096));
    } else response.end(body);
  });
  const client = createOperationsIntakeClient({ origin: server.origin, intakeToken: syntheticToken });
  try {
    assert.deepEqual(await client.contract(), contract);
    for (const malformed of [
      { ...contract, supplierToken: 'unexpected-private-supplier-token' },
      { ...contract, contractDigest: `sha256:${'a'.repeat(64)}` },
      { ...contract, maxPayloadBytes: MAX_JOB_BYTES - 1 },
      { ...contract, contract: null },
      { ...contract, contract: { version: 1, fields: [...intakeContract.fields].reverse() } },
    ]) {
      body = JSON.stringify(malformed);
      await assert.rejects(client.contract(), isError('INVALID_RESPONSE', 200));
    }
    const unnormalized = { version: 1, fields: [{ name: 'name', type: 'string', required: true }] };
    body = JSON.stringify({ ...contract, contract: unnormalized, contractDigest: describeIntakeContract(unnormalized).intakeContractDigest });
    await assert.rejects(client.contract(), isError('INVALID_RESPONSE', 200));
    body = valid.padEnd(8193, ' ');
    await assert.rejects(client.contract(), isError('INVALID_RESPONSE', 200));
    chunked = true;
    await assert.rejects(client.contract(), isError('INVALID_RESPONSE', 200));
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(client.contract({ signal: controller.signal }), isError('ABORTED'));
  } finally { await server.close(); }
});

test('binding discovery validates exact route and contract metadata', async () => {
  const valid = { routeId: 'support-triage', lifecycle: 'draining', paused: true, contract: null, contractDigest: null,
    maxPayloadBytes: MAX_JOB_BYTES, maxRequestBytes: MAX_OPERATIONS_INTAKE_REQUEST_BYTES };
  let body = valid;
  const server = await openHandler((request, response) => {
    assert.equal(request.method, 'GET');
    assert.equal(request.url, '/v1/operations/intake/binding');
    assert.equal(request.headers.authorization, `Bearer ${syntheticToken}`);
    reply(response, 200, body);
  });
  const client = createOperationsIntakeClient({ origin: server.origin, intakeToken: syntheticToken });
  try {
    assert.deepEqual(await client.binding(), valid);
    for (const malformed of [
      { ...valid, routeId: 'contains a space' },
      { ...valid, lifecycle: 'closing' },
      { ...valid, paused: 'false' },
      { ...valid, contractDigest: 'sha256:wrong' },
      { ...valid, supplierToken: 'private-upstream' },
    ]) {
      body = malformed;
      await assert.rejects(client.binding(), isError('INVALID_RESPONSE', 200));
    }
  } finally { await server.close(); }
});

test('client deadlines cover streamed bodies and caller cancellation remains private', async () => {
  let seen = Promise.withResolvers();
  let calls = 0;
  const endpoint = await openHandler((_request, response) => {
    calls++;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.write('{"incomplete":');
    seen.resolve();
  });
  try {
    const client = createOperationsIntakeClient({ origin: endpoint.origin, intakeToken: syntheticToken, timeoutMs: 1500 });
    const expired = assert.rejects(client.status(randomUUID()), isError('DEADLINE_EXCEEDED', undefined, true));
    await Promise.race([seen.promise, expired.then(() => { throw new Error('The request did not reach the response body.'); })]);
    await expired;
    assert.equal(calls, 1);
    const before = new AbortController();
    before.abort(new Error('private-abort-reason'));
    await assert.rejects(client.status(randomUUID(), { signal: before.signal }), isError('ABORTED'));
    const duringSerialization = new AbortController();
    await assert.rejects(client.enqueue({
      ...ticket, payload: { toJSON() { duringSerialization.abort(new Error('private-abort-serialization')); return ticket.payload; } },
    }, { signal: duringSerialization.signal }), isError('ABORTED'));
    assert.equal(calls, 1);

    const caller = new AbortController();
    const waiting = createOperationsIntakeClient({ origin: endpoint.origin, intakeToken: syntheticToken });
    seen = Promise.withResolvers();
    const pending = waiting.status(randomUUID(), { signal: caller.signal });
    await seen.promise;
    caller.abort(new Error('private-abort-during-read'));
    await assert.rejects(pending, isError('ABORTED'));
  } finally { await endpoint.close(); }
});

test('client validates configured origins, credentials, timeouts and local job input', async () => {
  for (const origin of ['http://localhost:4410', 'http://127.1', 'http://127.0.0.1\n', 'http://example.com',
    'https://example.com/path/..', 'https://private-upstream-user:private-upstream-password@example.com',
    'https://example.com?secret=private-upstream-value']) {
    assert.throws(() => createOperationsIntakeClient({ origin, intakeToken: syntheticToken }), isError('INVALID_ORIGIN'));
  }
  assert.throws(() => createOperationsIntakeClient({ origin: 'https://example.com', intakeToken: 'bad' }), isError('INVALID_TOKEN'));
  assert.throws(() => createOperationsIntakeClient({ origin: 'https://example.com', intakeToken: syntheticToken, timeoutMs: 30_001 }),
    isError('INVALID_TIMEOUT'));
  const client = createOperationsIntakeClient({ origin: 'http://[::1]:4410', intakeToken: syntheticToken });
  await assert.rejects(client.status('not-a-uuid'), isError('INVALID_JOB_ID'));
  await assert.rejects(client.enqueue({ ...ticket, payload: undefined }), isError('INVALID_INPUT'));
  await assert.rejects(client.enqueue({ ...ticket, payload: { toJSON() { throw new Error('private-upstream'); } } }),
    isError('INVALID_INPUT'));
  await assert.rejects(client.enqueue({ ...ticket, payload: 'x'.repeat(80_000) }), isError('BODY_TOO_LARGE'));
});
