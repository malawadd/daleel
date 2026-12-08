import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createServer as createHttpServer, type RequestListener, type Server as HttpServer } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer, type ServerOptions as HttpsServerOptions } from 'node:https';
import { HttpInputError, sendHttpError, sendJson } from '../http.js';
import { isRecord } from '../protocol.js';
import { intakeEndpoint, parseWebhookJson, postWebhookIntake, readRawJson, singleHeader } from './webhook-intake.js';

export const STANDARD_WEBHOOKS_PATH = '/webhooks/standard-webhooks';
const deliveryIdPattern = /^[\x21-\x2d\x2f-\x7e]{1,128}$/;
const sourceIdPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const eventTypePattern = /^[a-z0-9][a-z0-9_.-]{0,95}$/i;
const resourceIdPattern = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
const modelVersionPattern = /^[a-f0-9]{64}$/;
const dodoPaymentSucceeded = 'payment.succeeded';
const deliveryToleranceSeconds = 300;
const maxBodyBytes = 512 * 1024;
const maxOperationsSubjectBytes = 160;

export type StandardWebhooksSource =
  | { profile: 'canonical'; sourceId: string; eventType: string }
  | { profile: 'dodo'; sourceId: string; businessId: string }
  | { profile: 'replicate'; sourceId: string; modelVersion: string };

export interface StandardWebhooksOptions {
  operationsUrl: string;
  intakeToken: string;
  signingSecret: string;
  source: StandardWebhooksSource;
  host?: string;
  port?: number;
  tls?: Required<Pick<HttpsServerOptions, 'key' | 'cert'>>;
  now?: () => number;
  fetch?: typeof globalThis.fetch;
}

function matches(input: unknown, pattern: RegExp): input is string {
  return typeof input === 'string' && pattern.exec(input)?.[0] === input;
}

function sourceProjector(source: StandardWebhooksSource) {
  if (!source || !matches(source.sourceId, sourceIdPattern)) {
    throw new Error('DALEEL_STANDARD_WEBHOOKS_SOURCE_ID requires a lowercase stable source name');
  }
  switch (source.profile) {
    case 'canonical': {
      const { eventType } = source;
      if (!matches(eventType, eventTypePattern)) {
        throw new Error('DALEEL_STANDARD_WEBHOOKS_EVENT_TYPE requires one canonical event type');
      }
      return (event: Record<string, unknown>) => {
        if (!matches(event.type, eventTypePattern)) throw new HttpInputError(400, 'INVALID_WEBHOOK_EVENT');
        if (event.type !== eventType) return;
        const id = isRecord(event.data) ? event.data.id : undefined;
        if (!matches(id, resourceIdPattern)) throw new HttpInputError(400, 'INVALID_WEBHOOK_EVENT');
        return { eventType, resourceId: id };
      };
    }
    case 'dodo': {
      const { businessId } = source;
      if (!matches(businessId, resourceIdPattern)) {
        throw new Error('DALEEL_STANDARD_WEBHOOKS_BUSINESS_ID requires a Dodo Payments business ID');
      }
      return (event: Record<string, unknown>) => {
        if (!matches(event.type, eventTypePattern) || !matches(event.business_id, resourceIdPattern)) {
          throw new HttpInputError(400, 'INVALID_WEBHOOK_EVENT');
        }
        if (event.business_id !== businessId) throw new HttpInputError(403, 'SOURCE_SCOPE_MISMATCH');
        if (event.type !== dodoPaymentSucceeded) return;
        if (!isRecord(event.data) || event.data.payload_type !== 'Payment' || !matches(event.data.payment_id, resourceIdPattern)) {
          throw new HttpInputError(400, 'INVALID_WEBHOOK_EVENT');
        }
        return { eventType: dodoPaymentSucceeded, resourceId: event.data.payment_id };
      };
    }
    case 'replicate': {
      const { modelVersion } = source;
      if (!matches(modelVersion, modelVersionPattern)) {
        throw new Error('DALEEL_STANDARD_WEBHOOKS_MODEL_VERSION requires a 64-character lowercase model version');
      }
      return (event: Record<string, unknown>) => {
        if (!matches(event.status, eventTypePattern)) throw new HttpInputError(400, 'INVALID_WEBHOOK_EVENT');
        if (event.status !== 'succeeded' && event.status !== 'failed' && event.status !== 'canceled') return;
        if (event.version !== modelVersion) return;
        if (!matches(event.id, resourceIdPattern)) throw new HttpInputError(400, 'INVALID_WEBHOOK_EVENT');
        return { eventType: `prediction.${event.status}`, resourceId: event.id };
      };
    }
    default:
      throw new Error('DALEEL_STANDARD_WEBHOOKS_PROFILE must be canonical, dodo, or replicate');
  }
}

