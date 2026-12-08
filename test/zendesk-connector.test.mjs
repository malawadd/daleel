import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import {
  listenZendeskWebhook, ZENDESK_TICKET_CREATED_PATH, ZENDESK_TICKET_CREATED_TRIGGER_PATH, ZENDESK_TICKET_CREATED_TRIGGER_SCHEMA,
} from '../dist/connectors/zendesk.js';
import { fixtureIntakeToken, startDaleelOperations } from '../scripts/operations.mjs';

const now = Date.parse('2026-12-08T11:15:00Z');
const signingSecret = 'synthetic-zendesk-webhook-signing-key';
const accountId = '22129848';
const eventId = 'b5890fc2-482f-441d-b419-b5ba40148349';
const event = {
  account_id: Number(accountId),
  id: eventId,
  subject: 'zen:ticket:5158',
  type: 'zen:event-type:ticket.created',
  time: '2026-12-08T11:14:56.832903822Z',
  zendesk_event_version: '2022-11-06',
  detail: {
    id: '5158', status: 'OPEN', priority: 'URGENT', subject: 'Private résumé and مرحبا',
    description: 'Private ticket body', requester_id: '1234', attachments: [{ file_name: 'private.pdf' }],
  },
};
const triggerEvent = { schema: ZENDESK_TICKET_CREATED_TRIGGER_SCHEMA, accountId, ticketId: '5158' };
const deliveryCases = [
  {
    name: 'native', mode: undefined, path: ZENDESK_TICKET_CREATED_PATH, event,
    retryEvent: { ...event, detail: { ...event.detail, description: 'Changed ignored field' } },
    requestId: `zendesk:${accountId}:${eventId}`,
    payload: { ticketId: '5158', eventId, eventType: event.type, eventTime: event.time, status: 'OPEN', priority: 'URGENT' },
  },
  {
    name: 'trigger', mode: 'trigger', path: ZENDESK_TICKET_CREATED_TRIGGER_PATH, event: triggerEvent,
    retryEvent: triggerEvent,
    requestId: `zendesk-trigger:${accountId}:5158`,
    payload: { ticketId: '5158', eventType: event.type },
  },
];

function signed(body, timestamp = new Date(now).toISOString()) {
  return {
    'content-type': 'application/json; charset=utf-8',
    'x-zendesk-webhook-signature-timestamp': timestamp,
    'x-zendesk-webhook-signature': createHmac('sha256', signingSecret).update(timestamp).update(body).digest('base64'),
  };
}

function send(server, body = JSON.stringify(event, null, 2), headers = signed(body), path = ZENDESK_TICKET_CREATED_PATH) {
  return fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method: 'POST', headers, body, signal: AbortSignal.timeout(8_000),
  });
}

function webhook(options) {
  return listenZendeskWebhook({ operationsUrl: 'http://127.0.0.1:4410', intakeToken: fixtureIntakeToken, accountId, signingSecret, port: 0, now: () => now, ...options });
}

function close(server) {
  return new Promise((done, fail) => server.close((error) => error ? fail(error) : done()));
}

