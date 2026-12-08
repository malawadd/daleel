import type { JobStatus, OpsAction, OpsActionResult, OpsAuditEvent, OpsAuditPage, OpsJob, OpsQueuePage, OpsRoute, OpsSnapshot, OpsSuccessorCanary, OpsSuccessorEndpoint } from '../../../src/operations/types.js';
import type { SignedHandoverEvidence } from '../../../src/operations/evidence.js';
import type { OpsIntakeContract, OpsIntakeField } from '../../../src/operations/intake-contract.js';
import type { OperationsOperatorIdentity, OperationsPermission } from '../../../src/operations/operators.js';
import { MAX_SIGNED_SUPPLIER_RECEIPT_BYTES } from '../../../src/types.js';

export type {
	FixtureStage, JobResolution, JobStatus, OpsAction, OpsActionResult, OpsAuditEvent, OpsAuditPage, OpsAuditQuery,
	OpsJob, OpsQueuePage, OpsQueueQuery, OpsReview, OpsRoute, OpsRouteLifecycle, OpsSnapshot, OpsSuccessorCanary, OpsSuccessorEndpoint
} from '../../../src/operations/types.js';
export type { RoutePolicy } from '../../../src/policy.js';
export type { SignedHandoverEvidence } from '../../../src/operations/evidence.js';
export type { OpsIntakeContract, OpsIntakeField, OpsIntakeFieldType } from '../../../src/operations/intake-contract.js';
export type { OperationsOperatorIdentity, OperationsPermission } from '../../../src/operations/operators.js';
export { isOperationsRequestId } from '../../../src/operations/types.js';
export { MAX_SIGNED_SUPPLIER_RECEIPT_BYTES };

const actionTypes = ['connect', 'enqueue', 'observe', 'stage-successor-endpoint', 'cancel-successor-endpoint', 'approve',
	'release', 'pause', 'drain-route', 'retire-route', 'resolve', 'reconcile', 'fixture-advance'] as const;
const permissions = [...actionTypes, 'resume'] as const satisfies readonly OperationsPermission[];
const namedOperatorId = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const statuses = ['queued', 'held', 'dispatching', 'delivered', 'uncertain', 'closed'] as const satisfies readonly JobStatus[];
export const intakeFieldTypes = ['string', 'number', 'boolean'] as const;
export const defaultIntakeStringLimit = 256;
export const intakeFieldName = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;

export function sampleIntakePayload(contract?: OpsIntakeContract): Record<string, string | number | boolean> {
	if (!contract) return { ticketId: '5158', eventType: 'ticket.created' };
	const fieldLimits = new Map(contract.fields.map(({ name, maxBytes }) => [name, maxBytes]));
	const salesforce = fieldLimits.get('ticketId') === 18 && fieldLimits.get('eventType') === 23;
	let eventType = 'ticket.created';
	if (fieldLimits.has('conversationId')) eventType = 'CONVERSATION_TAG_ADDED';
	else if (fieldLimits.has('issueId')) eventType = 'issue.created';
	else if (fieldLimits.has('resourceId')) eventType = 'task.ready';
	else if (salesforce) eventType = 'salesforce.case.created';
	else if (fieldLimits.get('ticketId') === 20 && fieldLimits.get('eventType') === 32) eventType = 'jira:issue_created';
	const samples: Record<string, string> = {
		ticketId: salesforce ? '500000000000001AAA' : '5158', conversationId: '00000000-0000-4000-8000-000000000001',
		issueId: '00000000-0000-4000-8000-000000000002', sourceId: 'partner-triage', resourceId: 'task_004', eventType
	};
	return Object.fromEntries(contract.fields.filter((field) => field.required).map((field) => {
		if (field.type === 'number') return [field.name, 1];
		if (field.type === 'boolean') return [field.name, false];
		const example = Object.hasOwn(samples, field.name) ? samples[field.name] : 'example';
		return [field.name, example.slice(0, field.maxBytes ?? defaultIntakeStringLimit)];
	}));
}

export type OperationsView = 'overview' | 'queue' | 'routes' | 'activity';
export type QueueFilter = 'all' | JobStatus;
export type WorkspaceScope = { view: OperationsView; routeId: string; filter: QueueFilter };
export type OperationsFleetSummary = {
	capturedAt: number;
	routes: { routeId: string; counts: Record<JobStatus, number>; oldestOpenAt: number | null }[];
};
export type OperationsLiveWorkspace = {
	snapshot: OpsSnapshot;
	operator: OperationsOperatorIdentity | null;
	queue: OpsQueuePage | null;
	fleet: OperationsFleetSummary | null;
};

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isJobStatus(status: unknown): status is JobStatus {
	return statuses.some((item) => item === status);
}

