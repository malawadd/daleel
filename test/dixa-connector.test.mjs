import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { DIXA_TAG_ADDED_PATH, listenDixaWebhook } from '../dist/index.js';
import { fixtureIntakeToken, startDaleelOperations } from '../scripts/operations.mjs';

const now = Date.parse('2026-12-09T12:00:00Z');
const secret = 'a1'.repeat(32);
const subscriptionId = '1af2bcde-0456-4993-9ae0-02a9be567654';
const organizationId = '2af2bcde-0456-4993-9ae0-02a9be567654';
const queueId = '3af2bcde-0456-4993-9ae0-02a9be567654';
const conversationId = '4af2bcde-0456-4993-9ae0-02a9be567654';
const eventId = '5af2bcde-0456-4993-9ae0-02a9be567654';
const anotherId = '6af2bcde-0456-4993-9ae0-02a9be567654';
const eventType = 'CONVERSATION_TAG_ADDED';
const tag = 'supplier-classification';
const routeId = 'support-triage';
const requestKey = (id) => 'dixa:' + createHash('sha256').update(organizationId + ':' + id).digest('hex');
const event = {
  event_id: eventId,
  event_fqn: eventType,
  event_version: '1',
  event_timestamp: new Date(now - 5_000).toISOString(),
  organization: { id: organizationId, name: 'Private organization name' },
  data: {
    conversation: {
      csid: conversationId, queue: { id: queueId, name: 'Private queue name' },
      subject: 'Private conversation title', requester: { name: 'Private customer', email: 'example@example.invalid' },
      tags: [tag], custom_attributes: [{ name: 'case', value: 'Private case' }], notes: 'Private notes résumé مرحبا',
    },
    tag, author: { name: 'Private author' },
  },
};

function signed(raw, date = now) {
  const timestamp = String(date);
  const digest = createHmac('sha256', Buffer.from(secret, 'hex')).update(timestamp).update('.').update(raw).digest('hex');
  return { 'content-type': 'application/json', 'x-dixa-subscription-id': subscriptionId, 'x-dixa-signature': 't=' + timestamp + ',v1=' + digest };
}

async function send(server, raw = JSON.stringify(event, null, 2), headers = signed(raw)) {
  const response = await fetch('http://127.0.0.1:' + server.address().port + DIXA_TAG_ADDED_PATH, {
    method: 'POST', headers, body: raw, signal: AbortSignal.timeout(6000),
  });
  return { status: response.status, body: await response.json() };
}

function listen(options = {}) {
  return listenDixaWebhook({
    operationsUrl: 'http://127.0.0.1:4410', intakeToken: fixtureIntakeToken, signingSecret: secret,
    subscriptionId, organizationId, tag, queueId, port: 0, now: () => now, ...options,
  });
}

