import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { LINEAR_ISSUE_CREATED_PATH, listenLinearWebhook } from '../dist/connectors/linear.js';
import { fixtureIntakeToken, startDaleelOperations } from '../scripts/operations.mjs';

const now = Date.parse('2026-12-09T12:00:00Z');
const signingSecret = 'synthetic-linear-signing-secret';
const organizationId = '1ab2abcd-0456-4993-9ae0-02a9be567654';
const webhookId = '2ab2abcd-0456-4993-9ae0-02a9be567654';
const teamId = '3ab2abcd-0456-4993-9ae0-02a9be567654';
const issueId = '4ab2abcd-0456-4993-9ae0-02a9be567654';
const secondIssue = '5ab2abcd-0456-4993-9ae0-02a9be567654';
const otherId = '6ab2abcd-0456-4993-9ae0-02a9be567654';
const routeId = 'support-triage';
const event = {
  organizationId, webhookId, webhookTimestamp: now, type: 'Issue', action: 'create',
  actor: { name: 'Private actor', email: 'actor@example.invalid' },
  data: {
    id: issueId, teamId, identifier: 'PRIVATE-13', title: 'Private issue', description: 'Private notes résumé مرحبا',
    assigneeId: otherId, labelIds: [otherId], url: 'https://example.invalid/private-issue',
  },
};
const requestKey = (id) => 'linear:' + createHash('sha256').update(`${organizationId}:${id}`).digest('hex');
const expectedJob = (id) => ({ requestId: requestKey(id), subject: `Linear issue ${id}`, payload: { issueId: id, eventType: 'issue.created' } });

function signed(raw) {
  return { 'content-type': 'application/json; charset=utf-8', 'linear-signature': createHmac('sha256', signingSecret).update(raw).digest('hex') };
}

async function send(server, raw = JSON.stringify(event, null, 2), headers = signed(raw)) {
  const response = await fetch(`http://127.0.0.1:${server.address().port}${LINEAR_ISSUE_CREATED_PATH}`, {
    method: 'POST', headers, body: raw, signal: AbortSignal.timeout(6000),
  });
  return { status: response.status, body: await response.json() };
}

function listen(options = {}) {
  return listenLinearWebhook({ operationsUrl: 'http://127.0.0.1:4410', intakeToken: fixtureIntakeToken, port: 0,
    signingSecret, organizationId, webhookId, teamId, now: () => now, ...options });
}

function close(server) {
  return new Promise((done, reject) => server.close((error) => error ? reject(error) : done()));
}

async function operator(running, action) {
  const path = `/v1/operations/${action ? 'action' : 'snapshot'}`;
  const response = await fetch(new URL(path, running.origin), {
    headers: { authorization: `Bearer ${running.operatorToken}`, 'content-type': 'application/json' },
    ...(action && { method: 'POST', body: JSON.stringify(action) }), signal: AbortSignal.timeout(10000),
  });
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  return action ? result.snapshot : result;
}

