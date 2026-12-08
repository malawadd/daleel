import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { STANDARD_WEBHOOKS_PATH, listenStandardWebhooks } from '../dist/connectors/standard-webhooks.js';
import { fixtureIntakeToken, startDaleelOperations } from '../scripts/operations.mjs';

const now = Date.parse('2026-12-09T12:00:00Z');
const deliverySecond = now / 1000;
const key = Buffer.from('52761ee64d0d9403564a696cd588539c6d47a581af5f29511a5c88f92d0106ac', 'hex');
const secret = 'whsec_' + key.toString('base64');
const source = { profile: 'canonical', sourceId: 'buyer-triage', eventType: 'task.ready' };
const canonical = {
  type: 'task.ready', timestamp: '2026-12-09T11:45:00Z',
  data: { id: 'task_004', notes: 'Private description résumé مرحبا', account: 'person@example.invalid' },
};
const messageId = 'msg_bQPR5S7BDvJ1';
const ignored = { status: 200, body: { accepted: false, ignored: true } };
const accepted = { status: 200, body: { accepted: true, duplicate: false } };
const duplicate = { status: 200, body: { accepted: true, duplicate: true } };

function sign(raw, { id = messageId, timestamp = deliverySecond, signingKey = key } = {}) {
  const signed = Buffer.concat([Buffer.from(id + '.' + timestamp + '.'), Buffer.from(raw)]);
  return {
    'content-type': 'application/json; charset=UTF-8',
    'webhook-id': id,
    'webhook-timestamp': String(timestamp),
    'webhook-signature': 'v1,' + createHmac('sha256', signingKey).update(signed).digest('base64'),
  };
}

function listen(options = {}) {
  return listenStandardWebhooks({
    operationsUrl: 'http://127.0.0.1:4410', intakeToken: fixtureIntakeToken, now: () => now,
    source, signingSecret: secret, port: 0, ...options,
  });
}

function close(server) {
  return new Promise((resolveClose, rejectClose) => server.close((error) => error ? rejectClose(error) : resolveClose()));
}

async function send(server, raw, headers = sign(raw), path = STANDARD_WEBHOOKS_PATH) {
  const response = await fetch('http://127.0.0.1:' + server.address().port + path, {
    method: 'POST', headers, body: raw, signal: AbortSignal.timeout(6000),
  });
  return { status: response.status, body: await response.json() };
}

async function recordIntake(t, responses = []) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ path: req.url, authorization: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks)) });
    res.writeHead(responses.shift() ?? 201, { 'content-type': 'text/plain' });
    res.end('Private upstream detail');
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  t.after(() => close(server));
  return { requests, operationsUrl: 'http://127.0.0.1:' + server.address().port };
}

