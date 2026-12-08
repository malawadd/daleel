import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { requestOperationsLoopback } from '../../../../src/operations/loopback-http.js';
import { isOperationsWorkspaceRevision } from '../../../../src/operations/types.js';
import {
	isJobStatus, isOperationsFleetSummary, isOperationsOperatorIdentity, isOperationsRequestId, isOpsActionResult, isOpsAuditPage, isOpsEvidenceEnvelope, isOpsJob, isOpsQueuePage, isOpsSnapshot,
	type OperationsFleetSummary, type OperationsOperatorIdentity, type OpsAction, type OpsActionResult, type OpsAuditPage, type OpsAuditQuery, type OpsJob,
	type OpsQueuePage, type OpsQueueQuery, type OpsSnapshot, type SignedHandoverEvidence
} from '../operations.js';

const loopback = ['localhost', '127.0.0.1', '[::1]'];

/** This console acts with the local operator's permissions and must be accessed directly. */
export function isLocalOperationsConsole(url: URL, headers: Headers, getClientAddress: () => string): boolean {
	if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !loopback.includes(url.hostname)) return false;
	if (['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip'].some((name) => headers.has(name))) return false;
	try {
		return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(getClientAddress().toLowerCase());
	} catch {
		return false;
	}
}

export function isOperationsReadAllowed(url: URL, headers: Headers, getClientAddress: () => string): boolean {
	return isLocalOperationsConsole(url, headers, getClientAddress) && isSameOriginOperationsRead(headers, url.origin);
}

export function isSameOriginOperationsRead(headers: Headers, expectedOrigin: string): boolean {
	const origin = headers.get('origin');
	const site = headers.get('sec-fetch-site');
	return (origin === null || origin === expectedOrigin) &&
		(site === null || site === 'same-origin' || site === 'none');
}

async function operationsToken(): Promise<string> {
	const configured = process.env.DALEEL_OPERATIONS_TOKEN?.trim();
	if (configured) return configured;
	const tokenFile = process.env.DALEEL_OPERATIONS_TOKEN_FILE;
	if (tokenFile) return (await readFile(resolve(tokenFile), 'utf8')).trim();
	return 'daleel-operations-local-fixture';
}

type OperationsPath = 'snapshot' | 'action' | 'queue' | 'job' | 'audit' | 'evidence' | 'fleet' | 'operator' | 'changes';

export function operationsLoopbackOrigin(): string {
	const url = new URL(process.env.DALEEL_OPERATIONS_URL || 'http://127.0.0.1:4410');
	if (url.protocol !== 'http:' || !loopback.includes(url.hostname) || url.username || url.password ||
		url.pathname !== '/' || url.search || url.hash) throw new Error('The operations bridge must use a loopback HTTP origin.');
	return url.origin;
}

function bridgeUrl(path: OperationsPath, query: URLSearchParams): URL {
	const endpoint = new URL(`/v1/operations/${path}`, operationsLoopbackOrigin());
	endpoint.search = query.toString();
	return endpoint;
}

export class OperationsBridgeError extends Error {
	constructor(readonly status: number, message: string) { super(message); }
}

async function request(path: OperationsPath, query: URLSearchParams, bearer?: string, action?: OpsAction, signal?: AbortSignal): Promise<unknown> {
	const token = bearer ?? await operationsToken();
	if (!/^[A-Za-z0-9._~-]{16,256}$/.test(token)) throw new Error('The operations bridge operator token is invalid.');
	const timeout = AbortSignal.timeout(path === 'operator' ? 8000 : 70_000);
	const response = await requestOperationsLoopback(bridgeUrl(path, query), {
		method: action ? 'POST' : 'GET',
		headers: {
			authorization: `Bearer ${token}`,
			accept: 'application/json',
			...(action ? { 'content-type': 'application/json' } : {})
		},
		body: action ? JSON.stringify(action) : undefined,
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout
	});
	if ([301, 302, 303, 307, 308].includes(response.status)) {
		await response.body?.cancel();
		throw new Error('The operations service returned a redirect.');
	}
	const data: unknown = await response.json();
	if (!response.ok) {
		if (response.status === 401) {
			throw new OperationsBridgeError(503, 'The console is missing the operations bridge credential.');
		}
		const message = data && typeof data === 'object' && 'message' in data && typeof data.message === 'string'
			? data.message.slice(0, 280) : 'The operations service could not complete the request.';
		throw new OperationsBridgeError(response.status, message);
	}
	return data;
}

