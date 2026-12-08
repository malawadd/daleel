import type { IncomingMessage } from 'node:http';
import { HttpInputError } from '../http.js';
import { requestOperationsLoopback } from '../operations/loopback-http.js';
import { isAccessToken } from '../protocol.js';

const maxOverflowDiscardBytes = 64 * 1024;

export function postWebhookIntake(url: URL, intakeToken: string, body: string, signal: AbortSignal, fetch?: typeof globalThis.fetch): Promise<Response> {
  const init = {
    method: 'POST', headers: { authorization: `Bearer ${intakeToken}`, 'content-type': 'application/json' }, body, signal,
  } as const;
  return fetch ? fetch(url, { ...init, redirect: 'error' }) : requestOperationsLoopback(url, init);
}

export function intakeEndpoint(operationsUrl: string, intakeToken: string): URL {
  const operations = new URL(operationsUrl);
  if (operations.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(operations.hostname) ||
      operations.pathname !== '/' || operations.username || operations.password || operations.search || operations.hash) {
    throw new Error('DALEEL_OPERATIONS_URL requires a literal loopback HTTP origin');
  }
  if (!isAccessToken(intakeToken)) throw new Error('DALEEL_INTAKE_TOKEN requires a valid route intake token');
  return new URL('/v1/operations/intake', operations);
}

export function singleHeader(request: IncomingMessage, name: string): string | undefined {
  const values = request.headersDistinct[name];
  return values?.length === 1 ? values[0] : undefined;
}

export async function readRawJson(request: IncomingMessage, maxBodyBytes: number): Promise<Buffer> {
  const contentType = singleHeader(request, 'content-type');
  const encoding = singleHeader(request, 'content-encoding');
  if (contentType?.split(';')[0]?.trim().toLowerCase() !== 'application/json' ||
      (request.headersDistinct['content-encoding'] && encoding?.toLowerCase() !== 'identity')) {
    throw new HttpInputError(415, 'JSON_REQUIRED');
  }
  const declaredLength = Number(request.headers['content-length']);
  const discardLimit = maxBodyBytes + maxOverflowDiscardBytes;
  if (declaredLength > discardLimit) throw new HttpInputError(413, 'BODY_TOO_LARGE');
  // Let near-limit uploads finish within the listener's request timeout so the peer can receive the 413.
  let oversized = declaredLength > maxBodyBytes;
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
    length += chunk.length;
    if (length > discardLimit) throw new HttpInputError(413, 'BODY_TOO_LARGE');
    if (oversized) continue;
    if (length > maxBodyBytes) {
      oversized = true;
      chunks.length = 0;
    } else chunks.push(chunk);
  }
  if (oversized) throw new HttpInputError(413, 'BODY_TOO_LARGE');
  return Buffer.concat(chunks, length);
}

export function parseWebhookJson(raw: Buffer): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    throw new HttpInputError(400, 'INVALID_JSON');
  }
}