export function readWorkspaceScope(search: Pick<URLSearchParams, 'get'>): WorkspaceScope {
	const requestedView = search.get('view');
	const view = requestedView === 'overview' || requestedView === 'routes' || requestedView === 'activity' ? requestedView : 'queue';
	const requestedStatus = search.get('status');
	const routeId = search.get('route') ?? '';
	return { view, routeId: /^[\x21-\x7e]{1,256}$/.test(routeId) ? routeId : '', filter: isJobStatus(requestedStatus) ? requestedStatus : 'all' };
}

export function workspaceHref({ view, routeId, filter }: WorkspaceScope): string {
	const params = new URLSearchParams();
	if (view !== 'queue') params.set('view', view);
	if (routeId && (view === 'queue' || view === 'activity')) params.set('route', routeId);
	if (view === 'queue' && filter !== 'all') params.set('status', filter);
	const search = params.toString();
	return search ? `/operations?${search}` : '/operations';
}

export function isOpsJob(value: unknown): value is OpsJob {
	return record(value) && typeof value.id === 'string' && typeof value.routeId === 'string' &&
		typeof value.subject === 'string' && typeof value.requestId === 'string' && isJobStatus(value.status) &&
		typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt);
}

export function isOpsQueuePage(value: unknown): value is OpsQueuePage {
	return record(value) && Array.isArray(value.jobs) && value.jobs.every(isOpsJob) && isStatusCounts(value.counts) &&
		(value.nextCursor === null || typeof value.nextCursor === 'string' && value.nextCursor.length > 0);
}

function isStatusCounts(value: unknown): value is Record<JobStatus, number> {
	return record(value) && statuses.every((key) => typeof value[key] === 'number' && Number.isSafeInteger(value[key]) && value[key] >= 0);
}

export function isOperationsFleetSummary(value: unknown): value is OperationsFleetSummary {
	return record(value) && typeof value.capturedAt === 'number' && Number.isFinite(value.capturedAt) &&
		Array.isArray(value.routes) && value.routes.every((item) => record(item) && typeof item.routeId === 'string' &&
			isStatusCounts(item.counts) && (item.oldestOpenAt === null || typeof item.oldestOpenAt === 'number' && Number.isFinite(item.oldestOpenAt)));
}

export function isOperationsLiveWorkspace(value: unknown): value is OperationsLiveWorkspace {
	return record(value) && isOpsSnapshot(value.snapshot) &&
		(value.operator === null || isOperationsOperatorIdentity(value.operator)) &&
		(value.queue === null || isOpsQueuePage(value.queue)) &&
		(value.fleet === null || isOperationsFleetSummary(value.fleet));
}

function isOpsAuditEvent(value: unknown): value is OpsAuditEvent {
	return record(value) && Number.isSafeInteger(value.id) && typeof value.at === 'number' && Number.isFinite(value.at) &&
		typeof value.type === 'string' && typeof value.actor === 'string' && typeof value.routeId === 'string';
}

export function isOpsAuditPage(value: unknown): value is OpsAuditPage {
	return record(value) && Array.isArray(value.events) && value.events.every(isOpsAuditEvent) &&
		(value.nextCursor === null || typeof value.nextCursor === 'string' && value.nextCursor.length > 0);
}

export function isOpsEvidenceEnvelope(value: unknown): value is SignedHandoverEvidence {
	return record(value) && value.schema === 'daleel-handover-evidence-envelope/v1' &&
		['publicKey', 'fingerprint', 'body', 'signature'].every((key) => typeof value[key] === 'string' && value[key].length > 0);
}

export function evidenceFilename(routeId: string, approvalEventId?: number): string {
	const route = routeId.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 64);
	return `daleel-handover-${route}${approvalEventId === undefined ? '' : `-approval-${approvalEventId}`}.json`;
}

export function isOpsAction(value: unknown): value is OpsAction {
	return record(value) && typeof value.type === 'string' && actionTypes.some((type) => type === value.type) &&
		(value.type !== 'connect' || !Object.hasOwn(value, 'intakeContract') || isOpsIntakeContract(value.intakeContract));
}

