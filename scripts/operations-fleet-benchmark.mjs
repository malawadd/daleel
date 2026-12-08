import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { availableParallelism, cpus, platform, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { DaleelOperations, OperationsStore, SqliteGateStore, listenOperationsHttp } from '@malawadd/daleel';

const { values } = parseArgs({ options: { quick: { type: 'boolean' }, burst: { type: 'boolean' }, help: { type: 'boolean' } } });
if (values.help) {
  console.log('Usage: node scripts/operations-fleet-benchmark.mjs [--quick] [--burst]');
  process.exit(0);
}
const scale = values.quick ? 100 : 1;
const soloSamples = values.quick ? 10 : 100;
const wavesPerScenario = values.quick ? 6 : 60;
const archivedJobs = 500 / scale;
const routeIds = ['routes-01-hot', ...Array.from({ length: 7 }, (_, i) => 'routes-0' + (i + 2))];
const jobsPerActiveRoute = [45_000, 12_000, 11_000, 9_000, 7_500, 7_000, 4_500, 3_500].map((count) => count / scale);
const seededJobs = jobsPerActiveRoute.reduce((total, count) => total + count, archivedJobs);
const archive = 'routes-09-archive';
const empty = 'routes-10-empty';
const operators = Array.from({ length: 100 }, (_, index) => ({
  id: 'operator-' + index.toString().padStart(3, '0'),
  role: index === 1 ? 'admin' : index === 2 ? 'reviewer' : index === 3 ? 'dispatcher' : 'observer',
  token: randomBytes(32).toString('base64url'),
}));
const intake = routeIds.map((routeId) => ({ routeId, token: randomBytes(32).toString('base64url') }));
const scope = {
  version: 1,
  fields: ['ticketId', 'eventType', 'eventId', 'status', 'priority', 'eventTime'].map((name) => ({
    name, type: 'string', required: name === 'ticketId' || name === 'eventType', maxBytes: 96,
  })),
};
const newJob = (sequence) => ({
  requestId: 'benchmark-ticket-' + sequence,
  subject: 'Synthetic support request ' + sequence,
  payload: { ticketId: String(sequence), eventType: 'ticket.created', eventId: 'synthetic-' + sequence, status: 'OPEN', priority: 'NORMAL' },
});
const checkpoint = { height: '1', hash: 'a'.repeat(64), timeMs: Date.now() - 1000 };
const supplierToken = randomBytes(32).toString('base64url');
const roleToken = (index) => operators[index].token;
const unknownToken = randomBytes(32).toString('base64url');
let store;
let gateStore;
let server;
let sequence = 0;

function metric(values) {
  const ordered = [...values].sort((a, b) => a.ms - b.ms);
  const p = (percent) => Number(ordered[Math.ceil(percent * ordered.length) - 1].ms.toFixed(2));
  const meanBodyBytes = Math.round(ordered.reduce((sum, value) => sum + value.bytes, 0) / ordered.length);
  return { n: ordered.length, p50Ms: p(0.50), p95Ms: p(0.95), p99Ms: p(0.99), meanBodyBytes };
}

function summarize(storage) {
  return Object.fromEntries(Object.entries(storage).map(([name, values]) => [name, metric(values)]));
}

function seedDataset() {
  for (const [index, routeId] of [...routeIds, archive, empty].entries()) {
    store.createRoute({ name: 'Synthetic supplier ' + routeId, supplierToken, intakeContract: scope, policy: {
      routeId, action: 'classify', origin: 'https://supplier.invalid', chainId: 'ccd:benchmark', tokenId: String(index + 1),
      enrollment: { owner: 'synthetic-owner', checkpoint, keyHex: 'b'.repeat(64) }, expiresAt: checkpoint.timeMs + 3600000,
    } }, 'benchmark');
  }
  const uncertain = [];
  for (const [index, routeId] of routeIds.entries()) {
    const count = jobsPerActiveRoute[index];
    for (let n = 1; n <= count; n++) {
      const job = store.enqueue({ routeId, ...newJob(sequence++) }, 'benchmark').job;
      if (index === 0 && n > count - 20) uncertain.push(job.id);
      if (n === Math.floor(count * 0.6)) store.holdQueued(routeId, {
        status: 'held', evidenceId: 'simulated-authority-hold', reason: 'OWNER_CHANGED', checkpoint,
      }, 'benchmark');
      if (sequence % 20_000 === 0) console.error(`Seeded ${sequence} durable jobs`);
    }
  }
  for (let i = 0; i < archivedJobs; i++) {
    const job = store.enqueue({ routeId: archive, ...newJob(sequence++) }, 'benchmark').job;
    store.resolve(job.id, 'closed', 'benchmark', 'Synthetic terminal archive fixture');
  }
  store.setRouteLifecycle(archive, 1, 'draining', 'benchmark', 'Stop archive intake');
  store.setRouteLifecycle(archive, 2, 'retired', 'benchmark', 'Completed synthetic offboarding');
  for (const id of uncertain) {
    const claim = store.claim(id, 'benchmark');
    store.settle(id, claim.claimId, { status: 'uncertain', reason: 'RELEASE_INTERRUPTED', evidenceId: 'simulated-uncertain' }, 'benchmark');
  }
}

const root = resolve(tmpdir());
const directory = await mkdtemp(join(root, 'daleel-fleet-benchmark-'));
const key = randomBytes(32);
const path = join(directory, 'queue.sqlite');
try {
  store = new OperationsStore(path, key);
  gateStore = new SqliteGateStore(join(directory, 'gate.sqlite'));
  const seedStart = performance.now();
  seedDataset();
  assert.equal(sequence, seededJobs);
  const seededMs = Math.round(performance.now() - seedStart);
  const service = new DaleelOperations({ mode: 'testnet', tenantId: 'benchmark', store, gateStore, allowedSupplierOrigins: [],
    chain: { async read() { throw new Error('No remote or chain I/O is permitted for this benchmark'); } },
  });
  server = await listenOperationsHttp({ service, operators, intake, port: 0 });
  const origin = 'http://127.0.0.1:' + server.address().port + '/v1/operations/';
  async function request(path, token, data, expected = 200) {
    const start = performance.now();
    const response = await fetch(origin + path, {
      headers: { authorization: 'Bearer ' + token, ...(data !== undefined && { 'content-type': 'application/json' }) },
      ...(data !== undefined && { method: 'POST', body: JSON.stringify(data) }),
      signal: AbortSignal.timeout(10000),
    });
    const body = Buffer.from(await response.arrayBuffer());
    const parsed = JSON.parse(body);
    assert.equal(response.status, expected);
    return { ms: performance.now() - start, bytes: body.byteLength, parsed };
  }
  const queue = (route, status = 'held') => 'queue?routeId=' + route + '&status=' + status + '&limit=30';
  const soloCases = {
    legacySnapshot: () => request('snapshot', roleToken(99)),
    fleet: () => request('fleet', roleToken(99)),
    compact: () => request('snapshot?summary=compact', roleToken(99)),
    hotHeld: () => request(queue(routeIds[0]), roleToken(99)),
    hotUncertain: () => request(queue(routeIds[0], 'uncertain'), roleToken(99)),
    coldHeld: () => request(queue(routeIds[7]), roleToken(99)),
    operatorFirst: () => request('operator', roleToken(0)),
    operatorLast: () => request('operator', roleToken(99)),
    operatorUnknown: () => request('operator', unknownToken, undefined, 401),
  };
  {
    const fleet = (await soloCases.fleet()).parsed;
    assert.equal(fleet.routes.length, 10);
    assert.equal(fleet.routes.find(({ routeId }) => routeId === archive).counts.closed, archivedJobs);
    assert.equal(fleet.routes.find(({ routeId }) => routeId === empty).oldestOpenAt, null);
    assert.equal(fleet.routes.find(({ routeId }) => routeId === routeIds[0]).counts.uncertain, 20);
    assert.equal((await soloCases.operatorLast()).parsed.id, operators[99].id);
    const denied = await request('fleet', intake[0].token, undefined, 401);
    assert.equal(denied.parsed.error, 'UNAUTHORIZED');
  }
  const entries = Object.entries(soloCases);
  const solo = Object.fromEntries(entries.map(([name]) => [name, []]));
  for (let i = -8; i < soloSamples; i++) {
    for (let j = 0; j < entries.length; j++) {
      const [name, work] = entries[(i + j + 8) % entries.length];
      const sample = await work();
      if (i >= 0) solo[name].push(sample);
    }
  }

  async function wave(mixed, samples) {
    const result = { view: [], wave: [], compact: [], operator: [], hotHeld: [], otherHeld: [], fleet: [], intake: [] };
    for (let i = -4; i < samples; i++) {
      const waveStart = performance.now();
      let waveBytes = 0;
      const collect = (bucket, sample) => {
        waveBytes += sample.bytes;
        if (i >= 0) result[bucket].push(sample);
        return sample.bytes;
      };
      const liveViews = routeIds.map(async (routeId, index) => {
        const time = performance.now();
        const bearer = roleToken(70 + index);
        const overview = mixed && index % 2 === 1;
        const first = await Promise.all([
          request('snapshot?summary=compact', bearer).then((sample) => collect('compact', sample)),
          request('operator', bearer).then((sample) => collect('operator', sample)),
          ...(overview ? [request('fleet', bearer).then((sample) => collect('fleet', sample))] : []),
        ]);
        const queueBytes = overview ? 0 :
          collect(index === 0 ? 'hotHeld' : 'otherHeld', await request(queue(routeId), bearer));
        if (i >= 0) result.view.push({ ms: performance.now() - time, bytes: first.reduce((sum, bytes) => sum + bytes, queueBytes) });
      });
      const writes = intake.map(({ token }) =>
        request('intake', token, newJob(sequence++), 201).then((sample) => collect('intake', sample)));
      await Promise.all([...liveViews, ...writes]);
      if (i >= 0) result.wave.push({ ms: performance.now() - waveStart, bytes: waveBytes });
    }
    const fleet = (await soloCases.fleet()).parsed;
    assert.equal(fleet.routes.flatMap(({ counts }) => Object.values(counts)).reduce((a, b) => a + b, 0), sequence);
    return summarize(Object.fromEntries(Object.entries(result).filter(([, values]) => values.length)));
  }

  const queueWaves = await wave(false, wavesPerScenario);
  const overviewWaves = await wave(true, wavesPerScenario);
  let intakeBurst;
  if (values.burst) {
    const serial = [];
    for (let i = -8; i < 100; i++) {
      const result = await request('intake', intake[0].token, newJob(sequence++), 201);
      if (i >= 0) serial.push(result);
    }
    const concurrentIntake = [];
    const fleetDuringIntake = [];
    const bursts = [];
    const writesPerBurst = 16;
    for (let i = -8; i < 60; i++) {
      const began = performance.now();
      const writes = Array.from({ length: writesPerBurst }, (_, index) =>
        request('intake', intake[index % intake.length].token, newJob(sequence++), 201));
      const [accepted, fleet] = await Promise.all([Promise.all(writes), soloCases.fleet()]);
      if (i < 0) continue;
      concurrentIntake.push(...accepted);
      fleetDuringIntake.push(fleet);
      bursts.push({ ms: performance.now() - began, bytes: accepted.reduce((sum, write) => sum + write.bytes, fleet.bytes) });
    }
    const finalFleet = (await soloCases.fleet()).parsed;
    assert.equal(finalFleet.routes.flatMap(({ counts }) => Object.values(counts)).reduce((a, b) => a + b, 0), sequence);
    intakeBurst = {
      writesPerBurst, ...summarize({ serial, concurrentIntake, fleetDuringIntake, bursts }),
    };
  }

  console.log(JSON.stringify({
    environment: { node: process.version, sqlite: process.versions.sqlite, os: platform(),
      logicalCpus: availableParallelism(), cpu: cpus()[0]?.model, storage: 'local-disk-wal', transport: 'loopback-http' },
    dataset: { seededJobs, jobsPerActiveRoute, archivedJobs, namedOperators: operators.length,
      seededMs, intakeJobsAdded: sequence - seededJobs, databaseBytes: (await stat(path)).size,
      walBytes: (await stat(path + '-wal')).size },
    workload: { soloSamples, soloWarmups: 8, wavesPerScenario, warmupWavesPerScenario: 4,
      viewsPerWave: routeIds.length, writesPerWave: intake.length },
    solo: summarize(solo), queueWaves, overviewWaves, ...(intakeBurst && { intakeBurst }),
  }, null, 2));
} finally {
  key.fill(0);
  try { if (server) await new Promise((resolveClose, rejectClose) =>
    server.close((error) => error ? rejectClose(error) : resolveClose())); }
  finally {
    gateStore?.close();
    store?.close();
    if (dirname(directory) === root && basename(directory).startsWith('daleel-fleet-benchmark-')) {
      await rm(directory, { recursive: true, force: true });
    }
  }
}