export async function readOperationsOperator(bearer?: string, signal?: AbortSignal): Promise<OperationsOperatorIdentity> {
	const identity = await request('operator', new URLSearchParams(), bearer, undefined, signal);
	if (!isOperationsOperatorIdentity(identity)) throw new Error('The operations bridge returned an invalid operator identity.');
	return identity;
}

export async function readOperations(bearer?: string): Promise<OpsSnapshot> {
	const snapshot = await request('snapshot', new URLSearchParams({ summary: 'compact' }), bearer);
	if (!isOpsSnapshot(snapshot)) throw new Error('The operations bridge returned an invalid snapshot.');
	return snapshot;
}

export async function readOperationsWorkspace(bearer?: string, signal?: AbortSignal): Promise<OpsSnapshot> {
	const snapshot = await request('snapshot', new URLSearchParams({ summary: 'workspace' }), bearer, undefined, signal);
	if (!isOpsSnapshot(snapshot)) throw new Error('The operations bridge returned an invalid workspace.');
	return snapshot;
}

export async function readWorkspaceChange(after: string | null, signal: AbortSignal, bearer?: string): Promise<string> {
	const query = after === null ? new URLSearchParams() : new URLSearchParams({ after });
	const change = await request('changes', query, bearer, undefined, signal);
	if (!change || typeof change !== 'object' || !('revision' in change) || Object.keys(change).length !== 1 ||
		!isOperationsWorkspaceRevision(change.revision)) throw new Error('The operations service returned an invalid change notification.');
	return change.revision;
}

export async function readOperationsFleet(bearer?: string, signal?: AbortSignal): Promise<OperationsFleetSummary> {
	const fleet = await request('fleet', new URLSearchParams(), bearer, undefined, signal);
	if (!isOperationsFleetSummary(fleet)) throw new Error('The operations bridge returned an invalid supplier summary.');
	return fleet;
}

export async function writeOperations(action: OpsAction, bearer?: string): Promise<OpsActionResult> {
	const result = await request('action', new URLSearchParams({ summary: 'compact' }), bearer, action);
	if (!isOpsActionResult(result)) throw new Error('The operations bridge returned an invalid action result.');
	return result;
}

function readPagedQuery(query: URLSearchParams, extraFilter: 'status' | 'jobId'): Omit<OpsQueueQuery, 'status'> {
	const allowed = ['routeId', 'limit', 'cursor', extraFilter];
	if ([...query.keys()].some((key) => !allowed.includes(key) || query.getAll(key).length !== 1)) {
		throw new OperationsBridgeError(400, 'Use each filter once.');
	}
	const routeId = query.get('routeId') ?? undefined;
	const limit = query.get('limit') ?? undefined;
	const cursor = query.get('cursor') ?? undefined;
	if (routeId !== undefined && !isContextId(routeId)) throw new OperationsBridgeError(400, 'The supplier route is invalid.');
	if (limit !== undefined && !/^(?:[1-9]|[1-9][0-9]|100)$/.test(limit)) throw new OperationsBridgeError(400, 'Use a page size between 1 and 100.');
	if (cursor !== undefined && !/^[\x21-\x7e]{1,2048}$/.test(cursor)) throw new OperationsBridgeError(400, 'The page cursor is invalid.');
	return { routeId, limit: limit === undefined ? undefined : Number(limit), cursor };
}

export function readQueueQuery(query: URLSearchParams): OpsQueueQuery {
	const options = readPagedQuery(query, 'status');
	const status = query.get('status') ?? undefined;
	if (status !== undefined && !isJobStatus(status)) throw new OperationsBridgeError(400, 'The job status is invalid.');
	return { ...options, status };
}

export function readAuditQuery(query: URLSearchParams): OpsAuditQuery {
	const options = readPagedQuery(query, 'jobId');
	const jobId = query.get('jobId') ?? undefined;
	if (jobId !== undefined && !isContextId(jobId)) throw new OperationsBridgeError(400, 'The job ID is invalid.');
	return { ...options, jobId };
}

type EvidenceQuery = { routeId: string; approvalEventId?: number };

type LiveWorkspaceQuery = { view: 'overview' | 'activity' | 'routes' } |
	{ view: 'queue'; queue?: { routeId: string; status?: OpsQueueQuery['status'] } };

