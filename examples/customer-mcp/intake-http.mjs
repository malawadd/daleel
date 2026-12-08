import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { createOperationsIntakeClient } from '@malawadd/daleel';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { createIntakeMcpServer } from './intake-tools.mjs';

const bindHost = '127.0.0.1';
const mcpPath = '/mcp';
const keyHeader = 'x-daleel-mcp-key';
const maxRequestBodySize = 128 * 1024;

function httpsOrigin(value) {
  if (value === undefined) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' &&
        !url.search && !url.hash && (value === url.origin || value === url.origin + '/')) return url;
  } catch { /* Do not print partial gateway configuration. */ }
  throw new Error('Set DALEEL_MCP_PUBLIC_ORIGIN to a canonical HTTPS origin.');
}

function headerMatches(headers, expected) {
  if (headers?.length !== 1) return false;
  const supplied = Buffer.from(headers[0]);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export async function startIntakeMcpHttp({ operationsOrigin, intakeToken, gatewayKey, publicOrigin, port = 4415 }) {
  const external = httpsOrigin(publicOrigin);
  if (typeof gatewayKey !== 'string' || !/^[a-zA-Z0-9._~-]{32,256}$/.test(gatewayKey) || gatewayKey === intakeToken) {
    throw new Error('Set a dedicated DALEEL_MCP_GATEWAY_KEY of at least 32 URL-safe characters.');
  }
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error('Set a valid DALEEL_MCP_PORT.');
  const expected = Buffer.from(gatewayKey);
  const intake = createOperationsIntakeClient({ origin: operationsOrigin, intakeToken });
  const handler = createMcpHandler(() => createIntakeMcpServer(intake), {
    maxRequestBodySize, maxSubscriptions: 0,
  });
  const serve = toNodeHandler(handler, { maxRequestBodySize });
  let origin;
  const server = createServer({ headersTimeout: 5000, requestTimeout: 15_000, connectionsCheckingInterval: 500 }, (request, response) => {
    const headers = request.headersDistinct;
    response.setHeader('cache-control', 'no-store');
    if (headers.host?.length !== 1 || headers.host[0] !== origin.host ||
        (headers.origin !== undefined && (headers.origin.length !== 1 || headers.origin[0] !== origin.origin))) {
      return response.writeHead(403).end();
    }
    if (request.url !== mcpPath) return response.writeHead(404).end();
    if (!headerMatches(headers[keyHeader], expected)) return response.writeHead(401).end();
    if (request.method !== 'POST') return response.writeHead(405, { allow: 'POST' }).end();
    void serve(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500).end();
      else if (!response.destroyed) response.destroy();
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, bindHost, () => { server.off('error', reject); resolve(); });
  });
  const localOrigin = `http://${bindHost}:${server.address().port}`;
  origin = external ?? new URL(localOrigin);
  let shuttingDown;
  return {
    endpoint: `${localOrigin}${mcpPath}`,
    close() {
      return shuttingDown ??= (async () => {
        const closed = new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        const outcomes = await Promise.allSettled([closed, handler.close()]);
        const failure = outcomes.find(({ status }) => status === 'rejected');
        if (failure) throw failure.reason;
      })();
    },
  };
}

if (import.meta.main) {
  try {
    const server = await startIntakeMcpHttp({
      operationsOrigin: process.env.DALEEL_OPERATIONS_URL,
      intakeToken: process.env.DALEEL_INTAKE_TOKEN,
      gatewayKey: process.env.DALEEL_MCP_GATEWAY_KEY,
      publicOrigin: process.env.DALEEL_MCP_PUBLIC_ORIGIN,
      port: Number(process.env.DALEEL_MCP_PORT ?? 4415),
    });
    console.log(`Daleel MCP listening at ${server.endpoint}`);
    const stop = () => { void server.close().catch(() => { process.exitCode = 1; }); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch {
    console.error('Set the Operations URL, route intake token, and separate MCP gateway key. Check the listener port and any public HTTPS origin.');
    process.exitCode = 1;
  }
}