async function operations(running, action) {
  const path = `/v1/operations/${action ? 'action' : 'snapshot'}`;
  const response = await fetch(new URL(path, running.origin), {
    ...(action && { method: 'POST', body: JSON.stringify(action) }),
    headers: { authorization: `Bearer ${running.operatorToken}`, 'content-type': 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  const value = await response.json();
  assert(response.ok, JSON.stringify(value));
  return action ? value.snapshot : value;
}

for (const delivery of deliveryCases) test(`signed Zendesk ${delivery.name} events survive a transfer and restart without exposing ticket text`, async () => {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-zendesk-test-'));
  let running;
  let server;
  let webhookTime = now;
  try {
    running = await startDaleelOperations({ directory, port: 0, env: {} });
    const forwarded = [];
    const startHook = () => webhook({
      operationsUrl: running.origin,
      mode: delivery.mode,
      now: () => webhookTime,
      fetch: (url, options) => {
        forwarded.push(JSON.parse(options.body));
        return fetch(url, options);
      },
    });
    server = await startHook();

    const original = await send(server, JSON.stringify(delivery.event, null, 2), undefined, delivery.path);
    assert.equal(original.status, 202);
    assert.deepEqual(await original.json(), { accepted: true, duplicate: false });
    const forwardedJob = { requestId: delivery.requestId, subject: 'Zendesk ticket #5158', payload: delivery.payload };
    assert.deepEqual(forwarded, [forwardedJob]);
    const queued = await operations(running);
    const routeId = queued.routes[0].id;
    const job = queued.jobs[0];
    assert.equal(job.requestId, delivery.requestId);
    assert.equal(job.status, 'queued');

    const held = await operations(running, { type: 'fixture-advance' });
    assert.equal(held.jobs[0].status, 'held');
    assert.equal(running.fixture.receipts().length, 0);
    await close(server);
    server = undefined;
    webhookTime += 24 * 60 * 60 * 1000;
    server = await startHook();
    const retryBody = JSON.stringify(delivery.retryEvent);
    const retry = await send(server, retryBody, signed(retryBody, new Date(webhookTime).toISOString()), delivery.path);
    assert.equal(retry.status, 200);
    assert.deepEqual(await retry.json(), { accepted: true, duplicate: true });
    assert.deepEqual(forwarded, [forwardedJob, forwardedJob]);
    assert.equal((await operations(running)).jobs.length, 1);

    const rebound = await operations(running, { type: 'fixture-advance' });
    const { id: reviewId } = rebound.routes[0].review;
    const approved = await operations(running, { type: 'approve', routeId, reviewId, note: 'Reviewed Zendesk triage successor' });
    assert.equal(approved.jobs[0].status, 'held');
    assert.equal(running.fixture.receipts().length, 0);
    const delivered = await operations(running, { type: 'release', routeId, jobIds: [job.id] });
    assert.equal(delivered.jobs[0].status, 'delivered');
    const [receipt] = running.fixture.receipts();
    assert.equal(receipt.requestId, delivery.requestId);
    assert.equal(receipt.result.receiptId, delivered.jobs[0].result.receiptId);
    assert.equal(running.fixture.receipts().length, 1);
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

test('Zendesk webhook rejects tampering, stale timestamps, wrong accounts, unsupported events, and oversized or invalid JSON', async () => {
  let calls = 0;
  const server = await webhook({ fetch: async () => { calls++; return new Response(null, { status: 201 }); } });
  try {
    const body = JSON.stringify(event, null, 2);
    const variants = [
      [JSON.stringify(event), signed(body), 403, 'INVALID_SIGNATURE'],
      [body, { 'content-type': 'application/json' }, 403, 'INVALID_SIGNATURE'],
      [body, signed(body, new Date(now - 301_000).toISOString()), 403, 'INVALID_SIGNATURE'],
      [body, signed(body, new Date(now + 301_000).toISOString()), 403, 'INVALID_SIGNATURE'],
      [JSON.stringify({ ...event, account_id: 333 }), undefined, 403, 'ACCOUNT_MISMATCH'],
      [JSON.stringify({ ...event, type: 'zen:event-type:ticket.priority_changed' }), undefined, 400, 'INVALID_TICKET_CREATED'],
      [JSON.stringify({ ...event, subject: 'zen:ticket:5159' }), undefined, 400, 'INVALID_TICKET_CREATED'],
      ['{', undefined, 400, 'INVALID_JSON'],
      [Buffer.from([0xff, 0xfe]), undefined, 400, 'INVALID_JSON'],
      [' '.repeat(256 * 1024 + 1), undefined, 413, 'BODY_TOO_LARGE'],
      [body, { ...signed(body), 'content-encoding': 'gzip' }, 415, 'JSON_REQUIRED'],
    ];
    for (const [raw, headers, status, error] of variants) {
      const rejected = await send(server, raw, headers);
      assert.equal(rejected.status, status);
      assert.deepEqual(await rejected.json(), { error });
    }
    assert.equal(calls, 0);
  } finally { await close(server); }
});

test('Zendesk webhook distinguishes outage retries from conflicting events and a closed route', async () => {
  const statuses = [503, 409, 410, 422];
  const server = await webhook({ fetch: async () => new Response(null, { status: statuses.shift() }) });
  try {
    const unavailable = await send(server);
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.headers.get('retry-after'), '5');
    assert.deepEqual(await unavailable.json(), { error: 'OPERATIONS_UNAVAILABLE' });
    const conflict = await send(server);
    assert.equal(conflict.status, 422);
    assert(!conflict.headers.has('retry-after'));
    assert.deepEqual(await conflict.json(), { error: 'EVENT_CONFLICT' });
    const closed = await send(server);
    assert.equal(closed.status, 410);
    assert(!closed.headers.has('retry-after'));
    assert.deepEqual(await closed.json(), { error: 'ROUTE_CLOSED' });
    const scope = await send(server);
    assert.equal(scope.status, 422);
    assert(!scope.headers.has('retry-after'));
    assert.deepEqual(await scope.json(), { error: 'TICKET_OUTSIDE_DATA_SCOPE' });
  } finally { await close(server); }
});

test('Zendesk trigger mode requires the exact account, schema, signature and route', async () => {
  let calls = 0;
  const forward = async () => { calls++; return new Response(null, { status: 201 }); };
  const trigger = await webhook({ mode: 'trigger', fetch: forward });
  const native = await webhook({ mode: 'native', fetch: forward });
  const triggerBody = JSON.stringify(triggerEvent);
  const path = ZENDESK_TICKET_CREATED_TRIGGER_PATH;
  try {
    assert.equal((await send(trigger, triggerBody)).status, 404);
    assert.equal((await send(native, triggerBody, undefined, path)).status, 404);
    assert.equal((await send(native, triggerBody)).status, 400);
    const invalid = [
      [JSON.stringify(event), undefined, 400, 'INVALID_TICKET_CREATED'],
      [JSON.stringify({ ...triggerEvent, schema: 'unsupported' }), undefined, 400, 'INVALID_TICKET_CREATED'],
      [JSON.stringify({ ...triggerEvent, ticketId: '{{ticket.id}}' }), undefined, 400, 'INVALID_TICKET_CREATED'],
      [JSON.stringify({ ...triggerEvent, ticketId: 5158 }), undefined, 400, 'INVALID_TICKET_CREATED'],
      [JSON.stringify({ ...triggerEvent, description: 'ticket contents' }), undefined, 400, 'INVALID_TICKET_CREATED'],
      [JSON.stringify({ ...triggerEvent, accountId: '1234' }), undefined, 403, 'ACCOUNT_MISMATCH'],
      [JSON.stringify({ ...triggerEvent, accountId: Number(accountId) }), undefined, 403, 'ACCOUNT_MISMATCH'],
      [triggerBody + ' ', signed(triggerBody), 403, 'INVALID_SIGNATURE'],
      [triggerBody, signed(triggerBody, new Date(now - 301_000).toISOString()), 403, 'INVALID_SIGNATURE'],
    ];
    for (const [raw, headers, status, error] of invalid) {
      const rejected = await send(trigger, raw, headers, path);
      assert.equal(rejected.status, status);
      assert.deepEqual(await rejected.json(), { error });
    }
    assert.equal(calls, 0);
  } finally { await Promise.all([close(trigger), close(native)]); }
});

test('Zendesk webhook refuses remote intake origins and plaintext public listeners', async () => {
  await assert.rejects(webhook({ operationsUrl: 'https://example.com' }), /loopback/);
  await assert.rejects(webhook({ host: '0.0.0.0' }), /requires TLS/);
  await assert.rejects(webhook({ mode: 'both' }), /native or trigger/);
});