export function readLiveWorkspaceQuery(query: URLSearchParams): LiveWorkspaceQuery {
	const view = query.get('view');
	if (view !== 'queue' && view !== 'overview' && view !== 'activity' && view !== 'routes') {
		throw new OperationsBridgeError(400, 'Select a workspace view.');
	}
	const allowed = view === 'queue' ? ['view', 'routeId', 'status'] : ['view'];
	if ([...query.keys()].some((name) => !allowed.includes(name) || query.getAll(name).length !== 1)) {
		throw new OperationsBridgeError(400, 'Use only the filters for this workspace view.');
	}
	if (view !== 'queue') return { view };
	const routeId = query.get('routeId');
	const status = query.get('status');
	if (routeId === null && status === null) return { view };
	if (routeId === null || !isContextId(routeId)) throw new OperationsBridgeError(400, 'Select one supplier route.');
	if (status !== null && !isJobStatus(status)) throw new OperationsBridgeError(400, 'The job status is invalid.');
	return { view, queue: { routeId, status: status ?? undefined } };
}

export function readEvidenceQuery(query: URLSearchParams): EvidenceQuery {
	const allowed = ['routeId', 'approvalEventId'];
	if ([...query.keys()].some((name) => !allowed.includes(name) || query.getAll(name).length !== 1)) {
		throw new OperationsBridgeError(400, 'Use each evidence filter once.');
	}
	const routeId = query.get('routeId');
	if (routeId === null || !isContextId(routeId)) {
		throw new OperationsBridgeError(400, 'Select one supplier route.');
	}
	const selected = query.get('approvalEventId');
	if (selected === null) return { routeId };
	const approvalEventId = Number(selected);
	if (!/^[1-9][0-9]{0,15}$/.test(selected) || !Number.isSafeInteger(approvalEventId)) {
		throw new OperationsBridgeError(400, 'Select a valid approval event.');
	}
	return { routeId, approvalEventId };
}

function isContextId(value: string): boolean {
	return /^[\x21-\x7e]{1,256}$/.test(value);
}

type JobQuery = { routeId: string } & ({ jobId: string; requestId?: never } | { requestId: string; jobId?: never });

export function readJobQuery(query: URLSearchParams): JobQuery {
	const routeId = query.get('routeId');
	const jobId = query.get('jobId');
	const requestId = query.get('requestId');
	if ([...query.keys()].length === 2 && routeId !== null && isContextId(routeId)) {
		if (jobId !== null && isContextId(jobId)) return { routeId, jobId };
		if (isOperationsRequestId(requestId)) return { routeId, requestId };
	}
	throw new OperationsBridgeError(400, 'Use one job or request ID and its supplier route.');
}

export async function readOperationsJob(query: JobQuery, bearer?: string): Promise<OpsJob> {
	const params = new URLSearchParams({ routeId: query.routeId });
	if (query.jobId !== undefined) params.set('jobId', query.jobId);
	else params.set('requestId', query.requestId);
	const job = await request('job', params, bearer);
	if (!isOpsJob(job) || job.routeId !== query.routeId ||
		(query.jobId !== undefined ? job.id !== query.jobId : job.requestId !== query.requestId)) {
		throw new Error('The operations bridge returned an invalid job.');
	}
	return job;
}

export async function readOperationsAudit({ routeId, jobId, limit, cursor }: OpsAuditQuery, bearer?: string): Promise<OpsAuditPage> {
	const query = new URLSearchParams();
	if (routeId !== undefined) query.set('routeId', routeId);
	if (jobId !== undefined) query.set('jobId', jobId);
	if (limit !== undefined) query.set('limit', String(limit));
	if (cursor !== undefined) query.set('cursor', cursor);
	const page = await request('audit', query, bearer);
	if (!isOpsAuditPage(page)) throw new Error('The operations bridge returned an invalid audit page.');
	return page;
}

export async function readOperationsQueue({ routeId, status, limit, cursor }: OpsQueueQuery, bearer?: string, signal?: AbortSignal): Promise<OpsQueuePage> {
	const query = new URLSearchParams();
	if (routeId !== undefined) query.set('routeId', routeId);
	if (status !== undefined) query.set('status', status);
	if (limit !== undefined) query.set('limit', String(limit));
	if (cursor !== undefined) query.set('cursor', cursor);
	const page = await request('queue', query, bearer, undefined, signal);
	if (!isOpsQueuePage(page) || page.jobs.some((job) => (routeId !== undefined && job.routeId !== routeId) ||
		(status !== undefined && job.status !== status))) throw new Error('The operations bridge returned an invalid queue.');
	return page;
}

export async function readOperationsEvidence({ routeId, approvalEventId }: EvidenceQuery, bearer?: string): Promise<SignedHandoverEvidence> {
	const query = new URLSearchParams({ routeId });
	if (approvalEventId !== undefined) query.set('approvalEventId', String(approvalEventId));
	const envelope = await request('evidence', query, bearer);
	if (!isOpsEvidenceEnvelope(envelope)) throw new Error('The operations bridge returned an invalid evidence envelope.');
	return envelope;
}