function isOpsIntakeField(value: unknown): value is OpsIntakeField {
	if (!record(value) || typeof value.name !== 'string' || !intakeFieldName.test(value.name) || typeof value.required !== 'boolean' ||
		!intakeFieldTypes.some((type) => type === value.type)) return false;
	const hasLimit = Object.hasOwn(value, 'maxBytes');
	return Object.keys(value).length === (hasLimit ? 4 : 3) && (!hasLimit || value.type === 'string' &&
		typeof value.maxBytes === 'number' && Number.isSafeInteger(value.maxBytes) && value.maxBytes >= 1 && value.maxBytes <= 1024);
}

export function isOpsIntakeContract(value: unknown): value is OpsIntakeContract {
	if (!record(value) || Object.keys(value).length !== 2 || value.version !== 1 || !Array.isArray(value.fields) ||
		value.fields.length < 1 || value.fields.length > 64 || !value.fields.every(isOpsIntakeField)) return false;
	return new Set(value.fields.map((field) => field.name)).size === value.fields.length;
}

export function intakePayloadIssue(contract: OpsIntakeContract, payload: unknown): string | undefined {
	if (!record(payload)) return 'Enter one JSON object with the declared payload fields.';
	const declared = new Set(contract.fields.map((field) => field.name));
	if (Object.keys(payload).some((key) => !declared.has(key))) return 'Remove fields outside this route’s intake contract.';
	for (const field of contract.fields) {
		if (!Object.hasOwn(payload, field.name)) {
			if (field.required) return `Add the required field ${field.name}.`;
			continue;
		}
		const value = payload[field.name];
		if (typeof value !== field.type) return `Use a ${field.type} for ${field.name}.`;
		if (typeof value === 'number' && !Number.isFinite(value)) return `Use a finite number for ${field.name}.`;
		const limit = field.maxBytes ?? defaultIntakeStringLimit;
		if (typeof value === 'string' && new TextEncoder().encode(value).byteLength > limit) return `Use at most ${limit} UTF-8 bytes for ${field.name}.`;
	}
}

function isIntakeContractDigest(value: unknown): value is string {
	return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
}

export function isOperationsOperatorIdentity(value: unknown): value is OperationsOperatorIdentity {
	return record(value) && Object.keys(value).length === 3 && typeof value.id === 'string' && namedOperatorId.test(value.id) &&
		(value.role === 'admin' || value.role === 'reviewer' || value.role === 'dispatcher' || value.role === 'observer') &&
		Array.isArray(value.allowedActions) && value.allowedActions.every((entry) => permissions.some((permission) => entry === permission));
}

function isTwoPersonRelease(value: unknown): boolean {
	return record(value) && Object.keys(value).length === 1 && (value.approverId === null || typeof value.approverId === 'string' && namedOperatorId.test(value.approverId));
}

function isSuccessorEndpoint(value: unknown): value is OpsSuccessorEndpoint {
	return record(value) && Object.keys(value).length === 8 && typeof value.id === 'string' && typeof value.origin === 'string' &&
		typeof value.stagedAt === 'number' && Number.isFinite(value.stagedAt) && typeof value.expiresAt === 'number' && Number.isFinite(value.expiresAt) &&
		typeof value.owner === 'string' && typeof value.keyHex === 'string' && typeof value.custodyEpoch === 'string' && typeof value.bindingRevision === 'string';
}

const canaryJobPhases = ['dispatching', 'retry_pre_send', 'awaiting_receipt', 'verified', 'blocked'] as const;

function isSuccessorCanary(value: unknown): value is OpsSuccessorCanary {
	if (!record(value) || typeof value.approvalEventId !== 'number' || !Number.isSafeInteger(value.approvalEventId) || value.approvalEventId < 1) return false;
	if (value.phase === 'awaiting_selection') return value.jobId === undefined;
	return canaryJobPhases.some((phase) => phase === value.phase) && typeof value.jobId === 'string' && value.jobId.length > 0;
}

function isQueueHold(value: unknown): value is NonNullable<OpsRoute['queueHold']> {
	return record(value) && typeof value.reason === 'string' && value.reason.length > 0 &&
		typeof value.remainingQueued === 'number' && Number.isSafeInteger(value.remainingQueued) && value.remainingQueued >= 0;
}

export function actionPermission(action: OpsAction): OperationsPermission {
	return action.type === 'pause' && action.paused === false ? 'resume' : action.type;
}

export const operatorRoleLabels = { admin: 'Administrator', reviewer: 'Reviewer', dispatcher: 'Dispatcher', observer: 'Observer' } as const;

export function isCompactSupplierReceipt(value: unknown): value is string {
	return typeof value === 'string' && value.length <= MAX_SIGNED_SUPPLIER_RECEIPT_BYTES && value === value.trim() &&
		/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value);
}

