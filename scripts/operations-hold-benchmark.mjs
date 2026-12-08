import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { availableParallelism, cpus, platform, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import {
  DaleelOperations, DIXA_TAG_ADDED_PATH, INTERCOM_TICKET_CREATED_PATH, listenDixaWebhook,
  listenIntercomWebhook, listenOperationsHttp, OperationsStore, SqliteGateStore,
} from '@malawadd/daleel';

const heldRoute = 'benchmark-paused';
const independentRoute = 'benchmark-independent';
const syntheticOrigin = 'https://supplier.invalid';
const secret = () => randomBytes(32).toString('base64url');
const rounded = (value) => Number(value.toFixed(2));
const baseUrl = (server) => `http://127.0.0.1:${server.address().port}`;
const closeServer = (server) => new Promise((resolve, reject) =>
  server.close((error) => error ? reject(error) : resolve()));

async function request(url, { token, raw, headers = {}, timeout = 10_000 } = {}) {
  const began = performance.now();
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(url, {
      agent: false, method: raw === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(timeout),
      headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers },
    }, async (response) => {
      try {
        const chunks = [];
        for await (const part of response) chunks.push(part);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve({ status: response.statusCode, body, ms: rounded(performance.now() - began) });
      } catch (error) { reject(error); }
    });
    outgoing.once('error', reject);
    outgoing.end(raw);
  });
}

function waitForMessage(child, type, timeoutMs) {
  const signal = AbortSignal.timeout(timeoutMs);
  return new Promise((resolve, reject) => {
    const onMessage = (message) => {
      if (message.type === type) finish(undefined, message);
    };
    const onExit = (code) => finish(new Error(`Operations exited before ${type} (code ${code}).`));
    const onError = (error) => finish(error);
    const onTimeout = () => finish(new Error(`Timed out waiting for Operations ${type}.`));
    const finish = (error, message) => {
      child.off('message', onMessage);
      child.off('exit', onExit);
      child.off('error', onError);
      signal.removeEventListener('abort', onTimeout);
      if (error) reject(error);
      else resolve(message);
    };
    child.on('message', onMessage);
    child.once('exit', onExit);
    child.once('error', onError);
    signal.addEventListener('abort', onTimeout, { once: true });
  });
}

class MeasuredStore extends OperationsStore {
  startedAt;
  materialization;

  holdQueuedChunk(routeId, guard, result, actor, limit) {
    if (routeId !== heldRoute || this.materialization) {
      return super.holdQueuedChunk(routeId, guard, result, actor, limit);
    }
    if (this.startedAt === undefined) {
      this.startedAt = performance.now();
      this.chunks = 0;
      this.slowestChunkMs = 0;
      process.send({ type: 'hold-started' });
    }
    const began = performance.now();
    const changed = super.holdQueuedChunk(routeId, guard, result, actor, limit);
    this.chunks++;
    this.slowestChunkMs = Math.max(this.slowestChunkMs, performance.now() - began);
    if (changed !== undefined && changed < limit) {
      this.materialization = {
        ms: rounded(performance.now() - this.startedAt),
        chunks: this.chunks,
        slowestChunkMs: rounded(this.slowestChunkMs),
      };
    }
    return changed;
  }
}

async function operationWorker() {
  const [{ directory, key, operators, intake }] = await once(process, 'message');
  const store = new MeasuredStore(join(directory, 'operations.sqlite'), Buffer.from(key, 'hex'));
  const gateStore = new SqliteGateStore(join(directory, 'authorization.sqlite'));
  let service;
  let server;
  try {
    service = new DaleelOperations({
      mode: 'testnet', tenantId: 'hold-benchmark', store, gateStore, allowedSupplierOrigins: [syntheticOrigin],
      chain: { async read() { throw new Error('The local benchmark does not read a chain.'); } },
    });
    server = await listenOperationsHttp({ service, operators, intake, port: 0 });
    process.send({ type: 'ready', origin: baseUrl(server) });

    for (;;) {
      const [message] = await once(process, 'message');
      if (message.type === 'finish') break;
      assert.equal(message.type, 'drain');
      await service.resumeHeldQueues('benchmark-monitor');
      assert.ok(store.materialization, 'The paused route did not finish marking its backlog.');
      process.send({ type: 'drained', ...store.materialization });
    }
  } finally {
    await service?.stopHeldQueues();
    try { if (server) await closeServer(server); }
    finally {
      gateStore.close();
      store.close();
    }
    process.disconnect();
  }
}

