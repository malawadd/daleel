import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer as createHttpServer, type IncomingMessage, type RequestListener, type Server as HttpServer } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer, type ServerOptions as HttpsServerOptions } from 'node:https';
import { HttpInputError, sendHttpError, sendJson } from '../http.js';
import { hasExactKeys, isAccessToken, isRecord } from '../protocol.js';

export const ZENDESK_TICKET_CREATED_PATH = '/webhooks/zendesk/ticket-created';
export const ZENDESK_TICKET_CREATED_TRIGGER_PATH = '/webhooks/zendesk/trigger/ticket-created';
export const ZENDESK_TICKET_CREATED_TRIGGER_SCHEMA = 'daleel.zendesk.ticket-created.v1';
const ticketCreated = 'zen:event-type:ticket.created';
const maxBodyBytes = 256 * 1024;
const maxSignatureAgeMs = 5 * 60 * 1000;
const isoTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const eventIdentifier = /^[A-Za-z0-9._-]{1,96}$/;
const accountIdentifier = /^[1-9]\d{0,15}$/;
const ticketIdentifier = /^[1-9]\d{0,19}$/;
const statuses = new Set(['NEW', 'OPEN', 'PENDING', 'HOLD', 'SOLVED', 'CLOSED']);
const priorities = new Set(['LOW', 'NORMAL', 'HIGH', 'URGENT']);

export type ZendeskWebhookMode = 'native' | 'trigger';

export interface ZendeskWebhookOptions {
  operationsUrl: string;
  intakeToken: string;
  signingSecret: string;
  accountId: string;
  mode?: ZendeskWebhookMode;
  host?: string;
  port?: number;
  tls?: Required<Pick<HttpsServerOptions, 'key' | 'cert'>>;
  now?: () => number;
  fetch?: typeof globalThis.fetch;
}

function singleHeader(request: IncomingMessage, name: string): string | undefined {
  const values = request.headersDistinct[name];
  return values?.length === 1 ? values[0] : undefined;
}

function parseTime(value: unknown): number {
  return typeof value === 'string' && isoTime.test(value) ? Date.parse(value) : NaN;
}

async function readRawJson(request: IncomingMessage): Promise<Buffer> {
  const contentType = singleHeader(request, 'content-type');
  const encoding = singleHeader(request, 'content-encoding');
  if (contentType?.split(';')[0]?.trim().toLowerCase() !== 'application/json' ||
      (request.headersDistinct['content-encoding'] && encoding?.toLowerCase() !== 'identity')) {
    throw new HttpInputError(415, 'JSON_REQUIRED');
  }
  if (Number(request.headers['content-length']) > maxBodyBytes) throw new HttpInputError(413, 'BODY_TOO_LARGE');

  const chunks: Buffer[] = [];
  let length = 0;
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
    length += chunk.length;
    if (length > maxBodyBytes) throw new HttpInputError(413, 'BODY_TOO_LARGE');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

function parseEvent(raw: Buffer): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    throw new HttpInputError(400, 'INVALID_JSON');
  }
}

function projectNativeEvent(event: unknown, accountId: string) {
  if (!isRecord(event) || event.type !== ticketCreated || !isRecord(event.detail) ||
      typeof event.id !== 'string' || !eventIdentifier.test(event.id) || !Number.isFinite(parseTime(event.time))) {
    throw new HttpInputError(400, 'INVALID_TICKET_CREATED');
  }
  if (!Number.isSafeInteger(event.account_id) || String(event.account_id) !== accountId) {
    throw new HttpInputError(403, 'ACCOUNT_MISMATCH');
  }

  const detail = event.detail;
  const ticketId = typeof detail.id === 'string' || Number.isSafeInteger(detail.id) ? String(detail.id) : '';
  if (!ticketIdentifier.test(ticketId) || event.subject !== `zen:ticket:${ticketId}`) {
    throw new HttpInputError(400, 'INVALID_TICKET_CREATED');
  }
  const status = typeof detail.status === 'string' ? detail.status.toUpperCase() : '';
  const priority = typeof detail.priority === 'string' ? detail.priority.toUpperCase() : '';
  return {
    requestId: `zendesk:${accountId}:${event.id}`,
    subject: `Zendesk ticket #${ticketId}`,
    payload: {
      ticketId,
      eventId: event.id,
      eventType: ticketCreated,
      eventTime: event.time,
      ...(statuses.has(status) && { status }),
      ...(priorities.has(priority) && { priority }),
    },
  };
}

function projectTriggerEvent(event: unknown, accountId: string) {
  if (!isRecord(event) || !hasExactKeys(event, ['schema', 'accountId', 'ticketId']) ||
    event.schema !== ZENDESK_TICKET_CREATED_TRIGGER_SCHEMA || typeof event.ticketId !== 'string' ||
    !ticketIdentifier.test(event.ticketId)) throw new HttpInputError(400, 'INVALID_TICKET_CREATED');
  if (event.accountId !== accountId) throw new HttpInputError(403, 'ACCOUNT_MISMATCH');
  return {
    requestId: `zendesk-trigger:${accountId}:${event.ticketId}`,
    subject: `Zendesk ticket #${event.ticketId}`,
    payload: { ticketId: event.ticketId, eventType: ticketCreated },
  };
}

