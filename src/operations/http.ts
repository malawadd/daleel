import { createServer } from 'node:http';
import type { IncomingMessage, RequestListener, Server, ServerResponse } from 'node:http';
import { Held } from '../authority.js';
import { HttpInputError, accessTokenFrom, readJsonRequest, sendJson, tokensMatch } from '../http.js';
import { hasExactKeys, isAccessToken, isContextValue, isRecord, MAX_JOB_BYTES } from '../protocol.js';
import { OperationsError } from './service.js';
import type { DaleelOperations } from './service.js';
import { OperationsStoreError } from './store.js';
import type { OpsAction } from './types.js';

const base = '/v1/operations';

interface IntakeBinding { token: string; routeId: string }

export interface OperationsHttpOptions {
  service: DaleelOperations;
  operatorToken: string;
  intake?: readonly IntakeBinding[];
}

export interface OperationsListenOptions extends OperationsHttpOptions {
  host?: '127.0.0.1' | '::1';
  port?: number;
}

function invalidAction(): never {
  throw new OperationsError(400, 'INVALID_ACTION', 'The operation or one of its fields is invalid.');
}

function validatePayload(payload: unknown): void {
  const body = JSON.stringify(payload);
  if (body === undefined) invalidAction();
  if (Buffer.byteLength(body) > MAX_JOB_BYTES) throw new HttpInputError(413, 'BODY_TOO_LARGE');
}

function parseAction(body: unknown): OpsAction {
  if (!isRecord(body)) return invalidAction();
  const check = (names: string[]) => { if (!hasExactKeys(body, ['type', ...names])) invalidAction(); };
  const text = (...names: string[]) => { if (names.some((name) => typeof body[name] !== 'string')) invalidAction(); };
  switch (body.type) {
    case 'connect':
      check(['name', 'policy', 'supplierToken']);
      text('name', 'supplierToken');
      if (!isRecord(body.policy) || !isRecord(body.policy.enrollment)) invalidAction();
      break;
    case 'enqueue':
      check(['routeId', 'requestId', 'subject', 'payload']);
      text('routeId', 'requestId', 'subject');
      validatePayload(body.payload);
      break;
    case 'observe':
      check(['routeId']);
      text('routeId');
      break;
    case 'approve':
      check(['routeId', 'reviewId', 'note']);
      text('routeId', 'reviewId', 'note');
      break;
    case 'release':
      check(['routeId', 'jobIds']);
      text('routeId');
      if (!Array.isArray(body.jobIds) || !body.jobIds.every(isContextValue)) invalidAction();
      break;
    case 'pause':
      check(['routeId', 'paused', 'note']);
      text('routeId', 'note');
      if (typeof body.paused !== 'boolean') invalidAction();
      break;
    case 'resolve':
      check(['jobId', 'resolution', 'note', ...(Object.hasOwn(body, 'receiptId') ? ['receiptId'] : [])]);
      text('jobId', 'note');
      if (body.resolution !== 'closed' && body.resolution !== 'completed') invalidAction();
      if (Object.hasOwn(body, 'receiptId')) text('receiptId');
      break;
    case 'fixture-advance':
      check([]);
      break;
    default:
      return invalidAction();
  }
  return body as unknown as OpsAction;
}