function signingKey(secret: string, allowUnprefixed: boolean): Buffer {
  if (typeof secret === 'string') {
    const encoded = secret.startsWith('whsec_') ? secret.slice(6) : allowUnprefixed ? secret : '';
    if (matches(encoded, /^[A-Za-z0-9+/]{32,88}={0,2}$/)) {
      const key = Buffer.from(encoded, 'base64');
      if (key.length >= 24 && key.length <= 64 && key.toString('base64') === encoded) return key;
    }
  }
  throw new Error('DALEEL_STANDARD_WEBHOOKS_SIGNING_SECRET requires a Standard Webhooks symmetric signing key');
}

function makeHandler({
  operationsUrl, intakeToken, signingSecret, source, now = Date.now, fetch,
}: StandardWebhooksOptions): RequestListener {
  const intake = intakeEndpoint(operationsUrl, intakeToken);
  const project = sourceProjector(source);
  const { sourceId } = source;
  const secret = signingKey(signingSecret, source.profile === 'dodo');
  return async (request, response) => {
    try {
      if (request.url !== STANDARD_WEBHOOKS_PATH) throw new HttpInputError(404, 'NOT_FOUND');
      if (request.method !== 'POST') throw new HttpInputError(405, 'METHOD_NOT_ALLOWED');
      const deadline = AbortSignal.timeout(4_000);
      const id = singleHeader(request, 'webhook-id');
      const timestamp = singleHeader(request, 'webhook-timestamp');
      const signature = singleHeader(request, 'webhook-signature');
      if (!matches(id, deliveryIdPattern) || !matches(timestamp, /^[1-9]\d{0,11}$/) ||
          !signature || signature.length > 1024) throw new HttpInputError(403, 'INVALID_SIGNATURE');

      const raw = await readRawJson(request, maxBodyBytes);
      const digest = createHmac('sha256', secret).update(`${id}.${timestamp}.`).update(raw).digest('base64');
      const expected = Buffer.from(`v1,${digest}`, 'ascii');
      if (!signature.split(' ').some((candidate) =>
        matches(candidate, /^v1,[A-Za-z0-9+/]{43}=$/) && timingSafeEqual(expected, Buffer.from(candidate, 'ascii')))) {
        throw new HttpInputError(403, 'INVALID_SIGNATURE');
      }
      const age = Math.floor(now() / 1_000) - Number(timestamp);
      if (!Number.isFinite(age) || Math.abs(age) > deliveryToleranceSeconds) {
        throw new HttpInputError(403, 'INVALID_DELIVERY_TIME');
      }
      const event = parseWebhookJson(raw);
      if (!isRecord(event)) throw new HttpInputError(400, 'INVALID_WEBHOOK_EVENT');
      const work = project(event);
      if (!work) return sendJson(response, 200, { accepted: false, ignored: true });

      const identity = createHash('sha256').update(sourceId).update('\0').update(id).digest('hex');
      const label = `${sourceId} ${work.eventType}`;
      const labelLimit = maxOperationsSubjectBytes - work.resourceId.length - 1;
      const job = {
        requestId: `standard-webhooks:${identity}`,
        subject: `${label.slice(0, labelLimit).trimEnd()} ${work.resourceId}`,
        payload: { sourceId, ...work },
      };
      let status: number | undefined;
      try {
        const signal = AbortSignal.any([deadline, AbortSignal.timeout(2_500)]);
        const accepted = await postWebhookIntake(intake, intakeToken, JSON.stringify(job), signal, fetch);
        status = accepted.status;
        void accepted.body?.cancel().catch(() => {});
      } catch { /* The producer can retry if Operations intake is temporarily unavailable. */ }
      if (status === 201 || status === 200) return sendJson(response, 200, { accepted: true, duplicate: status === 200 });
      if (status === 409) throw new HttpInputError(422, 'EVENT_CONFLICT');
      if (status === 422) throw new HttpInputError(422, 'EVENT_OUTSIDE_DATA_SCOPE');
      if (status === 410) throw new HttpInputError(410, 'ROUTE_CLOSED');
      throw new HttpInputError(503, 'OPERATIONS_UNAVAILABLE');
    } catch (error) {
      sendHttpError(response, error);
    }
  };
}

export async function listenStandardWebhooks(options: StandardWebhooksOptions): Promise<HttpServer | HttpsServer> {
  const { host = '127.0.0.1', port = 4419, tls } = options;
  if (!tls && host !== '127.0.0.1' && host !== '::1') {
    throw new Error('A non-loopback Standard Webhooks listener requires TLS');
  }
  if (tls && (!tls.key || !tls.cert)) throw new Error('Standard Webhooks requires both a TLS key and certificate');
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error('Invalid Standard Webhooks port');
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
