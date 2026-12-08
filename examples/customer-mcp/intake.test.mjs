import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { fixtureIntakeToken, startDaleelOperations } from '../../scripts/operations.mjs';

const serverPath = fileURLToPath(new URL('./intake-server.mjs', import.meta.url));
const routeId = 'support-triage';

function result(reply) {
  assert.notEqual(reply.isError, true, JSON.stringify(reply.content));
  assert.deepEqual(JSON.parse(reply.content[0].text), reply.structuredContent);
  return reply.structuredContent;
}

function expectError(reply, code) {
  assert.equal(reply.isError, true);
  const detail = JSON.parse(reply.content[0].text);
  assert.deepEqual(Object.keys(detail).sort(), ['code', 'message', 'retryable']);
  assert.equal(detail.code, code);
  assert.equal(detail.retryable, false);
}

test('a stdio MCP client can enqueue and observe work across a reviewed supplier change', async () => {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-stdio-intake-'));
  let running;
  const client = new Client({ name: 'stdio-customer-test', version: '1.0.0' });
  try {
    running = await startDaleelOperations({ directory, env: {}, port: 0 });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverPath],
      env: { DALEEL_OPERATIONS_URL: running.origin, DALEEL_INTAKE_TOKEN: fixtureIntakeToken },
      stderr: 'pipe',
    });
    let diagnostics = '';
    transport.stderr.on('data', (data) => { diagnostics += data.toString(); });
    await client.connect(transport);
    const call = (name, args) => client.callTool({ name, arguments: args });
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(({ name }) => name).sort(), ['daleel_enqueue', 'daleel_intake_contract', 'daleel_job_status', 'daleel_request_status']);
    assert.equal(tools.find(({ name }) => name === 'daleel_job_status').annotations.readOnlyHint, true);
    assert.equal(tools.find(({ name }) => name === 'daleel_enqueue').annotations.idempotentHint, true);
    assert.deepEqual(result(await call('daleel_intake_contract', {})), {
      contract: null, contractDigest: null, maxPayloadBytes: 65_536, maxRequestBytes: 73_728,
    });

    async function act(action) {
      const response = await fetch(new URL('/v1/operations/action', running.origin), {
        method: 'POST', body: JSON.stringify(action),
        headers: { authorization: `Bearer ${running.operatorToken}`, 'content-type': 'application/json' },
        signal: AbortSignal.timeout(10_000),
      });
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      return body.snapshot;
    }

    const job = {
      requestId: 'customer-host:156', subject: 'Synthetic delivery question',
      payload: { ticketId: '156', category: 'private-fixture-shopping-marker' },
    };
    const submit = (data = job) => call('daleel_enqueue', data);
    const acknowledgment = result(await submit());
    assert.deepEqual(acknowledgment, { id: acknowledgment.id, status: 'queued', duplicate: false });
    assert.deepEqual(result(await submit()), { ...acknowledgment, duplicate: true });
    expectError(await submit({ ...job, subject: 'Different subject' }), 'REQUEST_CONFLICT');
    expectError(await call('daleel_job_status', { jobId: randomUUID() }), 'JOB_NOT_FOUND');

    const read = async () => result(await call('daleel_job_status', { jobId: acknowledgment.id }));
    const queued = await read();
    assert.deepEqual(Object.keys(queued).sort(), ['id', 'status', 'updatedAt']);
    assert.equal(queued.status, 'queued');
    assert.deepEqual(result(await call('daleel_request_status', { requestId: job.requestId })), { ...queued, requestId: job.requestId });
    expectError(await call('daleel_request_status', { requestId: 'unknown-request' }), 'JOB_NOT_FOUND');

    await act({ type: 'fixture-advance' });
    assert.equal((await read()).status, 'held');
    assert.equal(running.fixture.receipts().length, 0);
    const intakeAttempt = await fetch(new URL('/v1/operations/action', running.origin), {
      method: 'POST', body: JSON.stringify({ type: 'release', routeId, jobIds: [acknowledgment.id] }),
      headers: { authorization: `Bearer ${fixtureIntakeToken}`, 'content-type': 'application/json' },
    });
    assert.equal(intakeAttempt.status, 401);

    const rebound = await act({ type: 'fixture-advance' });
    await act({ type: 'approve', routeId, reviewId: rebound.routes[0].review.id, note: 'Approved synthetic successor' });
    assert.equal((await read()).status, 'held');
    assert.equal(running.fixture.receipts().length, 0);
    await act({ type: 'release', routeId, jobIds: [acknowledgment.id] });
    const delivered = await read();
    assert.equal(delivered.status, 'delivered');
    assert(delivered.updatedAt >= queued.updatedAt);
    assert.equal(running.fixture.receipts().length, 1);
    assert.deepEqual(result(await submit()), { ...acknowledgment, duplicate: true, status: 'delivered' });
    assert.doesNotMatch(JSON.stringify(delivered), /subject|payload|supplier|private-fixture-shopping-marker/);
    assert(!diagnostics.includes(fixtureIntakeToken));
  } finally {
    try { await client.close(); }
    finally {
      try { await running?.close(); }
      finally {
        assert.equal(dirname(resolve(directory)), root);
        await rm(directory, { recursive: true, force: true });
      }
    }
  }
});
