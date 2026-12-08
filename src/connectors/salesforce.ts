import { createServer as createHttpServer, type RequestListener, type Server as HttpServer } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer, type ServerOptions as HttpsServerOptions } from 'node:https';
import { HttpInputError, sendHttpError, sendJson, tokensMatch } from '../http.js';
import { hasExactKeys, isAccessToken, isRecord } from '../protocol.js';
import { intakeEndpoint, parseWebhookJson, postWebhookIntake, readRawJson, singleHeader } from './webhook-intake.js';

export const SALESFORCE_CASE_CREATED_PATH = '/webhooks/salesforce/case-created';
export const SALESFORCE_CASE_CREATED_SCHEMA = 'daleel.salesforce.case-created.v1';
const eventType = 'salesforce.case.created';
const organizationIdentifier = /^00D[a-z0-9]{15}$/i;
const recordTypeIdentifier = /^012[a-z0-9]{15}$/i;
const caseIdentifier = /^500[a-z0-9]{15}$/i;
const maxBodyBytes = 2048;

export interface SalesforceCaseWebhookOptions {
  operationsUrl: string;
  intakeToken: string;
  flowToken: string;
  organizationId: string;
  recordTypeId: string;
  host?: string;
  port?: number;
  tls?: Required<Pick<HttpsServerOptions, 'key' | 'cert'>>;
  fetch?: typeof globalThis.fetch;
}

function normalizeId(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === 'string' && pattern.test(value) ? value.toUpperCase() : undefined;
}

function projectCase(event: unknown, organizationId: string, recordTypeId: string) {
  if (!isRecord(event) || !hasExactKeys(event, ['schema', 'orgId', 'recordTypeId', 'caseId']) ||
      event.schema !== SALESFORCE_CASE_CREATED_SCHEMA) {
    throw new HttpInputError(400, 'INVALID_CASE_CREATED');
  }
  if (normalizeId(event.orgId, organizationIdentifier) !== organizationId ||
      normalizeId(event.recordTypeId, recordTypeIdentifier) !== recordTypeId) {
    throw new HttpInputError(403, 'SOURCE_NOT_AUTHORIZED');
  }
  const caseId = normalizeId(event.caseId, caseIdentifier);
  if (!caseId) throw new HttpInputError(400, 'INVALID_CASE_CREATED');

  return {
    requestId: `salesforce:${organizationId}:${caseId}`,
    subject: `Salesforce Case ${caseId}`,
    payload: { ticketId: caseId, eventType },
  };
}

function makeHandler({
  operationsUrl, intakeToken, flowToken, organizationId, recordTypeId, fetch,
}: SalesforceCaseWebhookOptions): RequestListener {
  const intake = intakeEndpoint(operationsUrl, intakeToken);
  const organization = normalizeId(organizationId, organizationIdentifier);
  const recordType = normalizeId(recordTypeId, recordTypeIdentifier);
  if (!organization) throw new Error('DALEEL_SALESFORCE_ORG_ID requires an 18-character Salesforce organization ID.');
  if (!recordType) throw new Error('DALEEL_SALESFORCE_RECORD_TYPE_ID requires an 18-character Salesforce record type ID.');
  if (!isAccessToken(flowToken) || flowToken.length < 32 || flowToken === intakeToken) {
    throw new Error('DALEEL_SALESFORCE_FLOW_TOKEN requires a URL-safe secret of at least 32 characters, distinct from the route intake token.');
  }

  return async (request, response) => {
    try {
      if (request.url !== SALESFORCE_CASE_CREATED_PATH) throw new HttpInputError(404, 'NOT_FOUND');
      if (request.method !== 'POST') throw new HttpInputError(405, 'METHOD_NOT_ALLOWED');
      const authorization = singleHeader(request, 'authorization');
      const bearer = authorization?.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : undefined;
      if (!isAccessToken(bearer) || !tokensMatch(bearer, flowToken)) throw new HttpInputError(403, 'SOURCE_NOT_AUTHORIZED');
      const raw = await readRawJson(request, maxBodyBytes);
      const job = projectCase(parseWebhookJson(raw), organization, recordType);

      let status: number | undefined;
      try {
        const accepted = await postWebhookIntake(intake, intakeToken, JSON.stringify(job), AbortSignal.timeout(2_500), fetch);
        status = accepted.status;
        void accepted.body?.cancel().catch(() => {});
      } catch {
        // The Flow fault path can retain the source Case ID for reconciliation.
      }
      if (status === 201 || status === 200) return sendJson(response, 200, { accepted: true, duplicate: status === 200 });
      if (status === 409) throw new HttpInputError(422, 'EVENT_CONFLICT');
      if (status === 422) throw new HttpInputError(422, 'CASE_OUTSIDE_DATA_SCOPE');
      if (status === 410) throw new HttpInputError(410, 'ROUTE_CLOSED');
      throw new HttpInputError(503, 'OPERATIONS_UNAVAILABLE');
    } catch (error) {
      sendHttpError(response, error);
    }
  };
}

export async function listenSalesforceCaseWebhook(options: SalesforceCaseWebhookOptions): Promise<HttpServer | HttpsServer> {
  const { host = '127.0.0.1', port = 4418, tls } = options;
  if (!tls && host !== '127.0.0.1' && host !== '::1') throw new Error('A non-loopback Salesforce callout listener requires TLS');
  if (tls && (!tls.key || !tls.cert)) throw new Error('A Salesforce callout listener requires both a TLS key and certificate');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid Salesforce callout port');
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
