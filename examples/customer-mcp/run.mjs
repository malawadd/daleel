import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createSupplierHandler, createSupplierTransport, DaleelGate, SqliteGateStore } from '@malawadd/daleel';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

const routeId = 'support-triage';
const action = 'classify-ticket';
const tenantId = 'mcp-customer';
const chainId = 'ccd:daleel-fixture';
const tokenId = '42';
const accessToken = randomBytes(24).toString('base64url');

function operator(owner) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const keyHex = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex');
  return { owner, privateKey, keyHex };
}

const outgoing = operator('fixture-outgoing');
const successor = operator('fixture-successor');
const keys = new Map([[outgoing.owner, outgoing.privateKey], [successor.owner, successor.privateKey]]);
const initialTime = Date.now() - 5000;
const checkpoint = (height) => ({ height: String(height), hash: height.toString(16).padStart(64, '0'), timeMs: initialTime + height * 1000 });
const timeline = [
  { checkpoint: checkpoint(1), owner: outgoing.owner, keyHex: outgoing.keyHex, active: true, events: [] },
  { checkpoint: checkpoint(2), owner: successor.owner, keyHex: null, active: true,
    events: [{ kind: 'transfer', id: 'fixture-transfer', from: outgoing.owner, to: successor.owner }] },
  { checkpoint: checkpoint(3), owner: successor.owner, keyHex: successor.keyHex, active: true,
    events: [{ kind: 'reference', id: 'fixture-rebind', keyHex: successor.keyHex }] },
];
let point = 0;

const chain = {
  chainId,
  async read(token, after, until) {
    assert.equal(token, tokenId);
    const end = until ? timeline.findIndex((item) => item.checkpoint.hash === until.hash) : point;
    const start = after ? timeline.findIndex((item) => item.checkpoint.hash === after.hash) : end;
    assert.ok(start >= 0 && end >= start && end <= point, 'Expected a known fixture checkpoint');
    return { ...timeline[end], events: timeline.slice(start + 1, end + 1).flatMap((item) => item.events) };
  },
};

async function connect(name, serverFactory) {
  const handler = createMcpHandler(serverFactory, { legacy: 'reject' });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1/${name}`), {
    fetch: (url, init) => handler.fetch(new Request(url, init)),
  });
  const client = new Client({ name, version: '0.1.0' }, { versionNegotiation: { mode: 'auto' } });
  try {
    await client.connect(transport);
    assert.ok(client.getDiscoverResult(), 'Expected modern MCP protocol discovery');
  } catch (error) {
    await client.close();
    await handler.close();
    throw error;
  }
  return {
    client,
    async close() {
      await client.close();
      await handler.close();
    },
  };
}

const result = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value });
const requestSchema = z.object({ requestId: z.enum(['case-before', 'case-after']) });
const jobSchema = z.object({ requestId: z.string(), subject: z.string().min(1).max(300) });
const workerSchema = z.object({ processed: z.literal(true), requestId: z.string(), queue: z.string() });
const verdictSchema = z.object({
  status: z.enum(['delivered', 'held', 'denied', 'uncertain']),
  evidenceId: z.string(),
  reason: z.string().optional(),
  receiptId: z.string().optional(),
  checkpoint: z.object({ height: z.string(), hash: z.string(), timeMs: z.number() }).optional(),
});

const sidecar = createServer({ requestTimeout: 15_000 });
sidecar.listen(0, '127.0.0.1');
await once(sidecar, 'listening');
const origin = `http://127.0.0.1:${sidecar.address().port}`;
const store = new SqliteGateStore(':memory:');
const loaded = [];
const handled = [];
let worker;
let host;

try {
  worker = await connect('private-supplier-worker', () => {
    const server = new McpServer({ name: 'supplier-tools', version: '0.1.0' });
    server.registerTool(action, {
      description: 'Classify one synthetic support ticket.', inputSchema: jobSchema, outputSchema: workerSchema,
    }, async ({ requestId, subject }) => {
      handled.push(requestId);
      return result({ processed: true, requestId, queue: subject.includes('delivery') ? 'shipping' : 'general' });
    });
    return server;
  });

  sidecar.on('request', createSupplierHandler({
    origin,
    allowLoopbackHttp: true,
    accessToken,
    getSigningKey: ({ owner }) => keys.get(owner),
    async authorize(context, keyHex) {
      const current = await chain.read(tokenId);
      return context.tenantId === tenantId && context.routeId === routeId && context.action === action &&
        context.chainId === chainId && context.tokenId === tokenId && context.owner === current.owner &&
        current.active && current.keyHex === keyHex;
    },
    async executeJob(context, job) {
      const args = jobSchema.parse(job);
      assert.equal(args.requestId, context.requestId);
      const reply = await worker.client.callTool({ name: action, arguments: args });
      if (reply.isError || workerSchema.parse(reply.structuredContent).requestId !== context.requestId) {
        throw new Error('The supplier MCP worker did not confirm this job');
      }
    },
  }));

  const expiresAt = Date.now() + 60_000;
  const gate = new DaleelGate({
    tenantId, chain, store,
    routes: [{
      policy: {
        routeId, action, chainId, tokenId, origin, expiresAt,
        enrollment: { checkpoint: timeline[0].checkpoint, owner: outgoing.owner, keyHex: outgoing.keyHex },
        successor: { owner: successor.owner, keyHex: successor.keyHex, expiresAt },
      },
      transport: createSupplierTransport({ origin, accessToken, allowLoopbackHttp: true }),
    }],
  });

  host = await connect('buyer-tool-caller', () => {
    const server = new McpServer({ name: 'buyer-controlled-tools', version: '0.1.0' });
    server.registerTool('dispatch-support-ticket', {
      description: 'Dispatch a buyer-owned synthetic case through the Daleel gate.',
      inputSchema: requestSchema, outputSchema: verdictSchema,
    }, async ({ requestId }) => {
      const verdict = await gate.dispatch({ routeId, action, requestId }, () => {
        loaded.push(requestId);
        return { requestId, subject: 'Fictional delivery issue' };
      });
      return result(verdict);
    });
    return server;
  });

  const invoke = async (requestId) => {
    const reply = await host.client.callTool({ name: 'dispatch-support-ticket', arguments: { requestId } });
    assert.notEqual(reply.isError, true);
    return verdictSchema.parse(reply.structuredContent);
  };

  const before = await invoke('case-before');
  assert.equal(before.status, 'delivered');
  assert.ok(before.receiptId);

  point = 1;
  const held = await invoke('case-after');
  assert.equal(held.status, 'held');
  assert.equal(held.reason, 'REBIND_REQUIRED');
  assert.deepEqual(loaded, ['case-before']);
  assert.deepEqual(handled, ['case-before']);

  point = 2;
  const resumed = await invoke('case-after');
  assert.equal(resumed.status, 'delivered');
  assert.ok(resumed.receiptId);
  assert.deepEqual(loaded, ['case-before', 'case-after']);
  assert.deepEqual(handled, ['case-before', 'case-after']);
  console.log(JSON.stringify({ mode: 'local-fixture', before, held, resumed, supplierMcpCalls: handled.length }, null, 2));
} finally {
  await host?.close();
  await worker?.close();
  await new Promise((resolve) => sidecar.close(resolve));
  store.close();
}