export function isOpsSnapshot(value: unknown): value is OpsSnapshot {
	return record(value) && (value.mode === 'fixture' || value.mode === 'testnet') &&
		Array.isArray(value.routes) && value.routes.every((item) => record(item) && typeof item.id === 'string' &&
			typeof item.name === 'string' && typeof item.paused === 'boolean' && record(item.policy) && record(item.policy.enrollment) &&
			(item.lifecycle === undefined || item.lifecycle === 'active' || item.lifecycle === 'draining' || item.lifecycle === 'retired') &&
			(item.twoPersonRelease === undefined || isTwoPersonRelease(item.twoPersonRelease)) &&
			(item.successorCanary === undefined || isSuccessorCanary(item.successorCanary)) &&
			(item.queueHold === undefined || isQueueHold(item.queueHold)) &&
			(item.pendingSuccessorEndpoint === undefined || isSuccessorEndpoint(item.pendingSuccessorEndpoint)) &&
			(item.intakeContract === undefined ? item.intakeContractDigest === undefined : isOpsIntakeContract(item.intakeContract) && isIntakeContractDigest(item.intakeContractDigest))) &&
		Array.isArray(value.jobs) && value.jobs.every(isOpsJob) &&
		Array.isArray(value.audit) && value.audit.every(isOpsAuditEvent);
}

export function isOpsActionResult(value: unknown): value is OpsActionResult {
	return record(value) && typeof value.message === 'string' && isOpsSnapshot(value.snapshot);
}

export function defaultOperationsRoute(routes: readonly OpsRoute[]): OpsRoute | undefined {
	return routes.find((route) => (route.lifecycle ?? 'active') === 'active') ?? routes.find((route) => route.lifecycle === 'draining') ?? routes[0];
}

export function activeOpsSupplierOrigin(route: OpsRoute): string {
	return route.policy.reviewedApproval?.origin ?? route.policy.origin;
}

export function canarySelectionLimit(canary: OpsSuccessorCanary | undefined, batchLimit: number): number {
	if (!canary || canary.phase === 'verified') return batchLimit;
	return canary.phase === 'awaiting_selection' || canary.phase === 'retry_pre_send' ? 1 : 0;
}

export function canaryAllowsJob(canary: OpsSuccessorCanary | undefined, jobId: string): boolean {
	return !canary || canary.phase === 'verified' || canary.phase === 'awaiting_selection' ||
		(canary.phase === 'retry_pre_send' && canary.jobId === jobId);
}

export function canaryReleaseProblem(canary: OpsSuccessorCanary | undefined, jobs: readonly string[]): string | null {
	if (!canary || canary.phase === 'verified') return null;
	if (canary.phase === 'dispatching') return 'Wait for the canary delivery to finish.';
	if (canary.phase === 'awaiting_receipt' || canary.phase === 'blocked') return 'A verified signed canary receipt is required before releasing more jobs.';
	if (jobs.length === 1 && canaryAllowsJob(canary, jobs[0])) return null;
	return canary.phase === 'retry_pre_send' ? 'Select the same canary job for retry.' : 'Select one job for the canary delivery.';
}

export function observedOwnershipTransfer(route: OpsRoute): boolean {
	const review = route.review;
	const previous = route.policy.reviewedApproval;
	const previousOwner = previous?.owner ?? route.policy.enrollment.owner;
	const previousEpoch = previous?.custodyEpoch ?? `enrollment:${route.policy.enrollment.checkpoint.hash}`;
	return Boolean(review?.keyHex && review.owner !== previousOwner && review.custodyEpoch !== previousEpoch);
}

export function successorEndpointStatus(route: OpsRoute, now: number): 'ready' | 'expired' | 'stale' | null {
	const { pendingSuccessorEndpoint: endpoint, review } = route;
	if (!endpoint) return null;
	if (endpoint.expiresAt <= now) return 'expired';
	if (!review || endpoint.owner !== review.owner || endpoint.keyHex !== review.keyHex ||
		endpoint.custodyEpoch !== review.custodyEpoch || endpoint.bindingRevision !== review.bindingRevision ||
		!observedOwnershipTransfer(route)) return 'stale';
	return 'ready';
}

export function parseSuccessorOrigin(value: string, allowLoopbackHttp: boolean): string {
	let origin: URL;
	try { origin = new URL(value.trim()); }
	catch { throw new Error('Enter the successor’s HTTPS origin.'); }
	const local = allowLoopbackHttp && origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
	if ((!local && origin.protocol !== 'https:') || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
		throw new Error('Enter the supplier origin only, such as https://supplier.example.com.');
	}
	return origin.origin;
}

