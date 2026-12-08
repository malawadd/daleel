import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import {
  SALESFORCE_CASE_CREATED_PATH, SALESFORCE_CASE_CREATED_SCHEMA, listenSalesforceCaseWebhook,
} from '../dist/connectors/salesforce.js';
import { fixtureIntakeToken, startDaleelOperations } from '../scripts/operations.mjs';

const flowToken = randomBytes(32).toString('base64url');
const organizationId = '00D000000000001EAA';
const recordTypeId = '012000000000001AAA';
const caseId = '500000000000001AAA';
const secondCaseId = '500000000000002AAA';
const routeId = 'salesforce-support';
const event = { schema: SALESFORCE_CASE_CREATED_SCHEMA, orgId: organizationId, recordTypeId, caseId };

function listen(options = {}) {
  return listenSalesforceCaseWebhook({
    operationsUrl: 'http://127.0.0.1:4410', intakeToken: fixtureIntakeToken, flowToken, organizationId, recordTypeId,
    port: 0, ...options,
  });
}

function close(server) {
  return new Promise((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
}

async function send(server, body = JSON.stringify(event), headers = {}) {
  const response = await fetch(`http://127.0.0.1:${server.address().port}${SALESFORCE_CASE_CREATED_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + flowToken, ...headers },
    body, signal: AbortSignal.timeout(6000),
  });
  return { status: response.status, body: await response.json() };
}

async function operations(running, token, path, action) {
  const response = await fetch(new URL('/v1/operations/' + path, running.origin), {
    headers: { authorization: 'Bearer ' + token, ...(action && { 'content-type': 'application/json' }) },
    ...(action && { method: 'POST', body: JSON.stringify(action) }), signal: AbortSignal.timeout(6000),
  });
  return { status: response.status, body: await response.json() };
}

function expect({ status, body }, expected = 200, error) {
  assert.equal(status, expected, JSON.stringify(body));
  if (error) assert.equal(body.error, error);
  return body;
}

test('a Salesforce Flow callout queues one case across restart and a different buyer operator releases it', async () => {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-salesforce-test-'));
  const intakeFile = join(directory, 'intake.json');
  const operatorFile = join(directory, 'operators.json');
  const intakeToken = randomBytes(32).toString('base64url');
  const approver = { id: 'buyer-review', role: 'admin', token: randomBytes(32).toString('base64url') };
  const dispatcher = { id: 'buyer-dispatch', role: 'dispatcher', token: randomBytes(32).toString('base64url') };
  let running;
  let server;
  const boot = async () => {
    running = await startDaleelOperations({
      directory, port: 0, env: {
        DALEEL_OPERATIONS_INTAKE_FILE: intakeFile,
        DALEEL_OPERATIONS_OPERATORS_FILE: operatorFile,
        DALEEL_OPERATIONS_REQUIRE_DISTINCT_RELEASER: '1',
      },
    });
    server = await listen({ operationsUrl: running.origin, intakeToken });
  };
  const act = (data, caller = approver) => operations(running, caller.token, 'action', data);
  try {
    await writeFile(intakeFile, JSON.stringify([{ routeId, token: intakeToken }]), { mode: 0o600 });
    await writeFile(operatorFile, JSON.stringify([approver, dispatcher]), { mode: 0o600 });
    await boot();
    const offer = running.fixture.offer;
    expect(await act({
      type: 'connect', ...offer, policy: { ...offer.policy, routeId },
      intakeContract: { version: 1, fields: [
        { name: 'ticketId', type: 'string', required: true, maxBytes: 18 },
        { name: 'eventType', type: 'string', required: true, maxBytes: 23 },
      ] },
    }));
    expect(await send(server, JSON.stringify(event), { authorization: 'Bearer ' + intakeToken }), 403, 'SOURCE_NOT_AUTHORIZED');
    expect(await operations(running, flowToken, 'intake', {
      requestId: 'untrusted', subject: 'Synthetic', payload: { ticketId: caseId, eventType: 'salesforce.case.created' },
    }), 401);

    assert.deepEqual(expect(await send(server)), { accepted: true, duplicate: false });
    assert.deepEqual(expect(await send(server, JSON.stringify({ ...event, caseId: secondCaseId }))), { accepted: true, duplicate: false });
    expect(await act({ type: 'fixture-advance' }));
    assert.equal(running.fixture.receipts().length, 0);
    await close(server);
    server = undefined;
    await running.close();
    running = undefined;
    await boot();

    const retry = JSON.stringify({
      ...event, orgId: organizationId.toLowerCase(), recordTypeId: recordTypeId.toLowerCase(), caseId: caseId.toLowerCase(),
    });
    assert.deepEqual(expect(await send(server, retry)), { accepted: true, duplicate: true });
    const { snapshot } = expect(await act({ type: 'fixture-advance' }));
    const jobs = snapshot.jobs.filter((job) => job.routeId === routeId);
    assert.equal(jobs.length, 2);
    const selected = jobs.find(({ requestId }) => requestId === `salesforce:${organizationId}:${caseId}`);
    const other = jobs.find(({ requestId }) => requestId === `salesforce:${organizationId}:${secondCaseId}`);
    assert.equal(selected.status, 'held');
    assert.equal(other.status, 'held');
    const reviewId = snapshot.routes.find(({ id }) => id === routeId).review.id;
    expect(await act({ type: 'approve', routeId, reviewId, note: 'Reviewed the successor for the Salesforce route' }));
    const release = { type: 'release', routeId, jobIds: [selected.id] };
    expect(await act(release), 403, 'SECOND_OPERATOR_REQUIRED');
    assert.equal(running.fixture.receipts().length, 0);
    const delivered = expect(await act(release, dispatcher)).snapshot.jobs;
    assert.equal(delivered.find(({ id }) => id === selected.id).status, 'delivered');
    assert.equal(delivered.find(({ id }) => id === other.id).status, 'held');
    assert.deepEqual(running.fixture.receipts().map(({ requestId }) => requestId), [selected.requestId]);
    const { events } = expect(await operations(running, approver.token, 'audit?routeId=' + routeId));
    assert.equal(events.find(({ type }) => type === 'successor_approved').actor, 'operator:' + approver.id);
    assert.equal(events.find(({ type }) => type === 'job_delivered').actor, 'operator:' + dispatcher.id);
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

test('Salesforce authenticates before reading a bounded exact envelope and rejects wrong scope with the same response', async () => {
  let forwarded = 0;
  const server = await listen({ fetch: async () => { forwarded++; return new Response(null, { status: 201 }); } });
  try {
    const invalid = [
      ['{', { authorization: '' }, 403, 'SOURCE_NOT_AUTHORIZED'],
      ['{', { authorization: 'Bearer ' + randomBytes(32).toString('base64url') }, 403, 'SOURCE_NOT_AUTHORIZED'],
      [undefined, { authorization: `Bearer ${flowToken}, Bearer ${flowToken}` }, 403, 'SOURCE_NOT_AUTHORIZED'],
      [JSON.stringify({ ...event, orgId: '00D000000000002EAA' }), undefined, 403, 'SOURCE_NOT_AUTHORIZED'],
      [JSON.stringify({ ...event, recordTypeId: '012000000000002AAA' }), undefined, 403, 'SOURCE_NOT_AUTHORIZED'],
      ['{', undefined, 400, 'INVALID_JSON'],
      [Buffer.from([0xff]), undefined, 400, 'INVALID_JSON'],
      [' '.repeat(2049), undefined, 413, 'BODY_TOO_LARGE'],
      [undefined, { 'content-type': 'text/plain' }, 415, 'JSON_REQUIRED'],
      [undefined, { 'content-encoding': 'gzip' }, 415, 'JSON_REQUIRED'],
      [JSON.stringify({ ...event, schema: 'salesforce.other' }), undefined, 400, 'INVALID_CASE_CREATED'],
      [JSON.stringify({ ...event, caseId: caseId.slice(0, 15) }), undefined, 400, 'INVALID_CASE_CREATED'],
      [JSON.stringify({ ...event, caseId: '001000000000001AAA' }), undefined, 400, 'INVALID_CASE_CREATED'],
      [JSON.stringify({ ...event, description: 'private synthetic case description' }), undefined, 400, 'INVALID_CASE_CREATED'],
      [JSON.stringify([event]), undefined, 400, 'INVALID_CASE_CREATED'],
    ];
    for (const [body, headers, status, error] of invalid) expect(await send(server, body, headers), status, error);
    assert.equal(forwarded, 0);
  } finally { await close(server); }
});

test('Salesforce projects only ticket metadata and distinguishes Flow faults from queue acknowledgements', async () => {
  const outcomes = [503, 409, 422, 410, 201];
  const forwarded = [];
  const server = await listen({ fetch: async (url, options) => {
    assert.equal(options.headers.authorization, 'Bearer ' + fixtureIntakeToken);
    assert.equal(url.pathname, '/v1/operations/intake');
    forwarded.push(JSON.parse(options.body));
    return new Response(null, { status: outcomes.shift() });
  } });
  try {
    for (const [status, error] of [[503, 'OPERATIONS_UNAVAILABLE'], [422, 'EVENT_CONFLICT'],
      [422, 'CASE_OUTSIDE_DATA_SCOPE'], [410, 'ROUTE_CLOSED']]) expect(await send(server), status, error);
    assert.deepEqual(expect(await send(server)), { accepted: true, duplicate: false });
    assert.deepEqual(forwarded, Array.from({ length: 5 }, () => ({
      requestId: `salesforce:${organizationId}:${caseId}`,
      subject: `Salesforce Case ${caseId}`,
      payload: { ticketId: caseId, eventType: 'salesforce.case.created' },
    })));
  } finally { await close(server); }
});

test('Salesforce refuses a shared credential, invalid scope and plaintext external binding', async () => {
  await assert.rejects(listen({ operationsUrl: 'https://example.invalid' }), /loopback/);
  await assert.rejects(listen({ organizationId: 'wrong' }), /Salesforce organization ID/);
  await assert.rejects(listen({ recordTypeId: 'wrong' }), /Salesforce record type ID/);
  await assert.rejects(listen({ intakeToken: flowToken }), /distinct from the route intake token/);
  await assert.rejects(listen({ host: '0.0.0.0' }), /requires TLS/);
});