function close(server) {
  return new Promise((resolveClose, rejectClose) => server.close((error) => error ? rejectClose(error) : resolveClose()));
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

test('signed Dixa tags persist through retries and customer pause, manual closure, review and supplier release', async () => {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-dixa-test-'));
  const forwarded = [];
  let running;
  let server;
  const boot = async () => {
    running = await startDaleelOperations({ directory, port: 0, env: {} });
    server = await listen({
      operationsUrl: running.origin,
      fetch(url, options) {
        forwarded.push(JSON.parse(options.body));
        return fetch(url, options);
      },
    });
  };
  try {
    await boot();
    await operator(running, { type: 'pause', routeId, paused: true, note: 'Preserve work during routing review' });
    assert.deepEqual(await send(server), { status: 200, body: { accepted: true, duplicate: false } });
    const expected = {
      requestId: requestKey(eventId), subject: 'Dixa conversation ' + conversationId,
      payload: { conversationId, eventType },
    };
    assert.deepEqual(forwarded, [expected]);
    const first = (await operator(running)).jobs.find(({ requestId }) => requestId === expected.requestId);
    assert.equal(first.status, 'held');
    const held = await operator(running, { type: 'release', routeId, jobIds: [first.id] });
    assert.equal(held.jobs[0].status, 'held');
    assert.equal(running.fixture.receipts().length, 0);

    await close(server);
    server = undefined;
    await running.close();
    running = undefined;
    await boot();
    const retry = JSON.stringify({ ...event, event_id: event.event_id.toUpperCase(), event_version: '2', event_timestamp: new Date(now).toISOString() });
    assert.deepEqual(await send(server, retry, { ...signed(retry, now - 60_000), 'content-type': 'application/json; charset=utf-8' }),
      { status: 200, body: { accepted: true, duplicate: true } });
    assert.deepEqual(forwarded, [expected, expected]);
    assert.deepEqual((await operator(running)).jobs.map(({ id, status }) => ({ id, status })), [{ id: first.id, status: 'held' }]);

    const conflict = JSON.stringify({ ...event, data: { ...event.data, conversation: { ...event.data.conversation, csid: anotherId } } });
    assert.deepEqual(await send(server, conflict), { status: 422, body: { error: 'EVENT_CONFLICT' } });
    const fallback = JSON.stringify({ ...event, event_id: anotherId });
    assert.deepEqual(await send(server, fallback), { status: 200, body: { accepted: true, duplicate: false } });
    const second = (await operator(running)).jobs.find(({ requestId }) => requestId === requestKey(anotherId));
    await operator(running, { type: 'resolve', jobId: second.id, resolution: 'closed', note: 'Support handled the conversation directly' });

    await operator(running, { type: 'pause', routeId, paused: false, note: 'Customer elected to review the successor' });
    await operator(running, { type: 'fixture-advance' });
    const rebound = await operator(running, { type: 'fixture-advance' });
    await operator(running, { type: 'approve', routeId, reviewId: rebound.routes[0].review.id, note: 'Verified successor for Dixa classification' });
    const finished = await operator(running, { type: 'release', routeId, jobIds: [first.id] });
    const firstDelivery = finished.jobs.find(({ id }) => id === first.id);
    assert.equal(firstDelivery.status, 'delivered');
    assert.equal(finished.jobs.find(({ id }) => id === second.id).status, 'closed');
    const receipts = running.fixture.receipts();
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].requestId, expected.requestId);
    assert.equal(receipts[0].result.receiptId, firstDelivery.result.receiptId);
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

test('Dixa verifies original bytes, subscription, organization and bounded delivery time before routing', async () => {
  let forwards = 0;
  const server = await listen({ fetch: async () => { forwards++; return new Response(null, { status: 201 }); } });
  try {
    const raw = JSON.stringify(event, null, 2);
    const digestWithWrongEncoding = createHmac('sha256', secret).update(now + '.').update(raw).digest('hex');
    const rejected = [
      [JSON.stringify(event), signed(raw), 403, 'INVALID_SIGNATURE'],
      [raw, { ...signed(raw), 'x-dixa-signature': 't=' + now + ',v1=' + digestWithWrongEncoding }, 403, 'INVALID_SIGNATURE'],
      ['{', { ...signed('{'), 'x-dixa-signature': 't=' + now + ',v1=' + '0'.repeat(64) }, 403, 'INVALID_SIGNATURE'],
      [raw, { ...signed(raw), 'x-dixa-signature': signed(raw)['x-dixa-signature'] + ',v1=' + '0'.repeat(64) }, 403, 'INVALID_SIGNATURE'],
      [raw, { ...signed(raw), 'x-dixa-subscription-id': anotherId }, 403, 'SUBSCRIPTION_MISMATCH'],
      [raw, signed(raw, now - 600_001), 403, 'INVALID_DELIVERY_TIME'],
      [raw, signed(raw, now + 300_001), 403, 'INVALID_DELIVERY_TIME'],
      [JSON.stringify({ ...event, organization: { id: anotherId } }), undefined, 403, 'ORGANIZATION_MISMATCH'],
      [JSON.stringify({ ...event, event_fqn: 'CONVERSATION_ENQUEUED' }), undefined, 400, 'INVALID_DIXA_TAG_EVENT'],
      [JSON.stringify({ ...event, event_version: 1 }), undefined, 400, 'INVALID_DIXA_TAG_EVENT'],
      [JSON.stringify({ ...event, event_id: 'delivery-id-not-event-uuid' }), undefined, 400, 'INVALID_DIXA_TAG_EVENT'],
      [JSON.stringify({ ...event, data: { ...event.data, conversation: { csid: 1234 } } }), undefined, 400, 'INVALID_DIXA_TAG_EVENT'],
      ['{', undefined, 400, 'INVALID_JSON'],
      [Buffer.from([0xff]), undefined, 400, 'INVALID_JSON'],
      [' '.repeat(512 * 1024 + 1), undefined, 413, 'BODY_TOO_LARGE'],
      [raw, { ...signed(raw), 'content-type': 'text/plain' }, 415, 'JSON_REQUIRED'],
      [raw, { ...signed(raw), 'content-encoding': 'gzip' }, 415, 'JSON_REQUIRED'],
    ];
    for (const [content, headers, status, error] of rejected) {
      assert.deepEqual(await send(server, content, headers), { status, body: { error } });
    }
    for (const data of [
      { ...event.data, tag: 'other-tag' },
      { ...event.data, conversation: { csid: conversationId, queue: { id: anotherId } } },
      { ...event.data, conversation: { csid: conversationId } },
    ]) {
      assert.deepEqual(await send(server, JSON.stringify({ ...event, data })), { status: 200, body: { accepted: false, ignored: true } });
    }
    assert.equal(forwards, 0);
  } finally { await close(server); }
});

test('Dixa acknowledges scoped acceptance and surfaces retryable service failures separately from permanent rejections', async () => {
  const outcomes = [500, 409, 422, 410, 201];
  const server = await listen({ queueId: undefined, fetch: async (_url, options) => {
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.authorization, 'Bearer ' + fixtureIntakeToken);
    assert.equal(Object.keys(JSON.parse(options.body).payload).length, 2);
    return new Response(null, { status: outcomes.shift() });
  } });
  try {
    const raw = JSON.stringify({ ...event, data: { ...event.data, conversation: { csid: conversationId } } });
    for (const [status, error] of [[503, 'OPERATIONS_UNAVAILABLE'], [422, 'EVENT_CONFLICT'],
      [422, 'CONVERSATION_OUTSIDE_DATA_SCOPE'], [410, 'ROUTE_CLOSED']]) {
      assert.deepEqual(await send(server, raw), { status, body: { error } });
    }
    assert.deepEqual(await send(server, raw), { status: 200, body: { accepted: true, duplicate: false } });
  } finally { await close(server); }
});

test('Dixa listener rejects a remote intake origin, invalid buyer scope and plaintext external binding', async () => {
  await assert.rejects(listen({ operationsUrl: 'https://example.invalid' }), /loopback/);
  await assert.rejects(listen({ signingSecret: 'not-a-hex-secret' }), /hex-encoded/);
  await assert.rejects(listen({ subscriptionId: '' }), /subscription UUID/);
  await assert.rejects(listen({ organizationId: '' }), /organization UUID/);
  await assert.rejects(listen({ queueId: '' }), /queue UUID/);
  await assert.rejects(listen({ tag: ' ' }), /dedicated Dixa tag/);
  await assert.rejects(listen({ host: '0.0.0.0' }), /requires TLS/);
});