export function twoPersonReleaseBlock(route: OpsRoute | undefined, operatorId: string | undefined): 'named-review' | 'different-operator' | null {
	if (!route?.twoPersonRelease || !route.policy.reviewedApproval) return null;
	if (!route.twoPersonRelease.approverId) return 'named-review';
	return route.twoPersonRelease.approverId === operatorId ? 'different-operator' : null;
}

export function routeState(route: OpsRoute): 'retired' | 'paused' | 'ready' | 'held' | 'unavailable' {
	if (route.lifecycle === 'retired') return 'retired';
	if (route.paused) return 'paused';
	if (route.queueHold) return 'held';
	return route.review?.status ?? 'unavailable';
}

export const routeLabels = {
	retired: 'Retired', paused: 'Paused', ready: 'Verified', held: 'Held', unavailable: 'Awaiting check'
} as const;

export const jobLabels = {
	queued: 'Queued', held: 'Held', dispatching: 'Dispatching', delivered: 'Delivered',
	uncertain: 'Needs reconciliation', closed: 'Closed'
} as const;

const reasonLabels: Record<string, string> = {
	OWNER_CHANGED: 'Ownership changed after this route was approved.',
	REBIND_REQUIRED: 'The successor must attach a verified runtime key.',
	CHAIN_STATE_UNAVAILABLE: 'The finalized chain could not be checked.',
	CHAIN_STATE_STALE: 'The last finalized chain observation is stale.',
	ROUTE_UNAVAILABLE: 'The supplier route could not be checked.',
	CHAIN_HISTORY_UNVERIFIED: 'The intervening authority history could not be verified.',
	CHAIN_HISTORY_CATCHING_UP: 'Daleel is checking finalized chain history.',
	ENROLLMENT_UNVERIFIED: 'The enrolled owner and key could not be confirmed.',
	REVIEW_REQUIRED: 'Review the current operator before releasing any job.',
	NAMED_HANDOVER_APPROVAL_REQUIRED: 'A named operator must review and approve this supplier binding again.',
	SECOND_OPERATOR_REQUIRED: 'A different named operator must release work under this approval.',
	REAUTHORIZATION_REQUIRED: 'Review the current operator before releasing any job.',
	SUCCESSOR_NOT_APPROVED: 'This route has no approval for the successor.',
	BINDING_CHANGED: 'The runtime key changed after approval.',
	BINDING_UNVERIFIED: 'The attached runtime key could not be verified.',
	ROUTE_PAUSED: 'An operator paused this supplier route.',
	LOCAL_RELEASE_PAUSED: 'An operator paused release on this supplier route.',
	AGENT_INACTIVE: 'The enrolled agent is inactive.',
	POLICY_EXPIRED: 'The route policy expired.',
	REVIEW_EXPIRED: 'The handover approval expired.',
	DELIVERY_RECONCILIATION_REQUIRED: 'Confirm the outcome with the supplier before closing this job.'
};

export function describeReason(value: string | undefined): string {
	if (!value) return 'A fresh authority check is required.';
	if (Object.hasOwn(reasonLabels, value)) return reasonLabels[value];
	if (!/^[A-Z][A-Z0-9_]+$/.test(value)) return value;
	return `${value[0]}${value.slice(1).toLowerCase().replaceAll('_', ' ')}.`;
}

export function auditTitle(value: string): string {
	return value.replaceAll(/[_:. -]+/g, ' ').trim().toLowerCase().replace(/^./, (first) => first.toUpperCase());
}

export function shortened(value: string | null | undefined, head = 10, tail = 6): string {
	return !value ? 'Unavailable' : value.length > head + tail + 1 ? `${value.slice(0, head)}…${value.slice(-tail)}` : value;
}

const dateTime = new Intl.DateTimeFormat('en-GB', {
	timeZone: 'UTC', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false
});

export function timeText(value: number | undefined): string {
	return value === undefined || !Number.isFinite(value) ? 'Unavailable' : dateTime.format(value) + ' UTC';
}

export function elapsedWorkTime(openedAt: number, capturedAt: number): string {
	const minutes = Math.max(0, Math.floor((capturedAt - openedAt) / 60_000));
	const days = Math.floor(minutes / 1440);
	const hours = Math.floor(minutes / 60);
	if (days) return `${days}d ${hours % 24}h`;
	if (hours) return `${hours}h ${minutes % 60}m`;
	return minutes ? `${minutes} min` : 'Under 1 min';
}
