import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createServer as createHttpServer, type RequestListener, type Server as HttpServer } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer, type ServerOptions as HttpsServerOptions } from 'node:https';
import { HttpInputError, sendHttpError, sendJson } from '../http.js';
import { isRecord } from '../protocol.js';
import { intakeEndpoint, parseWebhookJson, readRawJson, singleHeader } from './webhook-intake.js';

export const DIXA_TAG_ADDED_PATH = '/webhooks/dixa/tag-added';
const tagAdded = 'CONVERSATION_TAG_ADDED';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const dixaSignature = /^t=([1-9][0-9]{12}),[ \t]*v1=([a-f0-9]{64})$/i;
const maxBodyBytes = 512 * 1024;
const maxDeliveryAgeMs = 10 * 60 * 1000;
const maxFutureSkewMs = 5 * 60 * 1000;

export interface DixaWebhookOptions {
  operationsUrl: string;
  intakeToken: string;
  signingSecret: string;
  subscriptionId: string;
  organizationId: string;
  tag: string;
  queueId?: string;
  host?: string;
  port?: number;
  tls?: Required<Pick<HttpsServerOptions, 'key' | 'cert'>>;
  now?: () => number;
  fetch?: typeof globalThis.fetch;
}

function normalizedId(value: unknown): string | undefined {
  return typeof value === 'string' && uuid.test(value) ? value.toLowerCase() : undefined;
}

function validTag(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value === value.trim() &&
    Buffer.byteLength(value, 'utf8') <= 96 && !/[\u0000-\u001f\u007f]/.test(value);
}

function projectEvent(event: unknown, organizationId: string, tag: string, queueId?: string) {
  if (!isRecord(event) || !isRecord(event.organization)) throw new HttpInputError(400, 'INVALID_DIXA_EVENT');
  if (normalizedId(event.organization.id) !== organizationId) throw new HttpInputError(403, 'ORGANIZATION_MISMATCH');
  if (event.event_fqn !== tagAdded || typeof event.event_version !== 'string' || !/^[a-z0-9._-]{1,32}$/i.test(event.event_version) ||
      !isRecord(event.data) || !validTag(event.data.tag) ||
      !isRecord(event.data.conversation)) throw new HttpInputError(400, 'INVALID_DIXA_TAG_EVENT');
  const eventId = normalizedId(event.event_id);
  const conversationId = normalizedId(event.data.conversation.csid);
  if (!eventId || !conversationId) throw new HttpInputError(400, 'INVALID_DIXA_TAG_EVENT');
  const queue = event.data.conversation.queue;
  if (event.data.tag !== tag || (queueId && (!isRecord(queue) || normalizedId(queue.id) !== queueId))) return;

  const eventDigest = createHash('sha256').update(organizationId + ':' + eventId).digest('hex');
  return {
    requestId: `dixa:${eventDigest}`,
    subject: `Dixa conversation ${conversationId}`,
    payload: { conversationId, eventType: tagAdded },
  };
}

function makeHandler({
  operationsUrl, intakeToken, signingSecret, subscriptionId, organizationId, tag, queueId,
  now = Date.now, fetch = globalThis.fetch,
}: DixaWebhookOptions): RequestListener {
  const intake = intakeEndpoint(operationsUrl, intakeToken);
  if (typeof signingSecret !== 'string' || !/^(?:[a-f0-9]{2}){16,128}$/i.test(signingSecret)) {
    throw new Error('DALEEL_DIXA_SIGNING_SECRET requires Dixa’s hex-encoded subscription secret');
  }
  const secret = Buffer.from(signingSecret, 'hex');
  const subscription = normalizedId(subscriptionId);
  const organization = normalizedId(organizationId);
  const allowedQueue = normalizedId(queueId);
  if (!subscription) throw new Error('DALEEL_DIXA_SUBSCRIPTION_ID requires the Dixa webhook subscription UUID');
  if (!organization) throw new Error('DALEEL_DIXA_ORGANIZATION_ID requires the Dixa organization UUID');
  if (!validTag(tag)) throw new Error('DALEEL_DIXA_TAG requires the dedicated Dixa tag name');
  if (queueId !== undefined && !allowedQueue) throw new Error('DALEEL_DIXA_QUEUE_ID requires a Dixa queue UUID');

  return async (request, response) => {
    try {
      if (request.url !== DIXA_TAG_ADDED_PATH) throw new HttpInputError(404, 'NOT_FOUND');
      if (request.method !== 'POST') throw new HttpInputError(405, 'METHOD_NOT_ALLOWED');
      const deadline = AbortSignal.timeout(4_000);
      const [, timestamp, received] = singleHeader(request, 'x-dixa-signature')?.match(dixaSignature) ?? [];
      if (!timestamp || !received) throw new HttpInputError(403, 'INVALID_SIGNATURE');
      if (normalizedId(singleHeader(request, 'x-dixa-subscription-id')) !== subscription) {
        throw new HttpInputError(403, 'SUBSCRIPTION_MISMATCH');
      }

      const raw = await readRawJson(request, maxBodyBytes);
      const expected = createHmac('sha256', secret).update(timestamp + '.').update(raw).digest();
      if (!timingSafeEqual(expected, Buffer.from(received, 'hex'))) throw new HttpInputError(403, 'INVALID_SIGNATURE');
      const age = now() - Number(timestamp);
      if (age > maxDeliveryAgeMs || age < -maxFutureSkewMs) throw new HttpInputError(403, 'INVALID_DELIVERY_TIME');
      const job = projectEvent(parseWebhookJson(raw), organization, tag, allowedQueue);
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
      } catch { /* Return 503 so Dixa can redeliver after a transient outage. */ }
      if (status === 201 || status === 200) return sendJson(response, 200, { accepted: true, duplicate: status === 200 });
      if (status === 409) throw new HttpInputError(422, 'EVENT_CONFLICT');
      if (status === 422) throw new HttpInputError(422, 'CONVERSATION_OUTSIDE_DATA_SCOPE');
      if (status === 410) throw new HttpInputError(410, 'ROUTE_CLOSED');
      throw new HttpInputError(503, 'OPERATIONS_UNAVAILABLE');
    } catch (error) {
      sendHttpError(response, error);
    }
  };
}

export async function listenDixaWebhook(options: DixaWebhookOptions): Promise<HttpServer | HttpsServer> {
  const { host = '127.0.0.1', port = 4414, tls } = options;
  if (!tls && host !== '127.0.0.1' && host !== '::1') throw new Error('A non-loopback Dixa webhook listener requires TLS');
  if (tls && (!tls.key || !tls.cert)) throw new Error('A Dixa webhook requires both a TLS key and certificate');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid Dixa webhook port');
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
