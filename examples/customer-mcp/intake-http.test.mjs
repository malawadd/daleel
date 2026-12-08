import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { fixtureIntakeToken, startDaleelOperations } from '../../scripts/operations.mjs';
import { startIntakeMcpHttp } from './intake-http.mjs';

const gatewayKey = 'synthetic-http-mcp-gateway-key-separate-from-intake';
const header = 'x-daleel-mcp-key';
const publicOrigin = 'https://daleel-adapter.example.test';
const host = new URL(publicOrigin).host;

test('protected HTTP MCP serves both protocol eras and can only queue work on its source route', async (t) => {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-http-intake-'));
  let running, server, proxy;
  t.after(async () => {
    try {
      if (proxy?.listening) await new Promise((done) => proxy.close(done));
      await server?.close();
    }
    finally {
      try { await running?.close(); }
      finally {
        assert.equal(dirname(resolve(directory)), root);
        await rm(directory, { recursive: true, force: true });
      }
    }
  });
  running = await startDaleelOperations({ directory, env: {}, port: 0 });
  const config = { operationsOrigin: running.origin, intakeToken: fixtureIntakeToken, gatewayKey, publicOrigin, port: 0 };
  await assert.rejects(startIntakeMcpHttp({ ...config, gatewayKey: fixtureIntakeToken }), /dedicated/);
  await assert.rejects(startIntakeMcpHttp({ ...config, publicOrigin: 'http://daleel-adapter.example.test' }), /HTTPS/);
  server = await startIntakeMcpHttp(config);
  const forward = (incoming, outgoing) => {
    const { 'x-fixture-forward-host': forwardHost, ...headers } = incoming.headers;
    const upstream = httpRequest(new URL(incoming.url, server.endpoint), {
      method: incoming.method, headers: { ...headers, host: forwardHost ?? host },
    }, (response) => {
      outgoing.writeHead(response.statusCode, response.headers);
      response.pipe(outgoing);
    });
    upstream.on('error', () => { if (!outgoing.headersSent) outgoing.writeHead(502).end(); });
    outgoing.on('close', () => upstream.destroy());
    incoming.pipe(upstream);
  };
  const tlsDirectory = process.env.DALEEL_MCP_TEST_TLS_DIR;
  if (tlsDirectory) {
    const [key, cert] = await Promise.all(['supplier.key', 'supplier.pem'].map((file) => readFile(join(tlsDirectory, file))));
    proxy = createSecureServer({ key, cert }, forward);
  } else proxy = createServer(forward);
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const endpoint = `${tlsDirectory ? 'https' : 'http'}://127.0.0.1:${proxy.address().port}/mcp`;

  const request = (overrides = {}, body = '{}', method = 'POST', path = endpoint) => fetch(path, {
    method, headers: { 'content-type': 'application/json', ...overrides },
    ...(method === 'POST' && { body }), signal: AbortSignal.timeout(5000),
  });
  assert.equal((await request()).status, 401);
  assert.equal((await request({ [header]: fixtureIntakeToken })).status, 401);
  assert.equal((await request({ [header]: gatewayKey, 'x-fixture-forward-host': 'foreign.example.test' })).status, 403);
  assert.equal((await request({ [header]: gatewayKey, origin: 'https://foreign.example.test' })).status, 403);
  assert.equal((await request({ [header]: gatewayKey }, undefined, 'GET')).status, 405);
  assert.equal((await request({ [header]: gatewayKey }, '{}', 'POST', endpoint + '/elsewhere')).status, 404);
  const large = await request({ [header]: gatewayKey }, JSON.stringify('x'.repeat(130 * 1024)));
  assert.equal(large.status, 413);
  assert.doesNotMatch(await large.text(), /synthetic-http|fixture-intake/);

  const routeId = 'support-triage';
  const job = { requestId: 'remote:buyer:one', subject: 'Synthetic delivery event', payload: { ticketId: '5158' } };
  let accepted;
  for (const mode of ['legacy', { pin: '2026-07-28' }]) {
    const client = new Client({ name: 'http-buyer', version: '1.0.0' }, { versionNegotiation: { mode } });
    try {
      const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
        requestInit: { headers: { [header]: gatewayKey }, redirect: 'error' },
      });
      await client.connect(transport);
      assert.deepEqual((await client.listTools()).tools.map(({ name }) => name).sort(), [
        'daleel_enqueue', 'daleel_intake_contract', 'daleel_job_status', 'daleel_request_status',
      ]);
      const description = await client.callTool({ name: 'daleel_intake_contract', arguments: {} });
      assert.equal(description.structuredContent.maxPayloadBytes, 65_536);
      const response = await client.callTool({ name: 'daleel_enqueue', arguments: job });
      assert.notEqual(response.isError, true);
      const current = response.structuredContent;
      assert.equal(current.status, 'queued');
      if (accepted) assert.deepEqual(current, { ...accepted, duplicate: true });
      else {
        assert.equal(current.duplicate, false);
        accepted = current;
      }
      const status = await client.callTool({ name: 'daleel_job_status', arguments: { jobId: current.id } });
      assert.deepEqual(Object.keys(status.structuredContent).sort(), ['id', 'status', 'updatedAt']);
      assert.equal(status.structuredContent.status, 'queued');
      const byRequest = await client.callTool({ name: 'daleel_request_status', arguments: { requestId: job.requestId } });
      assert.deepEqual(byRequest.structuredContent, { ...status.structuredContent, requestId: job.requestId });
    } finally { await client.close(); }
  }
  assert.equal(running.service.queue({ routeId }).counts.queued, 1);
  assert.equal(running.fixture.receipts().length, 0);
});
