import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { DaleelOperations, OperationsStore, SqliteGateStore, listenOperationsHttp } from '@malawadd/daleel';

const usage = 'Usage: npm run operations:benchmark -- [--jobs 30000] [--routes 4] [--samples 100]';
const options = { jobs: { type: 'string' }, routes: { type: 'string' }, samples: { type: 'string' }, help: { type: 'boolean' } };

function integer(value, name, range) {
  const number = Number(value);
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(number) || number < range[0] || number > range[1]) {
    throw new Error(`${name} must be an integer from ${range[0]} to ${range[1]}`);
  }
  return number;
}

function elapsed(start) { return performance.now() - start; }

function summarize(samples) {
  const times = samples.map(({ duration }) => duration).sort((a, b) => a - b);
  const percentile = (p) => Number(times[Math.ceil(times.length * p) - 1].toFixed(2));
  return {
    measurements: samples.length,
    p50Ms: percentile(0.5), p95Ms: percentile(0.95),
    meanResponseBytes: Math.round(samples.reduce((sum, sample) => sum + sample.bytes, 0) / samples.length),
  };
}

async function sample(requests) {
  const started = performance.now();
  const bytes = (await Promise.all(requests.map((request) => request()))).reduce((sum, length) => sum + length, 0);
  return { duration: elapsed(started), bytes };
}

async function benchmark({ jobs, routes, samples }) {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-benchmark-'));
  const key = randomBytes(32);
  const operatorToken = randomBytes(32).toString('base64url');
  const intakeToken = randomBytes(32).toString('base64url');
  const supplierToken = randomBytes(32).toString('base64url');
  let store;
  let gateStore;
  let server;
  try {
    store = new OperationsStore(join(directory, 'queue.sqlite'), key);
    gateStore = new SqliteGateStore(join(directory, 'gate.sqlite'));
    const start = Date.now();
    const checkpoint = { height: '1', hash: '1'.repeat(64), timeMs: start - 1_000 };
    const routeIds = Array.from({ length: routes }, (_, i) => `benchmark-${i}`);
    const seedStarted = performance.now();
    for (const routeId of routeIds) {
      store.createRoute({ name: `Synthetic supplier ${routeId}`, supplierToken, policy: {
        routeId, action: 'classify', origin: 'https://supplier.invalid', chainId: 'ccd:benchmark', tokenId: '1',
        enrollment: { owner: 'synthetic-owner', keyHex: 'a'.repeat(64), checkpoint }, expiresAt: start + 600_000,
      } }, 'benchmark');
    }
    for (let i = 0; i < jobs; i++) {
      const routeId = routeIds[i % routes];
      store.enqueue({ routeId, requestId: `case-${i}`, subject: `Synthetic support case ${i}`, payload: { id: i } }, 'benchmark');
    }
    const seededMs = Math.round(elapsed(seedStarted));
    const routeId = routeIds[0];
    store.holdQueued(routeId, { status: 'held', reason: 'OWNER_CHANGED', evidenceId: 'synthetic-hold', checkpoint }, 'benchmark');
    const service = new DaleelOperations({ mode: 'testnet', tenantId: 'benchmark', store, gateStore, allowedSupplierOrigins: [],
      chain: { async read() { throw new Error('This benchmark performs no remote or chain calls'); } } });
    server = await listenOperationsHttp({ service, operatorToken, intake: [{ token: intakeToken, routeId }], port: 0 });
    const origin = `http://127.0.0.1:${server.address().port}/v1/operations/`;
    const authorization = `Bearer ${operatorToken}`;
    async function queryResource(path) {
      const response = await fetch(origin + path, { headers: { authorization }, signal: AbortSignal.timeout(5_000) });
      const raw = Buffer.from(await response.arrayBuffer());
      assert.equal(response.status, 200);
      JSON.parse(raw);
      return raw.byteLength;
    }
    const legacy = [() => queryResource('snapshot')];
    const scoped = [() => queryResource('snapshot?summary=compact'), () => queryResource(`queue?routeId=${routeId}&status=held&limit=30`)];
    const legacySamples = [];
    const scopedSamples = [];
    const scopedDuringIntake = [];
    const intakeSamples = [];
    for (let i = 0; i < 6; i++) { await sample(legacy); await sample(scoped); }
    for (let i = 0; i < samples; i++) {
      legacySamples.push(await sample(legacy));
      scopedSamples.push(await sample(scoped));
    }
    for (let i = 0; i < samples; i++) {
      const send = () => fetch(origin + 'intake', {
        method: 'POST', headers: { authorization: `Bearer ${intakeToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ requestId: `new-${i}`, subject: 'Synthetic incoming case', payload: { id: i } }),
        signal: AbortSignal.timeout(5_000),
      });
      const intakeStarted = performance.now();
      const incoming = send().then(async (response) => {
        assert.equal(response.status, 201);
        await response.arrayBuffer();
        intakeSamples.push({ duration: elapsed(intakeStarted), bytes: Number(response.headers.get('content-length')) });
      });
      const [page] = await Promise.all([sample(scoped), incoming]);
      scopedDuringIntake.push(page);
    }
    console.log(JSON.stringify({
      environment: { node: process.version, sqlite: process.versions.sqlite, storage: 'local-disk-wal', transport: 'loopback-http' },
      dataset: { jobs, routes, seededMs, mixedIntakeJobs: samples },
      legacyFleetSnapshot: summarize(legacySamples), scopedQueueView: summarize(scopedSamples),
      scopedQueueViewDuringIntake: summarize(scopedDuringIntake), intakeDuringScopedQueueView: summarize(intakeSamples),
    }, null, 2));
  } finally {
    key.fill(0);
    try { if (server) await new Promise((done) => server.close(done)); }
    finally {
      gateStore?.close();
      store?.close();
      if (dirname(directory) === root && basename(directory).startsWith('daleel-benchmark-')) await rm(directory, { recursive: true, force: true });
    }
  }
}

try {
  const { values } = parseArgs({ options });
  if (values.help) console.log(usage);
  else await benchmark({ jobs: integer(values.jobs ?? 30_000, 'jobs', [100, 100_000]),
    routes: integer(values.routes ?? 4, 'routes', [1, 32]), samples: integer(values.samples ?? 100, 'samples', [10, 1000]) });
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
