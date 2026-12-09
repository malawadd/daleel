import { createServer } from 'node:http';
import type { IncomingMessage, RequestListener, Server, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { Held } from '../authority.js';
import { attachRequestDrain, type DrainingHttpServer } from '../http-drain.js';
import { HttpInputError, accessTokenFrom, readJsonRequest, sendJson, tokensMatch } from '../http.js';
import { hasExactKeys, isAccessToken, isContextValue, isRecord, MAX_JOB_BYTES } from '../protocol.js';
import { MAX_SIGNED_SUPPLIER_RECEIPT_BYTES } from '../types.js';
import { MAX_OPERATIONS_INTAKE_REQUEST_BYTES } from './intake-contract.js';
import { mayPerformOperationsAction, operationsOperatorIdentity, parseOperationsOperators, requireDistinctSuccessorOperators } from './operators.js';
import type { OperationsOperatorCredential, OperationsOperatorIdentity } from './operators.js';
import { OperationsError } from './service.js';
import type { DaleelOperations } from './service.js';
import { OperationsStoreError } from './store.js';
import { isOperationsRequestId, isOperationsWorkspaceRevision, jobStatuses } from './types.js';
import type { JobStatus, OpsAction, OpsAuditQuery, OpsQueueQuery } from './types.js';
import { OperationsWorkspaceChanges } from './workspace-changes.js';

const base = '/v1/operations';
const jobUuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

interface IntakeBinding { token: string; routeId: string }
type ReplaceIntakeBindings = (bindings: readonly IntakeBinding[]) => void;
type OperationsHttpHandler = RequestListener & { replaceIntakeBindings: ReplaceIntakeBindings };

export type OperationsHttpOptions = {
  service: DaleelOperations;
  intake?: readonly IntakeBinding[];
} & (
  | { operatorToken: string; operators?: never }
  | { operatorToken?: never; operators: readonly OperationsOperatorCredential[] }
);

export type OperationsListenOptions = OperationsHttpOptions & {
  host?: '127.0.0.1' | '::1';
  port?: number;
};

interface OperatorSession {
  token: string;
  actor: string;
  identity: OperationsOperatorIdentity;
  namedOperatorId?: string;
}

function invalidAction(): never {
  throw new OperationsError(400, 'INVALID_ACTION', 'The operation or one of its fields is invalid.');
}

function invalidQuery(): never {
  throw new OperationsError(400, 'INVALID_QUERY', 'Check the filters, page size, and cursor.');
}

function validateParameters(query: URLSearchParams, allowed: readonly string[]): void {
  const names = [...query.keys()];
  if (names.length !== new Set(names).size || names.some((name) => !allowed.includes(name))) invalidQuery();
}

function parseIntakeStatusQuery(query: URLSearchParams): { jobId: string } | { requestId: string } {
  const jobId = query.get('jobId');
  const requestId = query.get('requestId');
  if (query.size === 1) {
    if (jobId !== null && jobUuid.test(jobId)) return { jobId };
    if (isOperationsRequestId(requestId)) return { requestId };
  }
  throw new OperationsError(400, 'INVALID_QUERY', 'Provide one job UUID or one source request ID.');
}

function pageLimit(query: URLSearchParams): number | undefined {
  const limit = query.get('limit');
  if (limit === null) return undefined;
  if (!/^(?:[1-9][0-9]?|100)$/.test(limit)) invalidQuery();
  return Number(limit);
}

function parseQueueQuery(query: URLSearchParams): OpsQueueQuery {
  validateParameters(query, ['routeId', 'status', 'limit', 'cursor']);
  const routeId = query.get('routeId') ?? undefined;
  const status = query.get('status') ?? undefined;
  if ((routeId !== undefined && !isContextValue(routeId)) ||
      (status !== undefined && !jobStatuses.includes(status as JobStatus))) invalidQuery();
  return { routeId, status: status as JobStatus | undefined, limit: pageLimit(query), cursor: query.get('cursor') ?? undefined };
}

function parseAuditQuery(query: URLSearchParams): OpsAuditQuery {
  validateParameters(query, ['routeId', 'jobId', 'limit', 'cursor']);
  const routeId = query.get('routeId') ?? undefined;
  const jobId = query.get('jobId') ?? undefined;
  if ((routeId !== undefined && !isContextValue(routeId)) || (jobId !== undefined && !isContextValue(jobId))) invalidQuery();
  return { routeId, jobId, limit: pageLimit(query), cursor: query.get('cursor') ?? undefined };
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
      check(['name', 'policy', 'supplierToken', ...(Object.hasOwn(body, 'intakeContract') ? ['intakeContract'] : [])]);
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
    case 'stage-successor-endpoint':
      check(['routeId', 'reviewId', 'origin', 'supplierToken', 'note']);
      text('routeId', 'reviewId', 'origin', 'supplierToken', 'note');
      break;
    case 'cancel-successor-endpoint':
      check(['routeId', 'successorEndpointId', 'note']);
      text('routeId', 'successorEndpointId', 'note');
      break;
    case 'approve':
      check(['routeId', 'reviewId', 'note', ...(Object.hasOwn(body, 'successorEndpointId') ? ['successorEndpointId'] : [])]);
      text('routeId', 'reviewId', 'note');
      if (Object.hasOwn(body, 'successorEndpointId')) text('successorEndpointId');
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
    case 'drain-route':
    case 'retire-route':
      check(['routeId', 'note']);
      text('routeId', 'note');
      break;
    case 'resolve':
      check(['jobId', 'resolution', 'note', ...(Object.hasOwn(body, 'receiptId') ? ['receiptId'] : [])]);
      text('jobId', 'note');
      if (body.resolution !== 'closed' && body.resolution !== 'completed') invalidAction();
      if (Object.hasOwn(body, 'receiptId')) text('receiptId');
      break;
    case 'reconcile':
      check(['jobId', 'signedReceipt']);
      text('jobId', 'signedReceipt');
      if (!isContextValue(body.jobId) || typeof body.signedReceipt !== 'string' ||
          Buffer.byteLength(body.signedReceipt, 'utf8') > MAX_SIGNED_SUPPLIER_RECEIPT_BYTES) invalidAction();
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
  if (error instanceof OperationsError) {
    if (error.code === 'INTAKE_BUSY') response.setHeader('retry-after', '1');
    return sendJson(response, error.status, { error: error.code, message: error.message });
  }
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
      ROUTE_DRAINING: [410, 'This supplier route is draining and no longer accepts new jobs.'],
      ROUTE_RETIRED: [410, 'This supplier route is retired.'],
      ROUTE_NOT_DRAINING: [409, 'Begin draining the supplier route before retiring it.'],
      ROUTE_HAS_OPEN_JOBS: [409, 'Finish, close, or reconcile all open jobs on this route before retiring it.'],
      INVALID_ROUTE_LIFECYCLE: [400, 'Choose draining or retired for the route.'],
      JOB_NOT_FOUND: [404, 'That job does not exist in the selected route.'],
      INVALID_PAYLOAD: [400, 'The job payload must be valid JSON within the size limit.'],
      INVALID_INTAKE_CONTRACT: [400, 'Use a valid version 1 intake contract with supported fields and string limits.'],
      INTAKE_CONTRACT_MISMATCH: [422, 'The job payload does not match the route intake contract.'],
      INVALID_SUBJECT: [400, 'The job subject is invalid or too large.'],
      INVALID_LIMIT: [400, 'The page size must be from 1 to 100.'],
      INVALID_QUEUE_STATUS: [400, 'Choose a supported queue status.'],
      INVALID_CURSOR: [400, 'The cursor is invalid for the current filters.'],
      HANDOVER_APPROVAL_NOT_FOUND: [404, 'No handover approval matches that event ID on this route.'],
      NO_HANDOVER_EVIDENCE: [409, 'Approve a handover on this route before exporting evidence.'],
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

function validatedIntakeBindings(bindings: readonly IntakeBinding[], operatorTokens: readonly string[]): IntakeBinding[] {
  const tokens = new Set(operatorTokens);
  return Array.from(bindings, (binding) => {
    const { token, routeId } = binding ?? {};
    if (!isAccessToken(token) || !isContextValue(routeId) || tokens.has(token)) {
      throw new Error('Operations operator and route intake tokens must be valid and distinct');
    }
    tokens.add(token);
    return { token, routeId };
  });
}

function configureOperatorSessions(requireDistinctSuccessorReleaser: boolean, operatorToken?: string,
  operators?: readonly OperationsOperatorCredential[]): OperatorSession[] {
  if (operators !== undefined) {
    if (operatorToken !== undefined) throw new Error('Choose named Operations operators or a shared operator token.');
    const credentials = parseOperationsOperators(operators);
    if (requireDistinctSuccessorReleaser) requireDistinctSuccessorOperators(credentials);
    return credentials.map(({ id, role, token }) => ({
      token,
      actor: `operator:${id}`,
      identity: operationsOperatorIdentity({ id, role }),
      namedOperatorId: id,
    }));
  }
  if (requireDistinctSuccessorReleaser) requireDistinctSuccessorOperators();
  if (!isAccessToken(operatorToken)) throw new Error('A valid Operations operator token is required.');
  return [{ token: operatorToken, actor: 'operator', identity: operationsOperatorIdentity({ id: 'legacy', role: 'admin' }) }];
}

function accessOperator(request: IncomingMessage, sessions: readonly OperatorSession[]): OperatorSession {
  const token = accessTokenFrom(request);
  const operator = sessions.find((session) => tokensMatch(token, session.token));
  if (!operator) throw new HttpInputError(401, 'UNAUTHORIZED');
  return operator;
}

function rejectReadOnlyMethod(response: ServerResponse): void {
  response.writeHead(405, { allow: 'GET', 'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  response.end(JSON.stringify({ error: 'METHOD_NOT_ALLOWED', message: 'Read this endpoint with GET.' }));
}

export function createOperationsHttpHandler(
  { service, operatorToken, operators, intake = [] }: OperationsHttpOptions, shutdown?: AbortSignal,
): OperationsHttpHandler {
  const sessions = configureOperatorSessions(service.requiresDistinctSuccessorReleaser, operatorToken, operators);
  const workspaceChanges = new OperationsWorkspaceChanges(() => service.workspaceGeneration());
  const operatorTokens = sessions.map(({ token }) => token);
  let intakeBindings = validatedIntakeBindings(intake, operatorTokens);
  const handle: RequestListener = async (request, response) => {
    try {
      const target = request.url ?? '';
      const queryStart = target.indexOf('?');
      const path = queryStart === -1 ? target : target.slice(0, queryStart);
      if (target === `${base}/intake`) {
        if (request.method !== 'POST') throw new HttpInputError(405, 'METHOD_NOT_ALLOWED');
        const binding = accessIntake(request, intakeBindings);
        const body = await readJsonRequest(request, MAX_OPERATIONS_INTAKE_REQUEST_BYTES);
        if (!isRecord(body) || !hasExactKeys(body, ['requestId', 'subject', 'payload']) ||
            typeof body.requestId !== 'string' || typeof body.subject !== 'string') return invalidAction();
        validatePayload(body.payload);
        const result = await service.enqueueIntake({ routeId: binding.routeId, requestId: body.requestId, subject: body.subject, payload: body.payload }, `integration:${binding.routeId}`);
        return sendJson(response, result.duplicate ? 200 : 201, { id: result.job.id, status: result.job.status, duplicate: result.duplicate });
      }
      if (path === `${base}/intake/status`) {
        const { routeId } = accessIntake(request, intakeBindings);
        if (request.method !== 'GET') return rejectReadOnlyMethod(response);
        const query = parseIntakeStatusQuery(new URLSearchParams(queryStart === -1 ? '' : target.slice(queryStart + 1)));
        const status = 'jobId' in query ? service.intakeStatus(routeId, query.jobId) : service.intakeStatusByRequestId(routeId, query.requestId);
        if (!status) throw new OperationsError(404, 'JOB_NOT_FOUND', 'No job matches that ID for this intake credential.');
        return sendJson(response, 200, status);
      }
      if (path === `${base}/intake/contract` || path === `${base}/intake/binding`) {
        const { routeId } = accessIntake(request, intakeBindings);
        if (request.method !== 'GET') return rejectReadOnlyMethod(response);
        if (queryStart !== -1) invalidQuery();
        const info = path === `${base}/intake/binding` ? service.intakeBinding(routeId) : service.intakeContract(routeId);
        if (!info) throw new OperationsError(404, 'ROUTE_NOT_FOUND', 'That supplier route does not exist.');
        return sendJson(response, 200, info);
      }
      if (path !== `${base}/snapshot` && path !== `${base}/action` && path !== `${base}/queue` &&
          path !== `${base}/evidence` && path !== `${base}/audit` && path !== `${base}/operator` &&
          path !== `${base}/fleet` && path !== `${base}/job` && path !== `${base}/changes`) throw new HttpInputError(404, 'NOT_FOUND');
      const { actor, identity, namedOperatorId } = accessOperator(request, sessions);
      const query = new URLSearchParams(queryStart === -1 ? '' : target.slice(queryStart + 1));
      if (path === `${base}/changes`) {
        if (request.method !== 'GET') return rejectReadOnlyMethod(response);
        validateParameters(query, ['after']);
        const after = query.get('after');
        if (after !== null && !isOperationsWorkspaceRevision(after)) invalidQuery();
        const disconnect = new AbortController();
        const close = () => disconnect.abort();
        response.once('close', close);
        if (response.destroyed) close();
        try {
          const signal = shutdown ? AbortSignal.any([disconnect.signal, shutdown]) : disconnect.signal;
          const revision = await workspaceChanges.wait(after ?? undefined, signal);
          if (!revision) throw new OperationsError(429, 'WORKSPACE_WATCH_BUSY', 'Too many workspaces are waiting for updates.');
          if (!response.destroyed) return sendJson(response, 200, { revision });
          return;
        } catch (error) {
          if (shutdown?.aborted && !response.destroyed) {
            response.setHeader('connection', 'close');
            throw new OperationsError(503, 'OPERATIONS_UNAVAILABLE', 'The Operations service is shutting down.');
          }
          throw error;
        } finally {
          response.off('close', close);
        }
      }
      if (path === `${base}/operator`) {
        if (request.method !== 'GET') return rejectReadOnlyMethod(response);
        validateParameters(query, []);
        return sendJson(response, 200, identity);
      }
      if (path === `${base}/fleet`) {
        if (request.method !== 'GET') return rejectReadOnlyMethod(response);
        if (queryStart !== -1) invalidQuery();
        return sendJson(response, 200, service.fleet());
      }
      if (path === `${base}/queue`) {
        if (request.method !== 'GET') throw new HttpInputError(405, 'METHOD_NOT_ALLOWED');
        return sendJson(response, 200, service.queue(parseQueueQuery(query)));
      }
      if (path === `${base}/job`) {
        if (request.method !== 'GET') return rejectReadOnlyMethod(response);
        validateParameters(query, ['routeId', 'jobId', 'requestId']);
        const routeId = query.get('routeId');
        const jobId = query.get('jobId');
        const requestId = query.get('requestId');
        if (!isContextValue(routeId) || query.size !== 2) invalidQuery();
        const job = jobId !== null && jobUuid.test(jobId) ? service.job(routeId, jobId)
          : isOperationsRequestId(requestId) ? service.jobByRequestId(routeId, requestId)
          : invalidQuery();
        if (!job) throw new OperationsError(404, 'JOB_NOT_FOUND', 'That job does not exist in the selected route.');
        return sendJson(response, 200, job);
      }
      if (path === `${base}/audit`) {
        if (request.method !== 'GET') throw new HttpInputError(405, 'METHOD_NOT_ALLOWED');
        return sendJson(response, 200, service.audit(parseAuditQuery(query)));
      }
      if (path === `${base}/evidence`) {
        if (request.method !== 'GET') throw new HttpInputError(405, 'METHOD_NOT_ALLOWED');
        validateParameters(query, ['routeId', 'approvalEventId']);
        const routeId = query.get('routeId');
        if (!isContextValue(routeId)) invalidQuery();
        const selected = query.get('approvalEventId');
        const approvalEventId = selected === null ? undefined : Number(selected);
        if (selected !== null && (!/^[1-9][0-9]{0,15}$/.test(selected) || !Number.isSafeInteger(approvalEventId))) invalidQuery();
        return sendJson(response, 200, service.handoverEvidence(routeId, approvalEventId));
      }
      validateParameters(query, ['summary']);
      const summary = query.get('summary');
      if (summary !== null && summary !== 'compact' && !(summary === 'workspace' && path === `${base}/snapshot`)) invalidQuery();
      const compact = summary === 'compact';
      if (path === `${base}/snapshot` && request.method === 'GET') {
        return sendJson(response, 200, service.snapshot(summary === 'workspace' ? 'workspace' : compact));
      }
      if (path !== `${base}/action` || request.method !== 'POST') throw new HttpInputError(405, 'METHOD_NOT_ALLOWED');
      const action = parseAction(await readJsonRequest(request, MAX_JOB_BYTES + 8192));
      if (!mayPerformOperationsAction(identity.role, action)) {
        throw new OperationsError(403, 'OPERATOR_FORBIDDEN', 'Your operator role does not allow this action.');
      }
      if (action.type === 'approve' && service.requiresDistinctSuccessorReleaser &&
          !sessions.some((session) => session.namedOperatorId !== namedOperatorId && session.identity.allowedActions.includes('release'))) {
        throw new OperationsError(403, 'SECOND_OPERATOR_REQUIRED', 'A different named operator must be authorized to release work.');
      }
      return sendJson(response, 200, await service.act(action, actor, compact, namedOperatorId));
    } catch (error) { sendError(response, error); }
  };
  return Object.assign(handle, {
    replaceIntakeBindings(bindings: readonly IntakeBinding[]): void {
      if (shutdown?.aborted) throw new Error('Operations is shutting down');
      intakeBindings = validatedIntakeBindings(bindings, operatorTokens);
    },
  });
}

export type OperationsHttpServer = DrainingHttpServer<Server> & { replaceIntakeBindings: ReplaceIntakeBindings };

export async function listenOperationsHttp({ host = '127.0.0.1', port = 4410, ...options }: OperationsListenOptions): Promise<OperationsHttpServer> {
  if ((host !== '127.0.0.1' && host !== '::1') || !Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new Error('Operations requires a literal loopback address and a valid port');
  }
  const watchShutdown = new AbortController();
  const handler = createOperationsHttpHandler(options, watchShutdown.signal);
  const server = attachRequestDrain(createServer({ requestTimeout: 20_000, headersTimeout: 5_000 }), handler,
    { error: 'OPERATIONS_UNAVAILABLE', message: 'The Operations service is shutting down.' });
  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    if (watchShutdown.signal.aborted) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.once('close', () => { sockets.delete(socket); });
  });
  const closeAfterHandlers = server.closeAfterHandlers.bind(server);
  server.closeAfterHandlers = () => {
    const closed = closeAfterHandlers();
    watchShutdown.abort();
    // An unused speculative connection has no accepted request to drain.
    for (const socket of sockets) if (socket.bytesRead === 0) socket.destroy();
    return closed;
  };
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.off('error', reject); resolve(); });
  });
  return Object.assign(server, { replaceIntakeBindings: handler.replaceIntakeBindings });
}
