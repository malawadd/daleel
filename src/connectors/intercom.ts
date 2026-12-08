import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createServer as createHttpServer, type RequestListener, type Server as HttpServer } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer, type ServerOptions as HttpsServerOptions } from 'node:https';
import { HttpInputError, sendHttpError, sendJson } from '../http.js';
import { isRecord } from '../protocol.js';
import { intakeEndpoint, parseWebhookJson, readRawJson, singleHeader } from './webhook-intake.js';

export const INTERCOM_TICKET_CREATED_PATH = '/webhooks/intercom/ticket-created';
const ticketCreated = 'ticket.created';
const intercomId = /^[A-Za-z0-9._-]{1,96}$/;
const maxBodyBytes = 512 * 1024;
const maxEventAgeMs = 24 * 60 * 60 * 1000;
const maxFutureSkewMs = 5 * 60 * 1000;

export interface IntercomWebhookOptions {
  operationsUrl: string;
  intakeToken: string;
  clientSecret: string;
  appId: string;
  ticketTypeId: string;
  host?: string;
  port?: number;
  tls?: Required<Pick<HttpsServerOptions, 'key' | 'cert'>>;
  now?: () => number;
  fetch?: typeof globalThis.fetch;
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && intercomId.test(value);
}

function projectNotification(event: unknown, appId: string, ticketTypeId: string, now: number) {
  if (!isRecord(event) || event.type !== 'notification_event' || !isRecord(event.data) ||
      !isRecord(event.data.item)) throw new HttpInputError(400, 'INVALID_NOTIFICATION');
  if (event.app_id !== appId) throw new HttpInputError(403, 'APP_MISMATCH');
  const item = event.data.item;
  if (event.topic === 'ping' && item.type === 'ping') return undefined;
  if (event.topic !== ticketCreated || event.data.type !== 'notification_event_data' ||
      !isId(event.id) || item.type !== 'ticket' || !isId(item.id) || !isRecord(item.ticket_type) ||
      item.ticket_type.type !== 'ticket_type' || !isId(item.ticket_type.id)) {
    throw new HttpInputError(400, 'INVALID_TICKET_CREATED');
  }
  if (typeof event.created_at !== 'number' || !Number.isSafeInteger(event.created_at) || event.created_at < 1) {
    throw new HttpInputError(400, 'INVALID_NOTIFICATION');
  }
  const age = now - event.created_at * 1000;
  if (age > maxEventAgeMs || age < -maxFutureSkewMs) throw new HttpInputError(403, 'INVALID_NOTIFICATION_TIME');
  if (item.ticket_type.id !== ticketTypeId) return undefined;
  const eventDigest = createHash('sha256').update(JSON.stringify([appId, event.id])).digest('hex');
  return {
    requestId: `intercom:${eventDigest}`,
    subject: `Intercom ticket #${item.id}`,
    payload: { ticketId: item.id, eventType: ticketCreated },
  };
}

function makeHandler({
  operationsUrl, intakeToken, clientSecret, appId, ticketTypeId, now = Date.now, fetch = globalThis.fetch,
}: IntercomWebhookOptions): RequestListener {
  const intake = intakeEndpoint(operationsUrl, intakeToken);
  if (typeof clientSecret !== 'string' || !/^[!-~]{16,256}$/.test(clientSecret)) {
    throw new Error('DALEEL_INTERCOM_CLIENT_SECRET requires the Intercom app client secret');
  }
  if (!isId(appId)) throw new Error('DALEEL_INTERCOM_APP_ID requires the Intercom notification app ID');
  if (!isId(ticketTypeId)) throw new Error('DALEEL_INTERCOM_TICKET_TYPE_ID requires the dedicated ticket type ID');
  return async (request, response) => {
    try {
      if (request.url !== INTERCOM_TICKET_CREATED_PATH) throw new HttpInputError(404, 'NOT_FOUND');
      if (request.method !== 'POST') throw new HttpInputError(405, 'METHOD_NOT_ALLOWED');
      const deadline = AbortSignal.timeout(4_000);
      const signature = singleHeader(request, 'x-hub-signature');
      if (!signature || !/^sha1=[a-fA-F0-9]{40}$/.test(signature)) throw new HttpInputError(403, 'INVALID_SIGNATURE');
      const raw = await readRawJson(request, maxBodyBytes);
      const expected = createHmac('sha1', clientSecret).update(raw).digest();
      if (!timingSafeEqual(expected, Buffer.from(signature.slice(5), 'hex'))) {
        throw new HttpInputError(403, 'INVALID_SIGNATURE');
      }
      const job = projectNotification(parseWebhookJson(raw), appId, ticketTypeId, now());
      if (!job) return sendJson(response, 200, { accepted: false, ignored: true });

      let status: number | undefined;
      try {
        const accepted = await fetch(intake, {
          method: 'POST', redirect: 'error',
          headers: { authorization: `Bearer ${intakeToken}`, 'content-type': 'application/json' },
          body: JSON.stringify(job),
          signal: AbortSignal.any([deadline, AbortSignal.timeout(2_500)]),
        });
        status = accepted.status;
        void accepted.body?.cancel().catch(() => {});
      } catch { /* A transient local outage requests an Intercom retry. */ }
      if (status === 201 || status === 200) {
        return sendJson(response, status === 201 ? 202 : 200, { accepted: true, duplicate: status === 200 });
      }
      if (status === 409) throw new HttpInputError(422, 'EVENT_CONFLICT');
      if (status === 422) throw new HttpInputError(422, 'TICKET_OUTSIDE_DATA_SCOPE');
      if (status === 410) throw new HttpInputError(410, 'ROUTE_CLOSED');
      throw new HttpInputError(503, 'OPERATIONS_UNAVAILABLE');
    } catch (error) {
      sendHttpError(response, error);
    }
  };
}

export async function listenIntercomWebhook(options: IntercomWebhookOptions): Promise<HttpServer | HttpsServer> {
  const { host = '127.0.0.1', port = 4413, tls } = options;
  if (!tls && host !== '127.0.0.1' && host !== '::1') throw new Error('A non-loopback Intercom webhook listener requires TLS');
  if (tls && (!tls.key || !tls.cert)) throw new Error('The Intercom webhook requires both a TLS key and certificate');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid Intercom webhook port');
  const handler = makeHandler(options);
  const httpOptions = { headersTimeout: 3_000, requestTimeout: 4_000, connectionsCheckingInterval: 250 };
  const server = tls ? createHttpsServer({ ...tls, ...httpOptions }, handler) : createHttpServer(httpOptions, handler);
  server.maxRequestsPerSocket = 100;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.off('error', reject); resolve(); });
  });
  return server;
}
