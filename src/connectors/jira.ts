import { createHmac, createSecretKey, timingSafeEqual } from 'node:crypto';
import { createServer as createHttpServer, type RequestListener, type Server as HttpServer } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer, type ServerOptions as HttpsServerOptions } from 'node:https';
import { HttpInputError, sendHttpError, sendJson } from '../http.js';
import { isRecord } from '../protocol.js';
import { intakeEndpoint, parseWebhookJson, postWebhookIntake, readRawJson, singleHeader } from './webhook-intake.js';

export const JIRA_ISSUE_CREATED_PATH = '/webhooks/jira/issue-created';
const issueCreated = 'jira:issue_created';
const jiraId = /^[1-9][0-9]{0,19}$/;
const signatureHeader = /^sha256=([a-fA-F0-9]{64})$/;
const maxBodyBytes = 256 * 1024;

export interface JiraWebhookOptions {
  operationsUrl: string;
  intakeToken: string;
  signingSecret: string;
  projectId: string;
  host?: string;
  port?: number;
  tls?: Required<Pick<HttpsServerOptions, 'key' | 'cert'>>;
  fetch?: typeof globalThis.fetch;
}

function isJiraId(value: unknown): value is string {
  return typeof value === 'string' && jiraId.test(value);
}

function projectEvent(event: unknown, projectId: string) {
  if (!isRecord(event) || typeof event.webhookEvent !== 'string' || !/^[a-z0-9_:]{1,64}$/.test(event.webhookEvent) ||
      typeof event.timestamp !== 'number' || !Number.isSafeInteger(event.timestamp) || event.timestamp <= 0) {
    throw new HttpInputError(400, 'INVALID_JIRA_EVENT');
  }
  if (event.webhookEvent !== issueCreated) return;
  const issue = event.issue;
  if (!isRecord(issue) || !isJiraId(issue.id) || !isRecord(issue.fields) ||
      !isRecord(issue.fields.project) || !isJiraId(issue.fields.project.id)) {
    throw new HttpInputError(400, 'INVALID_JIRA_ISSUE');
  }
  if (issue.fields.project.id !== projectId) return;

  return {
    requestId: `jira:${projectId}:${issue.id}`,
    subject: `Jira issue ${issue.id}`,
    payload: { ticketId: issue.id, eventType: issueCreated },
  };
}

function makeHandler({ operationsUrl, intakeToken, signingSecret, projectId, fetch }: JiraWebhookOptions): RequestListener {
  const intake = intakeEndpoint(operationsUrl, intakeToken);
  if (typeof signingSecret !== 'string' || signingSecret.length < 16 ||
      Buffer.byteLength(signingSecret, 'utf8') > 256 || /[\u0000-\u001f\u007f]/.test(signingSecret)) {
    throw new Error('DALEEL_JIRA_SIGNING_SECRET requires the Jira Cloud admin webhook secret.');
  }
  if (!isJiraId(projectId)) throw new Error('DALEEL_JIRA_PROJECT_ID requires the numeric Jira project ID.');
  const key = createSecretKey(Buffer.from(signingSecret, 'utf8'));

  return async (request, response) => {
    try {
      if (request.url !== JIRA_ISSUE_CREATED_PATH) throw new HttpInputError(404, 'NOT_FOUND');
      if (request.method !== 'POST') throw new HttpInputError(405, 'METHOD_NOT_ALLOWED');
      const signature = singleHeader(request, 'x-hub-signature')?.match(signatureHeader)?.[1];
      if (!signature) throw new HttpInputError(403, 'INVALID_SIGNATURE');
      const raw = await readRawJson(request, maxBodyBytes);
      const expected = createHmac('sha256', key).update(raw).digest();
      if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) throw new HttpInputError(403, 'INVALID_SIGNATURE');
      const job = projectEvent(parseWebhookJson(raw), projectId);
      if (!job) return sendJson(response, 200, { accepted: false, ignored: true });

      let status: number | undefined;
      try {
        const accepted = await postWebhookIntake(intake, intakeToken, JSON.stringify(job), AbortSignal.timeout(2_500), fetch);
        status = accepted.status;
        void accepted.body?.cancel().catch(() => {});
      } catch {
        // A timed-out acknowledgement may follow a durable write. Jira can retry the same signed issue ID.
      }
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

export async function listenJiraWebhook(options: JiraWebhookOptions): Promise<HttpServer | HttpsServer> {
  const { host = '127.0.0.1', port = 4417, tls } = options;
  if (!tls && host !== '127.0.0.1' && host !== '::1') throw new Error('A non-loopback Jira webhook listener requires TLS');
  if (tls && (!tls.key || !tls.cert)) throw new Error('A Jira webhook requires both a TLS key and certificate');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid Jira webhook port');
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
