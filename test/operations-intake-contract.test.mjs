import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { describeIntakeContract, matchesIntakeContract, parseIntakeContract } from '../dist/operations/intake-contract.js';
import { OperationsStore, listenZendeskWebhook, ZENDESK_TICKET_CREATED_PATH } from '../dist/index.js';
import { startDaleelOperations } from '../scripts/operations.mjs';

const ticketFields = [
  { name: 'ticketId', type: 'string', required: true },
  { name: 'eventType', type: 'string', required: true },
  { name: 'priority', type: 'number', required: false },
  { name: 'escalated', type: 'boolean', required: false },
];

test('an intake contract accepts only the specified metadata and scalar types', () => {
  const contract = parseIntakeContract({ version: 1, fields: ticketFields });
  const minimal = { ticketId: 'case-12', eventType: 'ticket.created' };
  assert(matchesIntakeContract(contract, minimal));
  assert(matchesIntakeContract(contract, { ...minimal, priority: 3, escalated: false }));
  for (const value of [
    { ...minimal, description: 'extra ticket details' }, { ...minimal, priority: '3' },
    { ...minimal, priority: Infinity }, { ...minimal, escalated: null }, { ...minimal, ticketId: 12 },
    { eventType: 'ticket.created' }, [minimal], null,
  ]) assert.equal(matchesIntakeContract(contract, value), false);
});

test('data contracts are bounded and require explicit distinct field entries', () => {
  for (const value of [
    { version: 2, fields: ticketFields }, { version: 1, fields: [] }, { version: 1, fields: [...ticketFields, ticketFields[0]] },
    { version: 1, fields: [{ name: 'customer details', type: 'object', required: true }] },
    { version: 1, fields: [{ name: 'ticketId', type: 'string' }] },
    { version: 1, fields: ticketFields, passthrough: true },
  ]) assert.throws(() => parseIntakeContract(value), /intake contract/);
});

test('canonical digest ignores field input order and explicit defaults while binding UTF-8 byte limits', () => {
  const first = { version: 1, fields: ticketFields };
  const second = { version: 1, fields: [...ticketFields].reverse().map((field) =>
    field.type === 'string' ? { maxBytes: 256, ...field } : field) };
  const descriptor = describeIntakeContract(first);
  assert.deepEqual(descriptor, describeIntakeContract(second));
  assert.deepEqual(descriptor.intakeContract.fields.map(({ name }) => name), ['escalated', 'eventType', 'priority', 'ticketId']);
  assert.equal(descriptor.intakeContractDigest, `sha256:${createHash('sha256')
    .update(JSON.stringify(descriptor.intakeContract), 'utf8').digest('hex')}`);
  const limited = { version: 1, fields: ticketFields.map((field) => field.name === 'ticketId' ? { ...field, maxBytes: 4 } : field) };
  assert.notEqual(descriptor.intakeContractDigest, describeIntakeContract(limited).intakeContractDigest);
  assert(matchesIntakeContract(parseIntakeContract(limited), { ticketId: '😀', eventType: 'ticket.created' }));
  assert(!matchesIntakeContract(parseIntakeContract(limited), { ticketId: '😀a', eventType: 'ticket.created' }));
  assert(matchesIntakeContract(descriptor.intakeContract, { ticketId: 'a'.repeat(256), eventType: 'ticket.created' }));
  assert(!matchesIntakeContract(descriptor.intakeContract, { ticketId: 'a'.repeat(257), eventType: 'ticket.created' }));
  for (const maxBytes of [0, 1025, 3.5, '4', undefined]) {
    assert.throws(() => parseIntakeContract({ version: 1, fields: [{ ...ticketFields[0], maxBytes }] }), /intake contract/);
  }
  assert.throws(() => parseIntakeContract({ version: 1, fields: [{ ...ticketFields[2], maxBytes: 4 }] }), /intake contract/);
});