async function operator(running, action) {
  const path = '/v1/operations/' + (action ? 'action' : 'snapshot');
  const response = await fetch(new URL(path, running.origin), {
    headers: { authorization: 'Bearer ' + running.operatorToken, 'content-type': 'application/json' },
    ...(action && { method: 'POST', body: JSON.stringify(action) }), signal: AbortSignal.timeout(10000),
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return action ? body.snapshot : body;
}

test('Standard Webhooks durably deduplicates fresh signatures and never releases work before buyer approval', async () => {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-standard-webhooks-test-'));
  let running;
  let server;
  try {
    running = await startDaleelOperations({ directory, port: 0, env: {} });
    const routeId = 'support-triage';
    server = await listen({ operationsUrl: running.origin });
    await operator(running, { type: 'pause', routeId, paused: true, note: 'Hold incoming automation during custody review' });
    const raw = JSON.stringify(canonical, null, 2);
    assert.deepEqual(await send(server, raw), accepted);
    const [job] = (await operator(running)).jobs;
    assert.match(job.requestId, /^standard-webhooks:[a-f0-9]{64}$/);
    assert.equal(job.subject, 'buyer-triage task.ready task_004');
    assert.equal(job.status, 'held');
    assert.equal((await operator(running, { type: 'release', routeId, jobIds: [job.id] })).jobs[0].status, 'held');
    assert.equal(running.fixture.receipts().length, 0);

    await close(server);
    server = undefined;
    await running.close();
    running = undefined;
    running = await startDaleelOperations({ directory, port: 0, env: {} });
    server = await listen({ operationsUrl: running.origin });
    const retry = JSON.stringify({ ...canonical, data: { id: 'task_004', notes: 'A different delivery detail' } });
    assert.deepEqual(await send(server, retry, sign(retry, { timestamp: deliverySecond + 2 })), duplicate);
    const conflicting = JSON.stringify({ ...canonical, data: { id: 'task_other' } });
    assert.deepEqual(await send(server, conflicting), { status: 422, body: { error: 'EVENT_CONFLICT' } });
    assert.deepEqual((await operator(running)).jobs.map(({ id }) => id), [job.id]);

    await operator(running, { type: 'pause', routeId, paused: false, note: 'Resume after local checks' });
    await operator(running, { type: 'fixture-advance' });
    const rebound = await operator(running, { type: 'fixture-advance' });
    await operator(running, { type: 'approve', routeId, reviewId: rebound.routes[0].review.id, note: 'Verified successor' });
    const released = await operator(running, { type: 'release', routeId, jobIds: [job.id] });
    assert.equal(released.jobs[0].status, 'delivered');
    const [receipt] = running.fixture.receipts();
    assert.equal(receipt.requestId, job.requestId);
    assert.equal(receipt.result.receiptId, released.jobs[0].result.receiptId);
    assert.deepEqual(await send(server, raw), duplicate);
    assert.equal(running.fixture.receipts().length, 1);

    await close(server);
    server = undefined;
    const longSource = { profile: 'canonical', sourceId: 's'.repeat(64), eventType: 'e'.repeat(96) };
    const resourceId = 'r'.repeat(128);
    server = await listen({ operationsUrl: running.origin, source: longSource });
    assert.deepEqual(await send(server, JSON.stringify({ type: longSource.eventType, data: { id: resourceId } })), accepted);
    const longest = (await operator(running)).jobs.find(({ id }) => id !== job.id);
    assert.equal(longest.subject.length, 160);
    assert.ok(longest.subject.endsWith(' ' + resourceId));
  } finally {
    try { if (server) await close(server); }
    finally {
      try { await running?.close(); }
      finally {
        assert.equal(dirname(resolve(directory)), root);
        await rm(directory, { recursive: true, force: true });
      }
    }
  }
});

test('Standard Webhooks authenticates exact raw bytes and all delivery headers before projecting a bounded job', async (t) => {
  const { requests, operationsUrl } = await recordIntake(t);
  const server = await listen({ operationsUrl });
  t.after(() => close(server));
  const raw = JSON.stringify(canonical, null, 2);
  const headers = sign(raw);
  const bad = sign(raw, { signingKey: Buffer.alloc(32, 9) })['webhook-signature'];
  const reject = [
    [JSON.stringify(canonical), headers, 403, 'INVALID_SIGNATURE'],
    [raw, { ...headers, 'webhook-id': 'different' }, 403, 'INVALID_SIGNATURE'],
    [raw, { ...headers, 'webhook-timestamp': String(deliverySecond + 1) }, 403, 'INVALID_SIGNATURE'],
    [raw, sign(raw, { id: 'id.with.delimiter' }), 403, 'INVALID_SIGNATURE'],
    [raw, sign(raw, { timestamp: deliverySecond - 301 }), 403, 'INVALID_DELIVERY_TIME'],
    [raw, sign(raw, { timestamp: deliverySecond + 301 }), 403, 'INVALID_DELIVERY_TIME'],
    [raw, { ...headers, 'webhook-signature': 'v2a,' + headers['webhook-signature'].slice(3) }, 403, 'INVALID_SIGNATURE'],
    [raw, { 'content-type': 'application/json', 'svix-id': messageId, 'svix-timestamp': headers['webhook-timestamp'],
      'svix-signature': headers['webhook-signature'] }, 403, 'INVALID_SIGNATURE'],
    ['{', headers, 403, 'INVALID_SIGNATURE'],
    ['{', undefined, 400, 'INVALID_JSON'],
    [Buffer.from([255]), undefined, 400, 'INVALID_JSON'],
    [JSON.stringify({ type: 'task.ready', data: { id: 'https://example.invalid' } }), undefined, 400, 'INVALID_WEBHOOK_EVENT'],
    [' '.repeat(512 * 1024 + 1), undefined, 413, 'BODY_TOO_LARGE'],
    [raw, { ...headers, 'content-type': 'text/plain' }, 415, 'JSON_REQUIRED'],
    [raw, { ...headers, 'content-encoding': 'gzip' }, 415, 'JSON_REQUIRED'],
  ];
  for (const [body, metadata, status, error] of reject) {
    assert.deepEqual(await send(server, body, metadata), { status, body: { error } });
  }
  const duplicateHeaders = await new Promise((done, fail) => {
    const parts = Object.entries(headers).flat();
    const req = request({
      host: '127.0.0.1', port: server.address().port, path: STANDARD_WEBHOOKS_PATH, method: 'POST',
      headers: ['Host', '127.0.0.1:' + server.address().port, 'Content-Length', String(Buffer.byteLength(raw)),
        ...parts, 'webhook-id', 'duplicate-header'],
    }, (response) => { response.resume(); done(response.statusCode); });
    req.setTimeout(6000, () => req.destroy(new Error('Request timeout')));
    req.on('error', fail);
    req.end(raw);
  });
  assert.equal(duplicateHeaders, 403);
  assert.deepEqual(await send(server, JSON.stringify({ ...canonical, type: 'task.other' })), ignored);
  assert.deepEqual(requests, []);

  const first = sign(raw, { timestamp: deliverySecond - 300 });
  first['webhook-signature'] = 'v2a,not-used ' + bad + ' ' + first['webhook-signature'];
  assert.deepEqual(await send(server, raw, first), accepted);
  assert.deepEqual(await send(server, raw, sign(raw, { timestamp: deliverySecond + 300 })), accepted);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(requests[0].path, '/v1/operations/intake');
  assert.equal(requests[0].authorization, 'Bearer ' + fixtureIntakeToken);
  assert.deepEqual(requests[0].body, {
    requestId: requests[0].body.requestId, subject: 'buyer-triage task.ready task_004',
    payload: { sourceId: 'buyer-triage', eventType: 'task.ready', resourceId: 'task_004' },
  });
});

test('Dodo and Replicate profiles scope signed vendor-shaped notifications to opaque references', async (t) => {
  const { requests, operationsUrl } = await recordIntake(t);
  const businessId = 'bus_Test123';
  const modelVersion = 'a'.repeat(64);
  const dodo = await listen({
    operationsUrl, signingSecret: secret.slice(6), source: { profile: 'dodo', sourceId: 'billing', businessId },
  });
  t.after(() => close(dodo));
  const replicate = await listen({
    operationsUrl, source: { profile: 'replicate', sourceId: 'inference', modelVersion },
  });
  t.after(() => close(replicate));
  const payment = {
    business_id: businessId, type: 'payment.succeeded', timestamp: '2026-12-09T11:40:00Z',
    data: { payload_type: 'Payment', payment_id: 'pay_001', total_amount: 901, customer: { email: 'person@example.invalid' } },
  };
  const result = {
    id: 'ufawqhfynnddngldkgtslldrkq', version: modelVersion, status: 'succeeded',
    input: { text: 'Private prompt text' }, output: ['https://example.invalid/customer-output'], logs: 'Private diagnostic log',
  };
  assert.deepEqual(await send(dodo, JSON.stringify(payment)), accepted);
  assert.deepEqual(await send(replicate, JSON.stringify(result)), accepted);
  assert.deepEqual(await send(dodo, JSON.stringify({ ...payment, business_id: 'bus_alternate' })),
    { status: 403, body: { error: 'SOURCE_SCOPE_MISMATCH' } });
  assert.deepEqual(await send(dodo, JSON.stringify({ ...payment, type: 'payment.failed' })), ignored);
  assert.deepEqual(await send(replicate, JSON.stringify({ ...result, status: 'processing' })), ignored);
  assert.deepEqual(await send(replicate, JSON.stringify({ ...result, version: 'b'.repeat(64) })), ignored);
  assert.deepEqual(await send(replicate, JSON.stringify({ ...result, version: null })), ignored);
  assert.deepEqual(requests.map(({ body }) => body.payload), [
    { sourceId: 'billing', eventType: 'payment.succeeded', resourceId: 'pay_001' },
    { sourceId: 'inference', eventType: 'prediction.succeeded', resourceId: result.id },
  ]);
  assert.notEqual(requests[0].body.requestId, requests[1].body.requestId);
});

test('Standard Webhooks maps Operations failures without leaking upstream bodies, and validates bind settings', async (t) => {
  const { operationsUrl } = await recordIntake(t, [503, 410, 422, 401]);
  const server = await listen({ operationsUrl });
  t.after(() => close(server));
  const raw = JSON.stringify(canonical);
  for (const [status, error] of [[503, 'OPERATIONS_UNAVAILABLE'], [410, 'ROUTE_CLOSED'],
    [422, 'EVENT_OUTSIDE_DATA_SCOPE'], [503, 'OPERATIONS_UNAVAILABLE']]) {
    assert.deepEqual(await send(server, raw), { status, body: { error } });
  }
  assert.deepEqual(await send(server, raw, sign(raw), STANDARD_WEBHOOKS_PATH + '?route=untrusted'),
    { status: 404, body: { error: 'NOT_FOUND' } });
  await assert.rejects(listen({ operationsUrl: 'https://example.invalid' }), /literal loopback/);
  await assert.rejects(listen({ host: '0.0.0.0' }), /requires TLS/);
  await assert.rejects(listen({ signingSecret: 'whsec_wrong' }), /symmetric signing key/);
  await assert.rejects(listen({ signingSecret: secret.slice(6) }), /symmetric signing key/);
  await assert.rejects(listen({ source: { ...source, sourceId: 'buyer triage' } }), /stable source name/);
  await assert.rejects(listen({ source: { ...source, eventType: 'task.ready\n' } }), /canonical event type/);
});
