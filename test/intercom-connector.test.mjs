import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { INTERCOM_TICKET_CREATED_PATH, listenIntercomWebhook } from '../dist/index.js';
import { fixtureIntakeToken, startDaleelOperations } from '../scripts/operations.mjs';

const now = Date.parse('2026-12-08T11:15:00Z');
const clientSecret = 'synthetic-intercom-app-client-secret';
const appId = 'syntheticapp';
const ticketTypeId = '1295';
const notificationId = 'notif_c2441832-5d5b-48d9-8f83-f8c37d8e03e6';
const routeId = 'support-triage';
const requestId = `intercom:${createHash('sha256').update(JSON.stringify([appId, notificationId])).digest('hex')}`;
const event = {
  type: 'notification_event', app_id: appId, id: notificationId, topic: 'ticket.created',
  created_at: 1796728490, first_sent_at: 1796728491, delivery_attempts: 1,
  data: {
    type: 'notification_event_data',
    item: {
      type: 'ticket', id: '5', ticket_id: '1', team_assignee_id: '0',
      ticket_type: { type: 'ticket_type', id: ticketTypeId, description: 'Private ticket type description' },
      ticket_attributes: { _default_title_: 'Private ticket title', _default_description_: 'Private ticket body résumé مرحبا' },
      contacts: { contacts: [{ type: 'contact', id: 'private-contact-identifier' }] },
      ticket_parts: { ticket_parts: [{ body: 'Private ticket note' }] },
    },
  },
};

function signed(raw) {
  return {
    'content-type': 'application/json; charset=utf-8',
    'x-hub-signature': `sha1=${createHmac('sha1', clientSecret).update(raw).digest('hex')}`,
  };
}

function send(server, raw = JSON.stringify(event, null, 2), headers = signed(raw)) {
  return fetch(`http://127.0.0.1:${server.address().port}${INTERCOM_TICKET_CREATED_PATH}`, {
    method: 'POST', headers, body: raw, signal: AbortSignal.timeout(6000),
  });
}

function listen(options = {}) {
  return listenIntercomWebhook({
    operationsUrl: 'http://127.0.0.1:4410', intakeToken: fixtureIntakeToken,
    clientSecret, appId, ticketTypeId, now: () => now, port: 0, ...options,
  });
}

function close(server) {
  return new Promise((done, fail) => server.close((error) => error ? fail(error) : done()));
}

