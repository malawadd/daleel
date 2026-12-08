import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { JIRA_ISSUE_CREATED_PATH, listenJiraWebhook } from '../dist/connectors/jira.js';
import { fixtureIntakeToken, startDaleelOperations } from '../scripts/operations.mjs';

const signingSecret = 'fixture-jira-cloud-webhook-secret';
const projectId = '10112';
const issueId = '107001';
const eventType = 'jira:issue_created';
const routeId = 'jira-support';
const event = {
  timestamp: 1796817600000,
  webhookEvent: eventType,
  issue_event_type_name: 'issue_created',
  user: { displayName: 'Synthetic customer', emailAddress: 'customer@example.invalid' },
  issue: {
    id: issueId, key: 'HELP-1',
    fields: {
      project: { id: projectId, key: 'HELP', name: 'Buyer project' },
      summary: 'Private summary',
      description: 'Private synthetic ticket, مرحبا résumé',
      attachment: [{ filename: 'private.txt' }],
    },
  },
};

function signed(raw) {
  return {
    'content-type': 'application/json; charset=utf-8',
    'x-hub-signature': 'sha256=' + createHmac('sha256', signingSecret).update(raw).digest('hex'),
  };
}

async function send(server, raw = JSON.stringify(event, null, 2), headers = signed(raw)) {
  const response = await fetch(`http://127.0.0.1:${server.address().port}${JIRA_ISSUE_CREATED_PATH}`, {
    method: 'POST', headers, body: raw, signal: AbortSignal.timeout(6000),
  });
  return { status: response.status, body: await response.json() };
}

function sendDuplicateSignature(server, raw) {
  const signature = signed(raw)['x-hub-signature'];
  const host = `127.0.0.1:${server.address().port}`;
  return new Promise((resolveResponse, reject) => {
    const post = request(`http://${host}${JIRA_ISSUE_CREATED_PATH}`, {
      method: 'POST',
      headers: [
        'Host', host, 'Content-Type', 'application/json', 'Content-Length', String(Buffer.byteLength(raw)),
        'X-Hub-Signature', signature, 'X-Hub-Signature', signature,
      ],
      signal: AbortSignal.timeout(6000),
    }, async (response) => {
      try {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        resolveResponse({ status: response.statusCode, body: body.length ? JSON.parse(body) : undefined });
      } catch (error) { reject(error); }
    });
    post.once('error', reject);
    post.end(raw);
  });
}

function listen(options = {}) {
  return listenJiraWebhook({
    operationsUrl: 'http://127.0.0.1:4410', intakeToken: fixtureIntakeToken, signingSecret, projectId, port: 0, ...options,
  });
}