test('signed Linear issues deduplicate across restart and release only the selected issue to the reviewed successor', async () => {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-linear-test-'));
  let running;
  let server;
  let clock = now;
  const forwarded = [];
  const boot = async () => {
    running = await startDaleelOperations({ directory, port: 0, env: {} });
    server = await listen({ operationsUrl: running.origin, now: () => clock, fetch(url, options) {
      forwarded.push(JSON.parse(options.body));
      return fetch(url, options);
    } });
  };
  try {
    await boot();
    assert.deepEqual(await send(server), { status: 200, body: { accepted: true, duplicate: false } });
    assert.deepEqual(forwarded, [expectedJob(issueId)]);
    const transferred = await operator(running, { type: 'fixture-advance' });
    assert.equal(transferred.jobs[0].status, 'held');
    const firstId = transferred.jobs[0].id;
    const second = JSON.stringify({ ...event, data: { ...event.data, id: secondIssue } });
    assert.deepEqual(await send(server, second), { status: 200, body: { accepted: true, duplicate: false } });
    assert.equal(running.fixture.receipts().length, 0);

    await close(server);
    server = undefined;
    await running.close();
    running = undefined;
    await boot();
    clock += 3_600_000;
    assert.deepEqual(await send(server), { status: 401, body: { error: 'INVALID_DELIVERY_TIME' } });
    const retry = JSON.stringify({ ...event, webhookTimestamp: clock, data: { ...event.data, id: issueId.toUpperCase(), title: 'Changed title' } });
    assert.deepEqual(await send(server, retry, { ...signed(retry), 'linear-delivery': otherId }),
      { status: 200, body: { accepted: true, duplicate: true } });
    assert.deepEqual(forwarded, [expectedJob(issueId), expectedJob(secondIssue), expectedJob(issueId)]);

    const rebound = await operator(running, { type: 'fixture-advance' });
    assert.equal(rebound.jobs.length, 2);
    assert(rebound.jobs.every(({ status }) => status === 'held'));
    const approved = await operator(running, { type: 'approve', routeId, reviewId: rebound.routes[0].review.id,
      note: 'Verified successor for Linear routing' });
    assert(approved.jobs.every(({ status }) => status === 'held'));
    const released = await operator(running, { type: 'release', routeId, jobIds: [firstId] });
    const delivered = released.jobs.find(({ id }) => id === firstId);
    assert.equal(delivered.status, 'delivered');
    assert.equal(delivered.result.receiptSource, 'supplier_signature');
    assert.equal(released.jobs.find(({ requestId }) => requestId === requestKey(secondIssue)).status, 'held');
    const receipts = running.fixture.receipts();
    assert.deepEqual(receipts.map(({ requestId }) => requestId), [requestKey(issueId)]);
    assert.equal(receipts[0].result.receiptId, delivered.result.receiptId);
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

test('Linear verifies the raw body, signed organization, webhook, team, and timestamp before forwarding', async () => {
  let forwarded = 0;
  const server = await listen({ fetch: async () => { forwarded++; return new Response(null, { status: 201 }); } });
  const original = JSON.stringify(event, null, 2);
  const cases = [
    [JSON.stringify(event), 401, 'INVALID_SIGNATURE', signed(original)],
    [original, 401, 'INVALID_SIGNATURE', { 'content-type': 'application/json' }],
    [original, 401, 'INVALID_SIGNATURE', { ...signed(original), 'linear-signature': `${signed(original)['linear-signature']}, ${'0'.repeat(64)}` }],
    [JSON.stringify({ ...event, organizationId: otherId }), 403, 'ORGANIZATION_MISMATCH'],
    [JSON.stringify({ ...event, webhookId: otherId }), 403, 'WEBHOOK_MISMATCH'],
    [JSON.stringify({ ...event, webhookTimestamp: now + 60001 }), 401, 'INVALID_DELIVERY_TIME'],
    [JSON.stringify({ ...event, webhookTimestamp: String(now) }), 401, 'INVALID_DELIVERY_TIME'],
    [JSON.stringify({ ...event, data: { ...event.data, id: 'not-a-uuid' } }), 400, 'INVALID_LINEAR_ISSUE'],
    [JSON.stringify({ ...event, data: { id: issueId } }), 400, 'INVALID_LINEAR_ISSUE'],
    ['{', 400, 'INVALID_JSON'],
    [Buffer.from([0xff, 0xfe]), 400, 'INVALID_JSON'],
    [' '.repeat(512 * 1024 + 1), 413, 'BODY_TOO_LARGE'],
    [original, 415, 'JSON_REQUIRED', { ...signed(original), 'content-encoding': 'gzip' }],
  ];
  try {
    for (const [raw, status, error, headers] of cases) {
      assert.deepEqual(await send(server, raw, headers), { status, body: { error } });
    }
    const stale = JSON.stringify({ ...event, webhookTimestamp: now - 60001 });
    assert.deepEqual(await send(server, stale, { ...signed(stale), 'linear-timestamp': String(now) }),
      { status: 401, body: { error: 'INVALID_DELIVERY_TIME' } });
    for (const excluded of [{ ...event, type: 'Comment' }, { ...event, action: 'update' }, { ...event, action: 'remove' },
      { ...event, data: { ...event.data, teamId: otherId } }]) {
      assert.deepEqual(await send(server, JSON.stringify(excluded)), { status: 200, body: { accepted: false, ignored: true } });
    }
    assert.equal(forwarded, 0);
    assert.deepEqual(await send(server, JSON.stringify({ ...event, webhookTimestamp: now - 60_000 })),
      { status: 200, body: { accepted: true, duplicate: false } });
    assert.equal(forwarded, 1);
  } finally { await close(server); }
});

test('Linear acknowledges durable intake with 200 and reports Operations rejection without leaking its response', async () => {
  const statuses = [503, 409, 422, 410, 201, 200];
  const server = await listen({ fetch: async () => new Response('Private Operations diagnostic', { status: statuses.shift() }) });
  try {
    for (const [status, error] of [[503, 'OPERATIONS_UNAVAILABLE'], [422, 'EVENT_CONFLICT'],
      [422, 'ISSUE_OUTSIDE_DATA_SCOPE'], [410, 'ROUTE_CLOSED']]) {
      assert.deepEqual(await send(server), { status, body: { error } });
    }
    assert.deepEqual(await send(server), { status: 200, body: { accepted: true, duplicate: false } });
    assert.deepEqual(await send(server), { status: 200, body: { accepted: true, duplicate: true } });
  } finally { await close(server); }
});

test('Linear refuses a remote intake URL, missing scope and plaintext external binding', async () => {
  await assert.rejects(listen({ operationsUrl: 'https://example.invalid' }), /literal loopback/);
  await assert.rejects(listen({ signingSecret: 'short' }), /DALEEL_LINEAR_SIGNING_SECRET/);
  await assert.rejects(listen({ organizationId: '' }), /DALEEL_LINEAR_ORGANIZATION_ID/);
  await assert.rejects(listen({ webhookId: 'invalid' }), /DALEEL_LINEAR_WEBHOOK_ID/);
  await assert.rejects(listen({ teamId: undefined }), /DALEEL_LINEAR_TEAM_ID/);
  await assert.rejects(listen({ host: '0.0.0.0' }), /requires TLS/);
});