async function operator(running, data) {
  const path = `/v1/operations/${data ? 'action' : 'snapshot'}`;
  const response = await fetch(new URL(path, running.origin), {
    headers: { authorization: `Bearer ${running.operatorToken}`, 'content-type': 'application/json' },
    ...(data && { method: 'POST', body: JSON.stringify(data) }),
    signal: AbortSignal.timeout(10_000),
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return data ? body.snapshot : body;
}

test('signed Intercom ticket metadata survives retries, buyer pause and a reviewed supplier handover', async () => {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-intercom-test-'));
  let running;
  let server;
  try {
    running = await startDaleelOperations({ directory, port: 0, env: {} });
    const forwarded = [];
    const start = () => listen({
      operationsUrl: running.origin,
      fetch: (url, options) => {
        forwarded.push(JSON.parse(options.body));
        return fetch(url, options);
      },
    });
    server = await start();
    await operator(running, { type: 'pause', routeId, paused: true, note: 'Stop delivery while reviewing support exit' });
    const original = await send(server);
    assert.equal(original.status, 202);
    assert.deepEqual(await original.json(), { accepted: true, duplicate: false });
    const expected = {
      requestId, subject: 'Intercom ticket #5', payload: { ticketId: '5', eventType: 'ticket.created' },
    };
    assert.deepEqual(forwarded, [expected]);
    const { id } = (await operator(running)).jobs[0];
    const paused = await operator(running, { type: 'release', routeId, jobIds: [id] });
    assert.equal(paused.jobs[0].status, 'held');
    assert.equal(running.fixture.receipts().length, 0);
    await operator(running, { type: 'pause', routeId, paused: false, note: 'Continue the reviewed handover' });
    const transferred = await operator(running, { type: 'fixture-advance' });
    assert.equal(transferred.jobs[0].status, 'held');
    const held = await operator(running, { type: 'release', routeId, jobIds: [id] });
    assert.equal(held.jobs[0].status, 'held');
    assert.equal(running.fixture.receipts().length, 0);

    await close(server);
    server = undefined;
    server = await start();
    const retryRaw = JSON.stringify({ ...event, delivery_attempts: 2 });
    const retry = await send(server, retryRaw);
    assert.equal(retry.status, 200);
    assert.deepEqual(await retry.json(), { accepted: true, duplicate: true });
    assert.deepEqual(forwarded, [expected, expected]);
    assert.equal((await operator(running)).jobs.length, 1);

    const rebound = await operator(running, { type: 'fixture-advance' });
    const reviewId = rebound.routes[0].review.id;
    const approved = await operator(running, { type: 'approve', routeId, reviewId, note: 'Reviewed successor for Intercom support work' });
    assert.equal(approved.jobs[0].status, 'held');
    assert.equal(running.fixture.receipts().length, 0);
    const delivered = await operator(running, { type: 'release', routeId, jobIds: [id] });
    assert.equal(delivered.jobs[0].status, 'delivered');
    const receipts = running.fixture.receipts();
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].requestId, requestId);
    assert.equal(receipts[0].result.receiptId, delivered.jobs[0].result.receiptId);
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

test('Intercom verifies exact raw bytes, app, topic, scope and freshness before forwarding', async () => {
  let calls = 0;
  const server = await listen({ fetch: async () => { calls++; return new Response(null, { status: 201 }); } });
  try {
    const raw = JSON.stringify(event, null, 2);
    const malformed = [
      [JSON.stringify(event), signed(raw), 403, 'INVALID_SIGNATURE'],
      [raw, { 'content-type': 'application/json' }, 403, 'INVALID_SIGNATURE'],
      [raw, { ...signed(raw), 'x-hub-signature': signed(raw)['x-hub-signature'] + ', sha1=' + '0'.repeat(40) }, 403, 'INVALID_SIGNATURE'],
      [JSON.stringify({ ...event, app_id: 'anotherapp' }), undefined, 403, 'APP_MISMATCH'],
      [JSON.stringify({ ...event, topic: 'ticket.team.assigned' }), undefined, 400, 'INVALID_TICKET_CREATED'],
      [JSON.stringify({ ...event, data: { ...event.data, item: { ...event.data.item, ticket_type: null } } }), undefined, 400, 'INVALID_TICKET_CREATED'],
      [JSON.stringify({ ...event, created_at: 'yesterday' }), undefined, 400, 'INVALID_NOTIFICATION'],
      [JSON.stringify({ ...event, created_at: Math.floor(now / 1000) - 86_401 }), undefined, 403, 'INVALID_NOTIFICATION_TIME'],
      [JSON.stringify({ ...event, created_at: Math.floor(now / 1000) + 301 }), undefined, 403, 'INVALID_NOTIFICATION_TIME'],
      ['{', undefined, 400, 'INVALID_JSON'],
      [Buffer.from([0xff, 0xfe]), undefined, 400, 'INVALID_JSON'],
      [' '.repeat(512 * 1024 + 1), undefined, 413, 'BODY_TOO_LARGE'],
      [raw, { ...signed(raw), 'content-encoding': 'gzip' }, 415, 'JSON_REQUIRED'],
    ];
    for (const [body, headers, status, error] of malformed) {
      const response = await send(server, body, headers);
      assert.equal(response.status, status);
      assert.deepEqual(await response.json(), { error });
    }
    const outOfScope = {
      ...event, data: { ...event.data, item: { ...event.data.item, ticket_type: { type: 'ticket_type', id: '1296' } } },
    };
    const ping = { type: 'notification_event', app_id: appId, topic: 'ping', data: { item: { type: 'ping' } } };
    for (const body of [outOfScope, ping]) {
      const response = await send(server, JSON.stringify(body));
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { accepted: false, ignored: true });
    }
    assert.equal(calls, 0);
  } finally { await close(server); }
});

test('Intercom acknowledges bounded oversized bodies and refuses farther uploads from their headers', async () => {
  const cap = 512 * 1024;
  const discardAllowance = 64 * 1024;
  const json = Buffer.from(JSON.stringify(event));
  const padded = (bytes) => Buffer.concat([json, Buffer.alloc(bytes - json.length, 0x20)]);
  let calls = 0;
  const server = await listen({ fetch: async () => { calls++; return new Response(null, { status: 201 }); } });
  const framing = [];
  server.on('request', ({ headers }) => { framing.push([headers['content-length'], headers['transfer-encoding']]); });
  const endpoint = `http://127.0.0.1:${server.address().port}${INTERCOM_TICKET_CREATED_PATH}`;
  try {
    const exact = await send(server, padded(cap));
    assert.equal(exact.status, 202);
    assert.deepEqual(await exact.json(), { accepted: true, duplicate: false });

    const near = padded(cap + 1);
    const fixed = await send(server, near);
    assert.equal(fixed.status, 413);
    assert.deepEqual(await fixed.json(), { error: 'BODY_TOO_LARGE' });

    const atDiscardCeiling = padded(cap + discardAllowance);
    async function* chunkedBody() {
      yield atDiscardCeiling.subarray(0, cap - 1);
      yield atDiscardCeiling.subarray(cap - 1);
    }
    const streamed = await fetch(endpoint, {
      method: 'POST', headers: signed(atDiscardCeiling), body: chunkedBody(), duplex: 'half', signal: AbortSignal.timeout(6000),
    });
    assert.equal(streamed.status, 413);
    assert.deepEqual(await streamed.json(), { error: 'BODY_TOO_LARGE' });

    const farLength = cap + discardAllowance + 1;
    const rejectedFromHeaders = await new Promise((resolve, reject) => {
      const client = httpRequest(endpoint, {
        method: 'POST', headers: { ...signed(near), 'content-length': farLength }, signal: AbortSignal.timeout(2500),
      }, (response) => {
        response.setEncoding('utf8');
        let body = '';
        response.on('data', (chunk) => { body += chunk; });
        response.on('error', reject);
        response.on('end', () => { resolve({ status: response.statusCode, body }); });
      });
      client.on('error', reject);
      client.flushHeaders();
    });
    assert.equal(rejectedFromHeaders.status, 413);
    assert.deepEqual(JSON.parse(rejectedFromHeaders.body), { error: 'BODY_TOO_LARGE' });
    assert.deepEqual(framing, [[String(cap), undefined], [String(cap + 1), undefined], [undefined, 'chunked'], [String(farLength), undefined]]);
    assert.equal(calls, 1);
  } finally { await close(server); }
});

test('Intercom distinguishes local outages, request conflicts, contract rejection and route closure', async () => {
  const statuses = [503, 409, 422, 410];
  const server = await listen({ fetch: async () => new Response(null, { status: statuses.shift() }) });
  try {
    for (const [status, error] of [
      [503, 'OPERATIONS_UNAVAILABLE'], [422, 'EVENT_CONFLICT'], [422, 'TICKET_OUTSIDE_DATA_SCOPE'], [410, 'ROUTE_CLOSED'],
    ]) {
      const response = await send(server);
      assert.equal(response.status, status);
      assert.deepEqual(await response.json(), { error });
    }
  } finally { await close(server); }
});

test('Intercom webhook refuses remote intake origins, missing scope and plaintext public listeners', async () => {
  await assert.rejects(listen({ operationsUrl: 'https://example.com' }), /loopback/);
  await assert.rejects(listen({ ticketTypeId: '' }), /ticket type ID/);
  await assert.rejects(listen({ host: '0.0.0.0' }), /requires TLS/);
});