test('the store validates the serialized payload and leaves rejected input out of the queue', () => {
  const routeId = 'serialized-contract';
  const store = new OperationsStore(':memory:', Buffer.alloc(32, 46));
  try {
    store.createRoute({
      name: 'Synthetic serialization scope', supplierToken: 'synthetic-private-connection-key',
      policy: {
        routeId, action: 'classify', origin: 'https://supplier.example', chainId: 'test', tokenId: '1', expiresAt: 10_000,
        enrollment: { checkpoint: { height: '1', hash: 'c'.repeat(64), timeMs: 1 }, owner: 'test-owner', keyHex: 'd'.repeat(64) },
      },
      intakeContract: { version: 1, fields: ticketFields },
    }, 'tester');
    const minimal = { ticketId: 'case-12', eventType: 'ticket.created' };
    assert.throws(() => store.enqueue({
      routeId, requestId: 'serialized-invalid', subject: 'Synthetic ticket',
      payload: { ...minimal, toJSON() { return { ...minimal, description: 'unapproved' }; } },
    }, 'tester'), { code: 'INTAKE_CONTRACT_MISMATCH' });
    assert.equal(store.listJobs().length, 0);
    assert.equal(store.listAudit().filter(({ type }) => type === 'job_queued').length, 0);
    const result = store.enqueue({
      routeId, requestId: 'serialized-valid', subject: 'Synthetic ticket',
      payload: { description: 'unapproved', toJSON() { return minimal; } },
    }, 'tester');
    const claim = store.claim(result.job.id, 'tester');
    assert.deepEqual(store.loadClaimPayload(claim.id, claim.claimId), minimal);
  } finally { store.close(); }
});

test('an Operations database from before intake contracts reopens with its untyped queued work intact', async () => {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-intake-contract-migration-'));
  const path = join(directory, 'operations.sqlite');
  const key = Buffer.alloc(32, 48);
  const routeId = 'legacy-connection';
  const ticket = { routeId, requestId: 'old-request', subject: 'Legacy job', payload: [{ detail: { current: true } }] };
  let store;
  try {
    store = new OperationsStore(path, key);
    store.createRoute({
      name: 'Legacy route', supplierToken: 'synthetic-private-connection-key',
      policy: {
        routeId, action: 'classify', origin: 'https://supplier.example', chainId: 'test', tokenId: '1', expiresAt: 10_000,
        enrollment: { checkpoint: { height: '1', hash: 'c'.repeat(64), timeMs: 1 }, owner: 'test-owner', keyHex: 'd'.repeat(64) },
      },
    }, 'tester');
    const original = store.enqueue(ticket, 'tester').job;
    store.close();
    store = undefined;
    const raw = new DatabaseSync(path);
    try {
      raw.exec('DROP TRIGGER ops_routes_immutable_intake_contract; ALTER TABLE ops_routes DROP COLUMN intake_contract;');
    } finally { raw.close(); }
    store = new OperationsStore(path, key);
    assert.equal(store.getRoute(routeId).intakeContract, undefined);
    assert.deepEqual(store.enqueue(ticket, 'tester'), { job: original, duplicate: true });
    assert.equal(store.enqueue({ ...ticket, requestId: 'another-legacy-job', payload: [true, { arbitrary: null }] }, 'tester').duplicate, false);
  } finally {
    try { store?.close(); }
    finally {
      assert.equal(dirname(resolve(directory)), root);
      await rm(directory, { recursive: true, force: true });
    }
  }
});

const zendeskScope = {
  version: 1,
  fields: [
    { name: 'ticketId', type: 'string', required: true, maxBytes: 20 },
    { name: 'eventType', type: 'string', required: true, maxBytes: 64 },
    { name: 'eventId', type: 'string', required: false, maxBytes: 96 },
    { name: 'eventTime', type: 'string', required: false, maxBytes: 40 },
    { name: 'status', type: 'string', required: false, maxBytes: 8 },
    { name: 'priority', type: 'string', required: false, maxBytes: 8 },
  ],
};

async function request(running, endpoint, token, data) {
  const response = await fetch(new URL(`/v1/operations/${endpoint}`, running.origin), {
    headers: { authorization: `Bearer ${token}`, ...(data && { 'content-type': 'application/json' }) },
    ...(data && { method: 'POST', body: JSON.stringify(data) }),
    signal: AbortSignal.timeout(10_000),
  });
  return { status: response.status, body: await response.json() };
}

