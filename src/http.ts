import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from 'node:http';
import { hasExactKeys, isAccessToken, isContextValue, isRecord, MAX_JOB_BYTES } from './protocol.js';
import type { DispatchRequest, DispatchResult } from './types.js';

const BUYER_PATH = '/v1/dispatch';

export class HttpInputError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

export function accessTokenFrom(request: IncomingMessage): string | undefined {
  const authorization = request.headers.authorization;
  if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) return undefined;
  const supplied = authorization.slice('Bearer '.length);
  return isAccessToken(supplied) ? supplied : undefined;
}

export function tokensMatch(provided: string | undefined, expected: string | undefined): boolean {
  if (!provided || !isAccessToken(expected)) return false;
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(provided), digest(expected));
}

export async function readJsonRequest(request: IncomingMessage, limit: number): Promise<unknown> {
  const contentType = request.headers['content-type'];
  if (contentType?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    throw new HttpInputError(415, 'JSON_REQUIRED');
  }
  const contentLength = request.headers['content-length'];
  if (contentLength !== undefined && Number(contentLength) > limit) {
    throw new HttpInputError(413, 'BODY_TOO_LARGE');
  }
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const input of request.iterator({ destroyOnReturn: false })) {
    const data = Buffer.isBuffer(input) ? input : Buffer.from(input);
    length += data.byteLength;
    if (length > limit) throw new HttpInputError(413, 'BODY_TOO_LARGE');
    chunks.push(data);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, length)));
  } catch {
    throw new HttpInputError(400, 'INVALID_JSON');
  }
}

export function sendJson(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(status === 401 ? { 'www-authenticate': 'Bearer' } : {}),
    ...(status === 405 ? { allow: 'POST' } : {}),
    ...(status === 413 ? { connection: 'close' } : {}),
  });
  response.end(body);
}

export function sendHttpError(response: ServerResponse, error: unknown): void {
  if (response.destroyed || response.headersSent) return;
  if (error instanceof HttpInputError) sendJson(response, error.status, { error: error.code });
  else sendJson(response, 500, { error: 'INTERNAL_ERROR' });
}

export interface BuyerHttpOptions {
  gate: { dispatch(request: DispatchRequest, loadJob: () => unknown | Promise<unknown>): Promise<DispatchResult> };
  accessToken: string;
}

export function createBuyerHttpHandler({ gate, accessToken }: BuyerHttpOptions): RequestListener {
  if (!isAccessToken(accessToken)) throw new Error('Invalid buyer access token');
  return async (request, response) => {
    try {
      if (request.url !== BUYER_PATH) throw new HttpInputError(404, 'NOT_FOUND');
      if (request.method !== 'POST') throw new HttpInputError(405, 'METHOD_NOT_ALLOWED');
      if (!tokensMatch(accessTokenFrom(request), accessToken)) throw new HttpInputError(401, 'UNAUTHORIZED');
      const value = await readJsonRequest(request, MAX_JOB_BYTES + 2048);
      if (!isRecord(value) || !hasExactKeys(value, ['routeId', 'action', 'requestId', 'job'])) {
        throw new HttpInputError(400, 'INVALID_DISPATCH');
      }
      const { routeId, action, requestId, job } = value;
      if (!isContextValue(routeId) || !isContextValue(action) || !isContextValue(requestId)) {
        throw new HttpInputError(400, 'INVALID_DISPATCH');
      }
      if (Buffer.byteLength(JSON.stringify(job)) > MAX_JOB_BYTES) throw new HttpInputError(413, 'BODY_TOO_LARGE');
      const result = await gate.dispatch({ routeId, action, requestId }, () => job);
      sendJson(response, 200, result);
    } catch (error) {
      sendHttpError(response, error);
    }
  };
}

export interface BuyerListenOptions extends BuyerHttpOptions {
  host?: '127.0.0.1' | '::1';
  port?: number;
}

export async function listenBuyerHttp({ host = '127.0.0.1', port = 7357, ...options }: BuyerListenOptions): Promise<Server> {
  if (host !== '127.0.0.1' && host !== '::1') throw new Error('The buyer HTTP runner requires a literal loopback address');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid buyer HTTP port');
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 5000 }, createBuyerHttpHandler(options));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  return server;
}