function seed(directory, key, jobs) {
  const store = new OperationsStore(join(directory, 'operations.sqlite'), key);
  const startedAt = performance.now();
  const timeMs = Date.now() - 1000;
  const checkpoint = { height: '1', hash: 'a'.repeat(64), timeMs };
  try {
    for (const [index, routeId] of [heldRoute, independentRoute].entries()) {
      store.createRoute({ name: routeId, supplierToken: secret(), policy: {
        routeId, action: 'classify', origin: syntheticOrigin, chainId: 'ccd:benchmark', tokenId: String(index + 1),
        enrollment: { owner: 'benchmark-owner', keyHex: 'b'.repeat(64), checkpoint }, expiresAt: timeMs + 3_600_000,
      } }, 'benchmark');
    }
    for (let index = 1; index <= jobs; index++) {
      store.enqueue({ routeId: heldRoute, requestId: 'seed-' + index, subject: 'Synthetic support case',
        payload: { ticketId: String(index), eventType: 'ticket.created' } }, 'benchmark');
      if (index % 10_000 === 0) console.error(`Seeded ${index} durable synthetic jobs`);
    }
    return rounded(performance.now() - startedAt);
  } finally { store.close(); }
}

function intercomDelivery(listener, appId, clientSecret, ticketTypeId, sequence) {
  const eventId = 'benchmark-notification-' + sequence;
  const raw = JSON.stringify({
    type: 'notification_event', app_id: appId, id: eventId, topic: 'ticket.created', created_at: Math.floor(Date.now() / 1000),
    data: { type: 'notification_event_data', item: { type: 'ticket', id: 'ticket-' + sequence,
      ticket_type: { type: 'ticket_type', id: ticketTypeId } } },
  });
  const signature = createHmac('sha1', clientSecret).update(raw).digest('hex');
  return request(baseUrl(listener) + INTERCOM_TICKET_CREATED_PATH, {
    raw, headers: { 'content-type': 'application/json', 'x-hub-signature': 'sha1=' + signature }, timeout: 7000,
  });
}

function dixaDelivery(listener, config, eventId, conversationId) {
  const timestamp = String(Date.now());
  const raw = JSON.stringify({
    event_id: eventId, event_fqn: 'CONVERSATION_TAG_ADDED', event_version: '1', event_timestamp: new Date(Number(timestamp)).toISOString(),
    organization: { id: config.organizationId }, data: { tag: config.tag, conversation: { csid: conversationId } },
  });
  const signature = createHmac('sha256', Buffer.from(config.signingSecret, 'hex')).update(timestamp + '.').update(raw).digest('hex');
  return request(baseUrl(listener) + DIXA_TAG_ADDED_PATH, {
    raw, headers: { 'content-type': 'application/json', 'x-dixa-signature': `t=${timestamp},v1=${signature}`,
      'x-dixa-subscription-id': config.subscriptionId }, timeout: 7000,
  });
}

async function probe(deliver, index) {
  await delay(index * 25);
  const began = performance.now();
  try { return await deliver(); }
  catch { return { status: 'transport-error', ms: rounded(performance.now() - began) }; }
}

