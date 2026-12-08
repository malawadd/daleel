import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createServer as createHttpServer, type RequestListener, type Server as HttpServer } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer, type ServerOptions as HttpsServerOptions } from 'node:https';
import { HttpInputError, sendHttpError, sendJson } from '../http.js';
import { isRecord } from '../protocol.js';
import { intakeEndpoint, parseWebhookJson, postWebhookIntake, readRawJson, singleHeader } from './webhook-intake.js';

export const LINEAR_ISSUE_CREATED_PATH = '/webhooks/linear/issue-created';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const maxBodyBytes = 512 * 1024;
const maxTimestampDifferenceMs = 60_000;

interface LinearScope {
  organizationId: string;
  webhookId: string;
  teamId: string;
}

export interface LinearWebhookOptions extends LinearScope {
  operationsUrl: string;
  intakeToken: string;
  signingSecret: string;
  host?: string;
  port?: number;
  tls?: Required<Pick<HttpsServerOptions, 'key' | 'cert'>>;
  now?: () => number;
  fetch?: typeof globalThis.fetch;
}

function normalizedId(value: unknown): string | undefined {
  return typeof value === 'string' && value.length === 36 && uuid.test(value) ? value.toLowerCase() : undefined;
}

function projectIssue(event: unknown, scope: LinearScope, now: number) {
  if (!isRecord(event) || typeof event.type !== 'string' || typeof event.action !== 'string') {
    throw new HttpInputError(400, 'INVALID_LINEAR_EVENT');
  }
  const sentAt = event.webhookTimestamp;
  if (typeof sentAt !== 'number' || !Number.isSafeInteger(sentAt) || sentAt <= 0 || Math.abs(now - sentAt) > maxTimestampDifferenceMs) {
    throw new HttpInputError(401, 'INVALID_DELIVERY_TIME');
  }
  if (normalizedId(event.organizationId) !== scope.organizationId) throw new HttpInputError(403, 'ORGANIZATION_MISMATCH');
  if (normalizedId(event.webhookId) !== scope.webhookId) throw new HttpInputError(403, 'WEBHOOK_MISMATCH');
  if (event.type !== 'Issue' || event.action !== 'create') return;
  if (!isRecord(event.data)) throw new HttpInputError(400, 'INVALID_LINEAR_ISSUE');
  const teamId = normalizedId(event.data.teamId);
  const issueId = normalizedId(event.data.id);
  if (!teamId || !issueId) throw new HttpInputError(400, 'INVALID_LINEAR_ISSUE');
  if (teamId !== scope.teamId) return;

  const requestKey = createHash('sha256').update(scope.organizationId + ':' + issueId).digest('hex');
  return { requestId: `linear:${requestKey}`, subject: `Linear issue ${issueId}`, payload: { issueId, eventType: 'issue.created' } };
}

function makeHandler({ operationsUrl, intakeToken, signingSecret, organizationId, webhookId, teamId,
  now = Date.now, fetch }: LinearWebhookOptions): RequestListener {
  const intake = intakeEndpoint(operationsUrl, intakeToken);
  if (typeof signingSecret !== 'string' || signingSecret !== signingSecret.trim() || !/^[!-~]{16,256}$/.test(signingSecret)) {
    throw new Error('DALEEL_LINEAR_SIGNING_SECRET requires the Linear webhook signing secret');
  }
  const organization = normalizedId(organizationId);
  const webhook = normalizedId(webhookId);
  const team = normalizedId(teamId);
  if (!organization) throw new Error('DALEEL_LINEAR_ORGANIZATION_ID requires the Linear organization UUID');
  if (!webhook) throw new Error('DALEEL_LINEAR_WEBHOOK_ID requires the Linear webhook UUID');
  if (!team) throw new Error('DALEEL_LINEAR_TEAM_ID requires the Linear team UUID');
  const scope = { organizationId: organization, webhookId: webhook, teamId: team };

  return async (request, response) => {
    try {
      if (request.url !== LINEAR_ISSUE_CREATED_PATH) throw new HttpInputError(404, 'NOT_FOUND');
      if (request.method !== 'POST') throw new HttpInputError(405, 'METHOD_NOT_ALLOWED');
      const deadline = AbortSignal.timeout(4_000);
      const signature = singleHeader(request, 'linear-signature');
      if (signature?.length !== 64 || !/^[a-f0-9]{64}$/i.test(signature)) throw new HttpInputError(401, 'INVALID_SIGNATURE');

      const raw = await readRawJson(request, maxBodyBytes);
      const expected = createHmac('sha256', signingSecret).update(raw).digest();
      if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) throw new HttpInputError(401, 'INVALID_SIGNATURE');
      const job = projectIssue(parseWebhookJson(raw), scope, now());
      if (!job) return sendJson(response, 200, { accepted: false, ignored: true });

      let status: number | undefined;
      try {
        const signal = AbortSignal.any([deadline, AbortSignal.timeout(2_500)]);
        const accepted = await postWebhookIntake(intake, intakeToken, JSON.stringify(job), signal, fetch);
        status = accepted.status;
        void accepted.body?.cancel().catch(() => {});
      } catch { /* The source can retry a transient local outage. */ }
      if (status === 201 || status === 200) return sendJson(response, 200, { accepted: true, duplicate: status === 200 });
      if (status === 409) throw new HttpInputError(422, 'EVENT_CONFLICT');
      if (status === 422) throw new HttpInputError(422, 'ISSUE_OUTSIDE_DATA_SCOPE');
      if (status === 410) throw new HttpInputError(410, 'ROUTE_CLOSED');
      throw new HttpInputError(503, 'OPERATIONS_UNAVAILABLE');
    } catch (error) {
      sendHttpError(response, error);
    }
  };
}

export async function listenLinearWebhook(options: LinearWebhookOptions): Promise<HttpServer | HttpsServer> {
  const { host = '127.0.0.1', port = 4416, tls } = options;
  if (!tls && host !== '127.0.0.1' && host !== '::1') throw new Error('A non-loopback Linear webhook listener requires TLS');
  if (tls && (!tls.key || !tls.cert)) throw new Error('A Linear webhook requires both a TLS key and certificate');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid Linear webhook port');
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
