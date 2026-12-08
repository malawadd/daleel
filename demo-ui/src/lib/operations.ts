import type { JobStatus, OpsAction, OpsActionResult, OpsAuditEvent, OpsAuditPage, OpsJob, OpsQueuePage, OpsRoute, OpsSnapshot } from '../../../src/operations/types.js';
import type { SignedHandoverEvidence } from '../../../src/operations/evidence.js';
import { MAX_SIGNED_SUPPLIER_RECEIPT_BYTES } from '../../../src/types.js';

export type {
	FixtureStage, JobResolution, JobStatus, OpsAction, OpsActionResult, OpsAuditEvent, OpsAuditPage, OpsAuditQuery,
	OpsJob, OpsQueuePage, OpsQueueQuery, OpsReview, OpsRoute, OpsRouteLifecycle, OpsSnapshot
} from '../../../src/operations/types.js';
export type { RoutePolicy } from '../../../src/policy.js';
export type { SignedHandoverEvidence } from '../../../src/operations/evidence.js';
export { MAX_SIGNED_SUPPLIER_RECEIPT_BYTES };

const actionTypes = ['connect', 'enqueue', 'observe', 'approve', 'release', 'pause', 'drain-route', 'retire-route', 'resolve', 'reconcile', 'fixture-advance'] as const;
const statuses = ['queued', 'held', 'dispatching', 'delivered', 'uncertain', 'closed'] as const satisfies readonly JobStatus[];

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isJobStatus(status: unknown): status is JobStatus {
	return statuses.some((item) => item === status);
}

function isOpsJob(value: unknown): value is OpsJob {
	return record(value) && typeof value.id === 'string' && typeof value.routeId === 'string' &&
		typeof value.subject === 'string' && typeof value.requestId === 'string' && isJobStatus(value.status) &&
		typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt);
}

export function isOpsQueuePage(value: unknown): value is OpsQueuePage {
	if (!record(value) || !Array.isArray(value.jobs) || !value.jobs.every(isOpsJob) || !record(value.counts)) return false;
	const counts = value.counts;
	return (value.nextCursor === null || typeof value.nextCursor === 'string' && value.nextCursor.length > 0) &&
		statuses.every((key) => typeof counts[key] === 'number' && Number.isSafeInteger(counts[key]) && counts[key] >= 0);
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

export function evidenceFilename(routeId: string): string {
	return `daleel-handover-${routeId.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 64)}.json`;
}

export function isOpsAction(value: unknown): value is OpsAction {
	return record(value) && typeof value.type === 'string' && actionTypes.some((type) => type === value.type);
}

export function isCompactSupplierReceipt(value: unknown): value is string {
	return typeof value === 'string' && value.length <= MAX_SIGNED_SUPPLIER_RECEIPT_BYTES && value === value.trim() &&
		/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value);
}

export function isOpsSnapshot(value: unknown): value is OpsSnapshot {
	return record(value) && (value.mode === 'fixture' || value.mode === 'testnet') &&
		Array.isArray(value.routes) && value.routes.every((item) => record(item) && typeof item.id === 'string' &&
			typeof item.name === 'string' && typeof item.paused === 'boolean' && record(item.policy) && record(item.policy.enrollment) &&
			(item.lifecycle === undefined || item.lifecycle === 'active' || item.lifecycle === 'draining' || item.lifecycle === 'retired')) &&
		Array.isArray(value.jobs) && value.jobs.every(isOpsJob) &&
		Array.isArray(value.audit) && value.audit.every(isOpsAuditEvent);
}

export function isOpsActionResult(value: unknown): value is OpsActionResult {
	return record(value) && typeof value.message === 'string' && isOpsSnapshot(value.snapshot);
}

export function defaultOperationsRoute(routes: readonly OpsRoute[]): OpsRoute | undefined {
	return routes.find((route) => (route.lifecycle ?? 'active') === 'active') ?? routes.find((route) => route.lifecycle === 'draining') ?? routes[0];
}

export function routeState(route: OpsRoute): 'retired' | 'paused' | 'ready' | 'held' | 'unavailable' {
	if (route.lifecycle === 'retired') return 'retired';
	if (route.paused) return 'paused';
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
	CHAIN_HISTORY_UNVERIFIED: 'The intervening authority history could not be verified.',
	CHAIN_HISTORY_CATCHING_UP: 'Daleel is checking finalized chain history.',
	ENROLLMENT_UNVERIFIED: 'The enrolled owner and key could not be confirmed.',
	REVIEW_REQUIRED: 'Review the current operator before releasing any job.',
	REAUTHORIZATION_REQUIRED: 'Review the current operator before releasing any job.',
	SUCCESSOR_NOT_APPROVED: 'This route has no approval for the successor.',
	BINDING_CHANGED: 'The runtime key changed after approval.',
	BINDING_UNVERIFIED: 'The attached runtime key could not be verified.',
	ROUTE_PAUSED: 'An operator paused this supplier route.',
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
