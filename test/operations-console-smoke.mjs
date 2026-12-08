import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, get } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { startOperationsConsole } from '../scripts/operations-console.mjs';

const root = resolve(tmpdir());

async function removeFixture(directory) {
  assert.equal(dirname(resolve(directory)), root);
  await rm(directory, { recursive: true, force: true });
}

function request(url, options) {
  return fetch(url, { signal: AbortSignal.timeout(5000), ...options });
}

test('production Operations console uses its private local fixture and drains both listeners', async () => {
  const directory = await mkdtemp(join(root, 'daleel-console-'));
  const ambient = {
    DALEEL_OPERATIONS_PROFILE: 'testnet',
    DALEEL_OPERATIONS_TOKEN: 'unused-ambient-production-token',
    DALEEL_OPERATIONS_URL: 'https://example.invalid',
    HOST: '0.0.0.0',
    ORIGIN: 'https://example.invalid',
  };
  const previous = new Map(Object.keys(ambient).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(ambient)) process.env[key] = value;
  let running;
  try {
    running = await startOperationsConsole({ directory, uiPort: 0 });
    assert.equal(new URL(running.origin).hostname, '127.0.0.1');
    assert.equal(new URL(running.operationsOrigin).hostname, '127.0.0.1');

    const pageUrl = new URL('/operations', running.origin);
    const page = await request(pageUrl);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /Support triage/);
    assert.doesNotMatch(html, /unused-ambient-production-token/);
    const verifier = await request(new URL('/verify', running.origin));
    assert.equal(verifier.status, 200);
    assert.match(await verifier.text(), /Verify a handover/);
    const otherHostStatus = await new Promise((done, fail) => {
      get(pageUrl, { headers: { host: 'example.invalid' }, signal: AbortSignal.timeout(5000) }, (response) => {
        response.resume();
        done(response.statusCode);
      }).on('error', fail);
    });
    assert.equal(otherHostStatus, 403);

    const api = new URL('/api/operations', running.origin);
    const state = await request(api);
    assert.equal(state.status, 200);
    const snapshot = await state.json();
    assert.equal(snapshot.mode, 'fixture');
    assert.equal(snapshot.routes[0].id, 'support-triage');

    const action = await request(api, {
      method: 'POST',
      headers: { origin: running.origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'enqueue', routeId: 'support-triage', requestId: 'console-boot-check',
        subject: 'Launcher verification', payload: { local: true },
      }),
    });
    assert.equal(action.status, 200);
    await action.body.cancel();

    const backendUrl = new URL('/v1/operations/snapshot', running.operationsOrigin);
    const unauthorized = await request(backendUrl, {
      headers: { authorization: `Bearer ${ambient.DALEEL_OPERATIONS_TOKEN}` },
    });
    assert.equal(unauthorized.status, 401);
    await unauthorized.body.cancel();

    await running.close();
    await assert.rejects(request(pageUrl), /fetch failed/);
    await assert.rejects(request(backendUrl), /fetch failed/);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    try { await running?.close(); }
    finally { await removeFixture(directory); }
  }
});

test('a UI port conflict closes its fixture so the same directory can restart', async () => {
  const directory = await mkdtemp(join(root, 'daleel-console-conflict-'));
  const occupied = createServer();
  occupied.listen(0, '127.0.0.1');
  await once(occupied, 'listening');
  let running;
  try {
    await assert.rejects(startOperationsConsole({ directory, uiPort: occupied.address().port }), /UI port is already in use/);
    running = await startOperationsConsole({ directory, uiPort: 0 });
    const state = await request(new URL('/api/operations', running.origin));
    assert.equal(state.status, 200);
    await state.body.cancel();
  } finally {
    try {
      await Promise.all([
        running?.close(),
        new Promise((done, fail) => occupied.close((error) => error ? fail(error) : done())),
      ]);
    } finally { await removeFixture(directory); }
  }
});