function expect(result, status, code) {
  assert.equal(result.status, status, JSON.stringify(result.body));
  if (code) assert.equal(result.body.error, code);
  return result.body;
}

test('a contracted route accepts only reviewed ticket metadata through intake and operator paths across a handover', async () => {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-typed-intake-'));
  const routeId = 'zendesk-contracted';
  const typedToken = 'synthetic-typed-route-only-intake-credential';
  const legacyToken = 'synthetic-legacy-route-only-intake-credential';
  const intakeFile = join(directory, 'intake.json');
  const state = join(directory, 'state');
  let running;
  try {
    await writeFile(intakeFile, JSON.stringify([{ routeId, token: typedToken }, { routeId: 'support-triage', token: legacyToken }]));
    const start = () => startDaleelOperations({ directory: state, port: 0, env: { DALEEL_OPERATIONS_INTAKE_FILE: intakeFile } });
    running = await start();
    const action = (data) => request(running, 'action', running.operatorToken, data);
    const intake = (data, token = typedToken) => request(running, 'intake', token, data);
    const read = (endpoint) => request(running, endpoint, running.operatorToken);
    const offer = running.fixture.offer;
    const connect = {
      type: 'connect', name: 'Zendesk metadata route', supplierToken: offer.supplierToken,
      policy: { ...offer.policy, routeId }, intakeContract: zendeskScope,
    };
    expect(await action({ ...connect, policy: { ...connect.policy, intakeContract: zendeskScope } }), 400, 'INVALID_CONNECTION');
    expect(await action({ ...connect, intakeContract: { ...zendeskScope, version: 2 } }), 400, 'INVALID_INTAKE_CONTRACT');
    const connected = expect(await action(connect), 200).snapshot.routes.find(({ id }) => id === routeId);
    const descriptor = describeIntakeContract(zendeskScope);
    assert.deepEqual(connected.intakeContract, descriptor.intakeContract);
    assert.equal(connected.intakeContractDigest, descriptor.intakeContractDigest);
    assert.equal(connected.review.intakeContractDigest, descriptor.intakeContractDigest);
    assert.equal(connected.policy.intakeContract, undefined);
    expect(await action({ ...connect, intakeContract: { version: 1, fields: zendeskScope.fields.slice(0, 2) } }), 409, 'ROUTE_EXISTS');

    const trigger = {
      requestId: 'zendesk-trigger:1234:5158', subject: 'Zendesk ticket #5158',
      payload: { ticketId: '5158', eventType: 'zen:event-type:ticket.created' },
    };
    const native = {
      requestId: 'zendesk:1234:event-1', subject: 'Zendesk ticket #5159',
      payload: {
        ticketId: '5159', eventType: 'zen:event-type:ticket.created', eventId: 'event-1',
        eventTime: '2026-12-08T11:14:56.832903822Z', status: 'OPEN', priority: 'URGENT',
      },
    };
    const unexpected = {
      ...trigger, requestId: 'unadmitted', payload: { ...trigger.payload, description: 'synthetic undisclosed customer data' },
    };
    const rejected = expect(await intake(unexpected), 422, 'INTAKE_CONTRACT_MISMATCH');
    assert.doesNotMatch(JSON.stringify(rejected), /description|undisclosed|unadmitted/);
    expect(await action({ type: 'enqueue', routeId, ...unexpected }), 422, 'INTAKE_CONTRACT_MISMATCH');
    expect(await intake({ ...trigger, payload: { eventType: trigger.payload.eventType } }), 422, 'INTAKE_CONTRACT_MISMATCH');
    expect(await intake({ ...trigger, payload: { ...trigger.payload, ticketId: 5158 } }), 422, 'INTAKE_CONTRACT_MISMATCH');
    expect(await intake({ ...trigger, payload: { ...trigger.payload, ticketId: 'é'.repeat(11) } }), 422, 'INTAKE_CONTRACT_MISMATCH');
    const { id: triggerJob } = expect(await intake(trigger), 201);
    const signingSecret = 'synthetic-zendesk-intake-contract-signing-key';
    const webhook = await listenZendeskWebhook({
      operationsUrl: running.origin, intakeToken: typedToken, signingSecret, accountId: '1234', port: 0,
    });
    try {
      const raw = JSON.stringify({
        type: native.payload.eventType, account_id: 1234, id: native.payload.eventId, time: native.payload.eventTime,
        subject: 'zen:ticket:5159',
        detail: { id: '5159', priority: 'URGENT', status: 'OPEN', description: 'Ignored private source text' },
      });
      const timestamp = new Date().toISOString();
      const result = await fetch(`http://127.0.0.1:${webhook.address().port}${ZENDESK_TICKET_CREATED_PATH}`, {
        method: 'POST', body: raw, signal: AbortSignal.timeout(5000),
        headers: {
          'content-type': 'application/json',
          'x-zendesk-webhook-signature-timestamp': timestamp,
          'x-zendesk-webhook-signature': createHmac('sha256', signingSecret).update(timestamp).update(raw).digest('base64'),
        },
      });
      assert.equal(result.status, 202);
      assert.deepEqual(await result.json(), { accepted: true, duplicate: false });
    } finally { await new Promise((done, fail) => webhook.close((error) => error ? fail(error) : done())); }
    const { id: nativeJob } = expect(await intake(native), 200);
    expect(await intake({ ...trigger, payload: { eventType: trigger.payload.eventType, ticketId: '5158' } }), 200);
    expect(await intake({ ...unexpected, requestId: trigger.requestId }), 409, 'REQUEST_CONFLICT');
    expect(await intake({ ...unexpected, payload: [{ legacy: { detail: 'Pre-contract data' } }] }, legacyToken), 201);
    const jobs = expect(await read(`queue?routeId=${routeId}`), 200).jobs;
    assert.deepEqual(new Set(jobs.map(({ id }) => id)), new Set([triggerJob, nativeJob]));

    expect(await action({ type: 'fixture-advance' }), 200);
    const rebound = expect(await action({ type: 'fixture-advance' }), 200).snapshot.routes.find(({ id }) => id === routeId);
    assert.equal(rebound.review.intakeContractDigest, descriptor.intakeContractDigest);
    assert.notEqual(rebound.review.id, connected.review.id);
    expect(await action({ type: 'approve', routeId, reviewId: rebound.review.id, note: 'Reviewed successor and stored scope' }), 200);
    expect(await action({ type: 'release', routeId, jobIds: [triggerJob] }), 200);
    assert.equal(running.fixture.receipts().length, 1);
    const { events } = expect(await read(`audit?routeId=${routeId}`), 200);
    assert.equal(events.find(({ type }) => type === 'successor_approved').intakeContractDigest, descriptor.intakeContractDigest);
    assert.equal(events.filter(({ type }) => type === 'job_queued').length, 2);

    await running.close();
    const database = new DatabaseSync(join(state, 'operations.sqlite'));
    try {
      assert.throws(() => database.prepare('UPDATE ops_routes SET intake_contract = NULL WHERE id = ?').run(routeId), /new route ID/);
    } finally { database.close(); }
    running = await start();
    const reopened = expect(await read('snapshot'), 200).routes.find(({ id }) => id === routeId);
    assert.deepEqual(reopened.intakeContract, descriptor.intakeContract);
    assert.equal(reopened.intakeContractDigest, descriptor.intakeContractDigest);
    expect(await intake(unexpected), 422, 'INTAKE_CONTRACT_MISMATCH');
    expect(await action({ type: 'drain-route', routeId, note: 'Stop further intake' }), 200);
    expect(await intake(unexpected), 410, 'ROUTE_DRAINING');
    assert.deepEqual(expect(await intake(trigger), 200), { id: triggerJob, status: 'delivered', duplicate: true });
  } finally {
    try { await running?.close(); }
    finally {
      assert.equal(dirname(resolve(directory)), root);
      await rm(directory, { recursive: true, force: true });
    }
  }
});