function verifyReopened(directory, key, jobs, requests) {
  const path = join(directory, 'operations.sqlite');
  const store = new OperationsStore(path, key);
  let ledger;
  try {
    const fleet = store.fleet().routes;
    const held = fleet.find(({ routeId }) => routeId === heldRoute).counts;
    const independent = fleet.find(({ routeId }) => routeId === independentRoute).counts;
    assert.equal(store.getRoute(heldRoute).paused, true);
    assert.equal(held.queued, 0);
    assert.equal(held.held, jobs + 1 + requests.intercom.length);
    assert.equal(independent.queued, requests.dixa.length);

    ledger = new DatabaseSync(path, { readOnly: true });
    const auditCounts = ledger.prepare(`
      SELECT COUNT(*) AS count, COUNT(DISTINCT event.job_id) AS uniqueJobs, MIN(length(event.details)) AS minimumEnvelopeBytes
      FROM ops_audit AS event JOIN ops_jobs AS job ON job.id = event.job_id AND job.route_id = event.route_id
      WHERE event.route_id = ? AND event.kind = ? AND job.status = ?
    `);
    const heldAudit = auditCounts.get(heldRoute, 'job_held', 'held');
    assert.equal(heldAudit.count, held.held);
    assert.equal(heldAudit.uniqueJobs, held.held);
    assert.ok(heldAudit.minimumEnvelopeBytes > 28);
    const independentAudit = auditCounts.get(independentRoute, 'job_queued', 'queued');
    assert.equal(independentAudit.count, independent.queued);
    assert.equal(independentAudit.uniqueJobs, independent.queued);
    assert.ok(independentAudit.minimumEnvelopeBytes > 28);
    const sample = store.auditPage({ routeId: heldRoute, limit: 10 }).events.find(({ type }) => type === 'job_held');
    assert.equal(store.getJob(sample.jobId).result.evidenceId, sample.evidenceId);

    const byRequest = ledger.prepare('SELECT status FROM ops_jobs WHERE route_id = ? AND request_id = ?');
    for (const requestId of requests.intercom) assert.deepEqual(byRequest.all(heldRoute, requestId).map(({ status }) => status), ['held']);
    for (const requestId of requests.dixa) assert.deepEqual(byRequest.all(independentRoute, requestId).map(({ status }) => status), ['queued']);
    return { pausedRouteHeld: held.held, pausedRouteQueued: held.queued, independentRouteQueued: independent.queued,
      heldAuditEvents: heldAudit.count, uniqueHeldAuditJobs: heldAudit.uniqueJobs, independentQueuedAuditEvents: independentAudit.count };
  } finally {
    try { ledger?.close(); }
    finally { store.close(); }
  }
}