function sendError(response: ServerResponse, error: unknown): void {
  if (response.destroyed || response.headersSent) return;
  if (error instanceof OperationsError) return sendJson(response, error.status, { error: error.code, message: error.message });
  if (error instanceof Held) {
    return sendJson(response, 503, { error: error.reason, message: 'Daleel could not verify the finalized supplier state. Jobs remain with the customer.' });
  }
  if (error instanceof HttpInputError) {
    const text: Record<string, string> = {
      UNAUTHORIZED: 'A token for this operation is required.', JSON_REQUIRED: 'Send an application/json request.',
      BODY_TOO_LARGE: 'The request is too large.', INVALID_JSON: 'The request body is invalid JSON.',
      NOT_FOUND: 'This operations endpoint was not found.', METHOD_NOT_ALLOWED: 'This endpoint does not accept that method.',
    };
    return sendJson(response, error.status, { error: error.code, message: text[error.code] ?? 'The request could not be accepted.' });
  }
  if (error instanceof OperationsStoreError) {
    const codes: Record<string, [number, string]> = {
      REQUEST_CONFLICT: [409, 'That request ID is already attached to different job content.'],
      ROUTE_EXISTS: [409, 'A route already uses that ID.'],
      ROUTE_NOT_FOUND: [404, 'That supplier route does not exist.'],
      INVALID_PAYLOAD: [400, 'The job payload must be valid JSON within the size limit.'],
      INVALID_SUBJECT: [400, 'The job subject is invalid or too large.'],
    };
    const known = codes[error.code];
    if (known) return sendJson(response, known[0], { error: error.code, message: known[1] });
  }
  return sendJson(response, 500, { error: 'OPERATIONS_UNAVAILABLE', message: 'The operation could not be recorded. Check the current queue before retrying.' });
}

function accessIntake(request: IncomingMessage, bindings: readonly IntakeBinding[]): IntakeBinding {
  const token = accessTokenFrom(request);
  const binding = bindings.find((entry) => tokensMatch(token, entry.token));
  if (!binding) throw new HttpInputError(401, 'UNAUTHORIZED');
  return binding;
}

export function createOperationsHttpHandler({ service, operatorToken, intake = [] }: OperationsHttpOptions): RequestListener {
  if (!isAccessToken(operatorToken) || intake.some((binding) => !isAccessToken(binding.token) || !isContextValue(binding.routeId)) ||
      new Set([operatorToken, ...intake.map(({ token }) => token)]).size !== intake.length + 1) {
    throw new Error('Operations operator and route intake tokens must be valid and distinct');
  }
  return async (request, response) => {
    try {
      const path = request.url;
      if (path === `${base}/intake`) {
        if (request.method !== 'POST') throw new HttpInputError(405, 'METHOD_NOT_ALLOWED');
        const binding = accessIntake(request, intake);
        const body = await readJsonRequest(request, MAX_JOB_BYTES + 8192);
        if (!isRecord(body) || !hasExactKeys(body, ['requestId', 'subject', 'payload']) ||
            typeof body.requestId !== 'string' || typeof body.subject !== 'string') return invalidAction();
        validatePayload(body.payload);
        const result = service.enqueue({ routeId: binding.routeId, requestId: body.requestId, subject: body.subject, payload: body.payload }, `integration:${binding.routeId}`);
        return sendJson(response, result.duplicate ? 200 : 201, { id: result.job.id, status: result.job.status, duplicate: result.duplicate });
      }
      if (path !== `${base}/snapshot` && path !== `${base}/action`) throw new HttpInputError(404, 'NOT_FOUND');
      if (!tokensMatch(accessTokenFrom(request), operatorToken)) throw new HttpInputError(401, 'UNAUTHORIZED');
      if (path === `${base}/snapshot` && request.method === 'GET') return sendJson(response, 200, service.snapshot());
      if (path !== `${base}/action` || request.method !== 'POST') throw new HttpInputError(405, 'METHOD_NOT_ALLOWED');
      const action = parseAction(await readJsonRequest(request, MAX_JOB_BYTES + 8192));
      return sendJson(response, 200, await service.act(action, 'operator'));
    } catch (error) { sendError(response, error); }
  };
}

export async function listenOperationsHttp({ host = '127.0.0.1', port = 4410, ...options }: OperationsListenOptions): Promise<Server> {
  if ((host !== '127.0.0.1' && host !== '::1') || !Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new Error('Operations requires a literal loopback address and a valid port');
  }
  const server = createServer({ requestTimeout: 20_000, headersTimeout: 5_000 }, createOperationsHttpHandler(options));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.off('error', reject); resolve(); });
  });
  return server;
}