function close(server) {
  return new Promise((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
}

async function operator(running, action) {
  const path = action ? '/v1/operations/action' : '/v1/operations/snapshot';
  const response = await fetch(new URL(path, running.origin), {
    headers: { authorization: 'Bearer ' + running.operatorToken, 'content-type': 'application/json' },
    ...(action && { method: 'POST', body: JSON.stringify(action) }), signal: AbortSignal.timeout(6000),
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return action ? body.snapshot : body;
}

test('a scoped Jira event reaches the private queue once across retries and restart', async () => {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-jira-test-'));
  const intakeFile = join(directory, 'intake.json');
  const intakeToken = randomBytes(32).toString('base64url');
  let running;
  let server;
  const boot = async () => {
    running = await startDaleelOperations({
      directory, port: 0, env: { DALEEL_OPERATIONS_INTAKE_FILE: intakeFile },
    });
    server = await listen({ operationsUrl: running.origin, intakeToken });
  };
  try {
    await writeFile(intakeFile, JSON.stringify([{ routeId, token: intakeToken }]), { mode: 0o600 });
    await boot();
    const offer = running.fixture.offer;
    await operator(running, {
      type: 'connect', ...offer, policy: { ...offer.policy, routeId },
      intakeContract: { version: 1, fields: [
        { name: 'ticketId', type: 'string', required: true, maxBytes: 20 },
        { name: 'eventType', type: 'string', required: true, maxBytes: 32 },
      ] },
    });
    await operator(running, { type: 'pause', routeId, paused: true, note: 'Keep Jira work in the buyer queue' });
    const raw = JSON.stringify(event, null, 2);
    assert.deepEqual(await send(server, raw, { ...signed(raw), 'x-atlassian-webhook-identifier': 'delivery-1' }),
      { status: 200, body: { accepted: true, duplicate: false } });
    const first = (await operator(running)).jobs.find((job) => job.routeId === routeId);
    assert.equal(first.requestId, 'jira:' + projectId + ':' + issueId);
    assert.equal(first.subject, 'Jira issue ' + issueId);
    assert.equal(first.status, 'held');
    assert.equal(running.fixture.receipts().length, 0);

    await close(server);
    server = undefined;
    await running.close();
    running = undefined;
    await boot();
    assert.deepEqual(await send(server, raw, { ...signed(raw), 'x-atlassian-webhook-identifier': 'delivery-1' }),
      { status: 200, body: { accepted: true, duplicate: true } });
    const retry = JSON.stringify({ ...event, timestamp: event.timestamp + 5000, issue: { ...event.issue, key: 'HELP-2' } });
    assert.deepEqual(await send(server, retry, { ...signed(retry), 'x-atlassian-webhook-identifier': 'delivery-2' }),
      { status: 200, body: { accepted: true, duplicate: true } });
    assert.deepEqual((await operator(running)).jobs.map(({ id, status }) => ({ id, status })), [{ id: first.id, status: 'held' }]);

    await operator(running, { type: 'pause', routeId, paused: false, note: 'Release one synthetic Jira case' });
    const released = await operator(running, { type: 'release', routeId, jobIds: [first.id] });
    assert.equal(released.jobs.find(({ id }) => id === first.id).status, 'delivered');
    assert.deepEqual(running.fixture.receipts().map(({ requestId }) => requestId), [first.requestId]);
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

test('Jira verifies exactly one signature on the raw UTF-8 body before parsing or filtering', async () => {
  let forwards = 0;
  const server = await listen({ fetch: async () => { forwards++; return new Response(null, { status: 201 }); } });
  try {
    const raw = JSON.stringify(event, null, 2);
    const invalid = [
      [raw, { 'content-type': 'application/json' }, 403, 'INVALID_SIGNATURE'],
      [JSON.stringify(event), signed(raw), 403, 'INVALID_SIGNATURE'],
      [raw, { ...signed(raw), 'x-hub-signature': 'sha1=' + 'a'.repeat(40) }, 403, 'INVALID_SIGNATURE'],
      [raw, { ...signed(raw), 'x-hub-signature': signed(raw)['x-hub-signature'] + ',' + '0'.repeat(64) }, 403, 'INVALID_SIGNATURE'],
      ['{', { ...signed('{'), 'x-hub-signature': 'sha256=' + '0'.repeat(64) }, 403, 'INVALID_SIGNATURE'],
      ['{', undefined, 400, 'INVALID_JSON'],
      [Buffer.from([0xff]), undefined, 400, 'INVALID_JSON'],
      [' '.repeat(256 * 1024 + 1), undefined, 413, 'BODY_TOO_LARGE'],
      [raw, { ...signed(raw), 'content-type': 'text/plain' }, 415, 'JSON_REQUIRED'],
      [raw, { ...signed(raw), 'content-encoding': 'gzip' }, 415, 'JSON_REQUIRED'],
      [JSON.stringify({ ...event, timestamp: '1796817600000' }), undefined, 400, 'INVALID_JIRA_EVENT'],
      [JSON.stringify({ ...event, issue: { ...event.issue, id: '0107001' } }), undefined, 400, 'INVALID_JIRA_ISSUE'],
      [JSON.stringify({ ...event, issue: { ...event.issue, fields: {} } }), undefined, 400, 'INVALID_JIRA_ISSUE'],
    ];
    for (const [body, headers, status, error] of invalid) {
      assert.deepEqual(await send(server, body, headers), { status, body: { error } });
    }
    assert.deepEqual(await sendDuplicateSignature(server, raw), { status: 403, body: { error: 'INVALID_SIGNATURE' } });
    const filtered = [
      { ...event, webhookEvent: 'jira:issue_updated' },
      { ...event, issue: { ...event.issue, fields: { project: { id: '10113', key: 'HELP' } } } },
    ];
    for (const ignored of filtered) {
      assert.deepEqual(await send(server, JSON.stringify(ignored)), { status: 200, body: { accepted: false, ignored: true } });
    }
    assert.equal(forwards, 0);
  } finally { await close(server); }
});

test('Jira matches Atlassian’s published HMAC-SHA256 test vector before parsing JSON', async () => {
  const server = await listen({ signingSecret: "It's a Secret to Everybody" });
  try {
    const signature = 'sha256=a4771c39fbe90f317c7824e83ddef3caae9cb3d976c214ace1f2937e133263c9';
    const headers = { 'content-type': 'application/json', 'x-hub-signature': signature };
    assert.deepEqual(await send(server, 'Hello World!', headers), { status: 400, body: { error: 'INVALID_JSON' } });
    assert.deepEqual(await send(server, 'Hello World?', headers), { status: 403, body: { error: 'INVALID_SIGNATURE' } });
  } finally { await close(server); }
});

test('Jira sends only approved issue metadata and does not acknowledge an unavailable queue', async () => {
  const outcomes = [503, 409, 422, 410, 201];
  const forwarded = [];
  const server = await listen({ fetch: async (url, options) => {
    forwarded.push(JSON.parse(options.body));
    assert.equal(options.headers.authorization, 'Bearer ' + fixtureIntakeToken);
    assert.equal(url.pathname, '/v1/operations/intake');
    return new Response(null, { status: outcomes.shift() });
  } });
  try {
    for (const [status, error] of [[503, 'OPERATIONS_UNAVAILABLE'], [422, 'EVENT_CONFLICT'],
      [422, 'ISSUE_OUTSIDE_DATA_SCOPE'], [410, 'ROUTE_CLOSED']]) {
      assert.deepEqual(await send(server), { status, body: { error } });
    }
    assert.deepEqual(await send(server), { status: 200, body: { accepted: true, duplicate: false } });
    assert.deepEqual(forwarded, Array.from({ length: 5 }, () => ({
      requestId: 'jira:' + projectId + ':' + issueId,
      subject: 'Jira issue ' + issueId,
      payload: { ticketId: issueId, eventType },
    })));
  } finally { await close(server); }
});

test('Jira rejects remote intake, missing scope and plaintext external binding', async () => {
  await assert.rejects(listen({ operationsUrl: 'https://example.invalid' }), /loopback/);
  await assert.rejects(listen({ projectId: 'HELP' }), /numeric Jira project ID/);
  await assert.rejects(listen({ signingSecret: 'short' }), /webhook secret/);
  await assert.rejects(listen({ host: '0.0.0.0' }), /requires TLS/);
});