async function benchmark(full) {
  const root = await realpath(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-hold-benchmark-'));
  const key = randomBytes(32);
  const jobs = full ? 100_000 : 512;
  const burst = full ? 8 : 4;
  const operators = [{ id: 'benchmark-admin', role: 'admin', token: secret() },
    { id: 'benchmark-observer', role: 'observer', token: secret() }];
  const intake = [heldRoute, independentRoute].map((routeId) => ({ routeId, token: secret() }));
  let worker;
  let intercom;
  let dixa;
  try {
    const seedMs = seed(directory, key, jobs);
    worker = fork(new URL(import.meta.url), ['--operations-worker'], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    const ready = waitForMessage(worker, 'ready', 60_000);
    worker.send({ directory, key: key.toString('hex'), operators, intake });
    const { origin } = await ready;
    const appId = 'benchmark-app';
    const clientSecret = secret();
    const ticketTypeId = 'benchmark-ticket';
    const dixaConfig = { signingSecret: randomBytes(32).toString('hex'), organizationId: randomUUID(),
      subscriptionId: randomUUID(), tag: 'supplier-classification' };
    intercom = await listenIntercomWebhook({ operationsUrl: origin, intakeToken: intake[0].token, appId, clientSecret, ticketTypeId, port: 0 });
    dixa = await listenDixaWebhook({ operationsUrl: origin, intakeToken: intake[1].token, ...dixaConfig, port: 0 });
    const intercomSend = (sequence) => intercomDelivery(intercom, appId, clientSecret, ticketTypeId, sequence);
    assert.equal((await intercomSend('warmup')).status, 202);
    const dixaEvents = Array.from({ length: burst }, () => ({ eventId: randomUUID(), conversationId: randomUUID() }));
    const dixaSend = (index) => dixaDelivery(dixa, dixaConfig, dixaEvents[index].eventId, dixaEvents[index].conversationId);
    const started = waitForMessage(worker, 'hold-started', 60_000);
    const operation = request(origin + '/v1/operations/action?summary=compact', {
      token: operators[0].token, raw: JSON.stringify({ type: 'pause', routeId: heldRoute, paused: true, note: 'Synthetic benchmark pause' }),
      headers: { 'content-type': 'application/json' }, timeout: 60_000,
    });
    const [pause, workload] = await Promise.all([operation, started.then(() => Promise.all([
      Promise.all(Array.from({ length: burst }, (_, index) => probe(() => intercomSend(index), index))),
      Promise.all(Array.from({ length: burst }, (_, index) => probe(() => dixaSend(index), index))),
      request(origin + '/v1/operations/fleet', { token: operators[1].token, timeout: 60_000 }),
    ]))]);
    const [intercomFirst, dixaFirst, fleet] = workload;
    assert.equal(pause.status, 200);
    assert.equal(fleet.status, 200);
    const drained = waitForMessage(worker, 'drained', full ? 15 * 60_000 : 60_000);
    worker.send({ type: 'drain' });
    const materialization = await drained;

    const intercomReplays = [];
    const dixaReplays = [];
    for (let index = 0; index < burst; index++) {
      const fromIntercom = await intercomSend(index);
      const fromDixa = await dixaSend(index);
      assert.ok([200, 202].includes(fromIntercom.status) && fromIntercom.body.accepted);
      assert.equal(fromDixa.status, 200);
      assert.equal(fromDixa.body.accepted, true);
      if (intercomFirst[index].status === 202) assert.equal(fromIntercom.body.duplicate, true);
      if (dixaFirst[index].status === 200) assert.equal(fromDixa.body.duplicate, true);
      intercomReplays.push(fromIntercom.body.duplicate);
      dixaReplays.push(fromDixa.body.duplicate);
    }
    const exited = once(worker, 'exit', { signal: AbortSignal.timeout(30_000) });
    worker.send({ type: 'finish' });
    assert.deepEqual(await exited, [0, null]);
    const ids = {
      intercom: Array.from({ length: burst }, (_, index) =>
        'intercom:' + createHash('sha256').update(JSON.stringify([appId, 'benchmark-notification-' + index])).digest('hex')),
      dixa: dixaEvents.map(({ eventId }) => 'dixa:' + createHash('sha256').update(dixaConfig.organizationId + ':' + eventId).digest('hex')),
    };
    const durable = verifyReopened(directory, key, jobs, ids);
    const samples = (results) => results.map(({ status, ms }) => ({ status, ms }));
    return {
      environment: { node: process.version, sqlite: process.versions.sqlite, os: platform(),
        logicalCpus: availableParallelism(), cpu: cpus()[0]?.model },
      mode: full ? 'full' : 'quick', seededJobs: jobs, seedMs, eventsPerSource: burst,
      pause: { ms: pause.ms, hold: pause.body.snapshot.routes.find(({ id }) => id === heldRoute).queueHold },
      fleetMs: fleet.ms, materialization: { ms: materialization.ms, chunks: materialization.chunks, slowestChunkMs: materialization.slowestChunkMs },
      intercom: { firstAttempts: samples(intercomFirst), replayDuplicates: intercomReplays },
      dixa: { firstAttempts: samples(dixaFirst), replayDuplicates: dixaReplays }, durable,
    };
  } finally {
    key.fill(0);
    try {
      if (worker && worker.exitCode === null && worker.signalCode === null) {
        const stopped = once(worker, 'exit');
        worker.kill();
        await stopped;
      }
      await Promise.all([intercom, dixa].filter(Boolean).map(closeServer));
    } finally {
      const target = await realpath(directory);
      if (dirname(target) === root && basename(target).startsWith('daleel-hold-benchmark-')) await rm(target, { recursive: true, force: true });
    }
  }
}

if (process.argv[2] === '--operations-worker' && process.send) {
  await operationWorker();
} else {
  const { values } = parseArgs({ options: { quick: { type: 'boolean' }, full: { type: 'boolean' }, help: { type: 'boolean' } } });
  if (values.help) console.log('Usage: node scripts/operations-hold-benchmark.mjs [--quick | --full]');
  else {
    if (values.quick && values.full) throw new Error('Choose either --quick or --full.');
    console.log(JSON.stringify(await benchmark(values.full === true), null, 2));
  }
}