function makeHandler({
  operationsUrl, intakeToken, signingSecret, accountId, mode = 'native', now = Date.now, fetch = globalThis.fetch,
}: ZendeskWebhookOptions): RequestListener {
  const operations = new URL(operationsUrl);
  if (operations.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(operations.hostname) ||
      operations.pathname !== '/' || operations.username || operations.password || operations.search || operations.hash) {
    throw new Error('DALEEL_OPERATIONS_URL requires a literal loopback HTTP origin');
  }
  if (!isAccessToken(intakeToken)) throw new Error('DALEEL_INTAKE_TOKEN requires a valid route intake token');
  if (typeof signingSecret !== 'string' || !/^[!-~]{16,256}$/.test(signingSecret)) {
    throw new Error('DALEEL_ZENDESK_SIGNING_SECRET requires the webhook signing secret');
  }
  if (typeof accountId !== 'string' || !accountIdentifier.test(accountId) || !Number.isSafeInteger(Number(accountId))) {
    throw new Error('DALEEL_ZENDESK_ACCOUNT_ID requires a Zendesk account ID');
  }
  if (mode !== 'native' && mode !== 'trigger') throw new Error('DALEEL_ZENDESK_MODE requires native or trigger');
  const path = mode === 'trigger' ? ZENDESK_TICKET_CREATED_TRIGGER_PATH : ZENDESK_TICKET_CREATED_PATH;
  const projectEvent = mode === 'trigger' ? projectTriggerEvent : projectNativeEvent;
  const intake = new URL('/v1/operations/intake', operations);

  return async (request, response) => {
    try {
      if (request.url !== path) throw new HttpInputError(404, 'NOT_FOUND');
      if (request.method !== 'POST') throw new HttpInputError(405, 'METHOD_NOT_ALLOWED');
      const timestamp = singleHeader(request, 'x-zendesk-webhook-signature-timestamp');
      const signature = singleHeader(request, 'x-zendesk-webhook-signature');
      const signatureTime = parseTime(timestamp);
      if (!timestamp || !signature || !/^[A-Za-z0-9+/]{43}=$/.test(signature) ||
          !Number.isFinite(signatureTime) || Math.abs(now() - signatureTime) > maxSignatureAgeMs) {
        throw new HttpInputError(403, 'INVALID_SIGNATURE');
      }
      const raw = await readRawJson(request);
      const expected = createHmac('sha256', signingSecret).update(timestamp).update(raw).digest('base64');
      if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
        throw new HttpInputError(403, 'INVALID_SIGNATURE');
      }
      const job = projectEvent(parseEvent(raw), accountId);

      let status: number | undefined;
      try {
        const accepted = await fetch(intake, {
          method: 'POST',
          headers: { authorization: `Bearer ${intakeToken}`, 'content-type': 'application/json' },
          body: JSON.stringify(job),
          redirect: 'error',
          signal: AbortSignal.timeout(3_000),
        });
        status = accepted.status;
        void accepted.body?.cancel().catch(() => {});
      } catch {
        // Zendesk retries 503 responses with a short Retry-After header.
      }
      if (status === 201 || status === 200) {
        return sendJson(response, status === 201 ? 202 : 200, { accepted: true, duplicate: status === 200 });
      }
      if (status === 409) throw new HttpInputError(422, 'EVENT_CONFLICT');
      if (status === 422) throw new HttpInputError(422, 'TICKET_OUTSIDE_DATA_SCOPE');
      if (status === 410) throw new HttpInputError(410, 'ROUTE_CLOSED');
      response.setHeader('retry-after', '5');
      throw new HttpInputError(503, 'OPERATIONS_UNAVAILABLE');
    } catch (error) {
      sendHttpError(response, error);
    }
  };
}

export async function listenZendeskWebhook(options: ZendeskWebhookOptions): Promise<HttpServer | HttpsServer> {
  const { host = '127.0.0.1', port = 4412, tls } = options;
  if (!tls && host !== '127.0.0.1' && host !== '::1') throw new Error('A non-loopback Zendesk webhook listener requires TLS');
  if (tls && (!tls.key || !tls.cert)) throw new Error('The Zendesk webhook requires both a TLS key and certificate');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid Zendesk webhook port');
  const handler = makeHandler(options);
  const httpOptions = { headersTimeout: 4_000, requestTimeout: 5_000, connectionsCheckingInterval: 500 };
  const server = tls ? createHttpsServer({ ...tls, ...httpOptions }, handler) : createHttpServer(httpOptions, handler);
  server.maxRequestsPerSocket = 100;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.off('error', reject); resolve(); });
  });
  return server;
}
