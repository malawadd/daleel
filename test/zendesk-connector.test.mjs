import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { listenZendeskWebhook, ZENDESK_TICKET_CREATED_PATH } from '../dist/connectors/zendesk.js';
import { fixtureIntakeToken, startDaleelOperations } from '../scripts/operations.mjs';

const now = Date.parse('2026-12-08T11:15:00Z');
const signingSecret = 'synthetic-zendesk-webhook-signing-key';
const accountId = '22129848';
const eventId = 'b5890fc2-482f-441d-b419-b5ba40148349';
const requestId = `zendesk:${accountId}:${eventId}`;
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

function signed(body, timestamp = new Date(now).toISOString()) {
  return {
    'content-type': 'application/json; charset=utf-8',
    'x-zendesk-webhook-signature-timestamp': timestamp,
    'x-zendesk-webhook-signature': createHmac('sha256', signingSecret).update(timestamp).update(body).digest('base64'),
  };
}

function send(server, body = JSON.stringify(event, null, 2), headers = signed(body)) {
  return fetch(`http://127.0.0.1:${server.address().port}${ZENDESK_TICKET_CREATED_PATH}`, {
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

test('signed Zendesk events survive a supplier transfer and a connector restart without exposing ticket text', async () => {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-zendesk-test-'));
  let running;
  let server;
  try {
    running = await startDaleelOperations({ directory, port: 0, env: {} });
    const forwarded = [];
    const startHook = () => webhook({ operationsUrl: running.origin, fetch: (url, options) => {
      forwarded.push(JSON.parse(options.body));
      return fetch(url, options);
    } });
    server = await startHook();

    const original = await send(server);
    assert.equal(original.status, 202);
    assert.deepEqual(await original.json(), { accepted: true, duplicate: false });
    assert.deepEqual(forwarded, [{
      requestId, subject: 'Zendesk ticket #5158', payload: {
        ticketId: '5158', eventId, eventType: event.type, eventTime: event.time, status: 'OPEN', priority: 'URGENT',
      },
    }]);
    const queued = await operations(running);
    const routeId = queued.routes[0].id;
    const job = queued.jobs[0];
    assert.equal(job.requestId, requestId);
    assert.equal(job.status, 'queued');

    const held = await operations(running, { type: 'fixture-advance' });
    assert.equal(held.jobs[0].status, 'held');
    assert.equal(running.fixture.receipts().length, 0);
    await close(server);
    server = undefined;
    server = await startHook();
    const retryBody = JSON.stringify({ ...event, detail: { ...event.detail, description: 'Changed ignored field' } });
    const retry = await send(server, retryBody, signed(retryBody, new Date(now - 10_000).toISOString()));
    assert.equal(retry.status, 200);
    assert.deepEqual(await retry.json(), { accepted: true, duplicate: true });
    assert.equal((await operations(running)).jobs.length, 1);

    const rebound = await operations(running, { type: 'fixture-advance' });
    const { id: reviewId } = rebound.routes[0].review;
    const approved = await operations(running, { type: 'approve', routeId, reviewId, note: 'Reviewed Zendesk triage successor' });
    assert.equal(approved.jobs[0].status, 'held');
    assert.equal(running.fixture.receipts().length, 0);
    const delivered = await operations(running, { type: 'release', routeId, jobIds: [job.id] });
    assert.equal(delivered.jobs[0].status, 'delivered');
    const [receipt] = running.fixture.receipts();
    assert.equal(receipt.requestId, requestId);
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

test('Zendesk webhook signals retryable Operations failures and avoids retrying conflicting events', async () => {
  const statuses = [503, 409];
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
  } finally { await close(server); }
});

test('Zendesk webhook refuses remote intake origins and plaintext public listeners', async () => {
  await assert.rejects(webhook({ operationsUrl: 'https://example.com' }), /loopback/);
  await assert.rejects(webhook({ host: '0.0.0.0' }), /requires TLS/);
});
