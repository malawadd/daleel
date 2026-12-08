import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fixtureIntakeToken, startDaleelOperations } from '../scripts/operations.mjs';

const observer = 'fixture-workspace-observer-0123456789';
const path = '/v1/operations/changes';
const job = { requestId: 'workspace:new-job', subject: 'Private fixture subject', payload: { name: 'Private fixture payload' } };

async function withState(work) {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-workspace-changes-'));
  const file = join(directory, 'operators.json');
  await writeFile(file, JSON.stringify([{ id: 'workspace-observer', token: observer, role: 'observer' }]));
  try {
    return await work(directory, () => startDaleelOperations({ directory, port: 0, env: { DALEEL_OPERATIONS_OPERATORS_FILE: file } }));
  } finally {
    assert.equal(dirname(resolve(directory)), root);
    await rm(directory, { recursive: true, force: true });
  }
}

function get(origin, query = '', token = observer, signal = AbortSignal.timeout(15_000), method = 'GET') {
  return fetch(origin + path + query, { method, signal, headers: { authorization: 'Bearer ' + token } });
}

async function revision(response) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.json();
  assert.deepEqual(Object.keys(body), ['revision']);
  assert.match(body.revision, /^[A-Za-z0-9_-]{43}$/);
  return body.revision;
}

function intake(origin) {
  return fetch(origin + '/v1/operations/intake', {
    method: 'POST', body: JSON.stringify(job), signal: AbortSignal.timeout(8_000),
    headers: { authorization: 'Bearer ' + fixtureIntakeToken, 'content-type': 'application/json' },
  });
}

function watch(origin, after, signal) {
  return get(origin, '?after=' + after, observer, signal);
}

async function waitUntil(predicate) {
  const deadline = performance.now() + 4_000;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error('Workspace watchers did not start.');
    await delay(10);
  }
}

test('workspace notifications are operator-only, remain stable on duplicate intake, and see both SQLite ledgers across restart', { timeout: 24_000 }, async () => {
  await withState(async (directory, start) => {
    let running = await start();
    let shared;
    let gate;
    try {
      const { origin } = running;
      assert.equal((await get(origin, '', fixtureIntakeToken)).status, 401);
      assert.equal((await get(origin, '', 'incorrect-token-123456')).status, 401);
      assert.equal((await get(origin, '', observer, undefined, 'POST')).status, 405);
      for (const query of ['?after=', '?after=too-short', '?after=' + 'A'.repeat(43) + '%0A',
        '?after=' + 'A'.repeat(43) + '&after=' + 'A'.repeat(43), '?routeId=support-triage']) {
        assert.equal((await get(origin, query)).status, 400);
      }
      const initial = await revision(await get(origin));
      const pending = watch(origin, initial).then(revision);
      assert.equal((await intake(origin)).status, 201);
      const queued = await pending;
      assert.notEqual(initial, queued);
      assert.equal((await intake(origin)).status, 200);
      assert.equal(await revision(await get(origin)), queued);

      shared = new DatabaseSync(join(directory, 'operations.sqlite'));
      shared.exec('BEGIN IMMEDIATE; UPDATE ops_jobs SET updated_at = updated_at + 1');
      assert.equal(await revision(await get(origin)), queued);
      const afterExternalCommit = watch(origin, queued).then(revision);
      shared.exec('COMMIT');
      const changed = await afterExternalCommit;
      assert.notEqual(queued, changed);

      gate = new DatabaseSync(join(directory, 'authorization.sqlite'));
      const afterGateChange = watch(origin, changed).then(revision);
      gate.exec('CREATE TABLE test_workspace_generation (marker INTEGER)');
      const gateRevision = await afterGateChange;
      assert.notEqual(changed, gateRevision);
      gate.close();
      gate = undefined;
      shared.close();
      shared = undefined;

      const idleStart = performance.now();
      assert.equal(await revision(await watch(origin, gateRevision)), gateRevision);
      assert.ok(performance.now() - idleStart >= 7_500);
      await running.close();
      running = await start();
      assert.notEqual(await revision(await watch(running.origin, gateRevision)), gateRevision);
    } finally {
      gate?.close();
      shared?.close();
      await running.close();
    }
  });
});

test('workspace watchers share periodic samples, bound parked connections, reclaim disconnects, and stop promptly during drain', { timeout: 18_000 }, async () => {
  await withState(async (_directory, start) => {
    const running = await start();
    const { origin, service } = running;
    const controllers = [];
    let unusedSocket;
    try {
      const initial = await revision(await get(origin));
      const read = service.workspaceGeneration.bind(service);
      let samples = 0;
      service.workspaceGeneration = () => { samples++; return read(); };
      const parked = Array.from({ length: 32 }, () => {
        const controller = new AbortController();
        controllers.push(controller);
        return watch(origin, initial, controller.signal).then((response) => response.status, (error) => error.name);
      });
      await waitUntil(() => samples >= 32);
      assert.equal((await watch(origin, initial)).status, 429);
      const samplingStarted = performance.now();
      const before = samples;
      await delay(575);
      const probeSamples = samples - before;
      assert.ok(probeSamples >= 1 && probeSamples <= Math.ceil((performance.now() - samplingStarted) / 250) + 1);

      controllers[0].abort();
      assert.equal(await parked[0], 'AbortError');
      const disconnectDeadline = performance.now() + 1_500;
      let spare;
      while (performance.now() < disconnectDeadline) {
        const controller = new AbortController();
        controllers.push(controller);
        const candidate = watch(origin, initial, controller.signal).then((response) => response.status, (error) => error.name);
        const early = await Promise.race([candidate, delay(120, 'parked')]);
        if (early === 'parked') {
          spare = candidate;
          break;
        }
        assert.equal(early, 429);
        await delay(40);
      }
      assert.ok(spare, 'Disconnected watcher did not free its connection slot.');

      unusedSocket = createConnection({ host: '127.0.0.1', port: Number(new URL(origin).port) });
      await once(unusedSocket, 'connect');
      const unusedClosed = once(unusedSocket, 'close');
      const startedClosing = performance.now();
      await running.close();
      await unusedClosed;
      assert.ok(performance.now() - startedClosing < 3_000);
      assert.deepEqual(await Promise.all([...parked.slice(1), spare]), Array.from({ length: 32 }, () => 503));
    } finally {
      unusedSocket?.destroy();
      controllers.forEach((controller) => controller.abort());
      await running.close();
    }
  });
});
