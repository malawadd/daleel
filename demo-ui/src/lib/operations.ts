import type { OpsAction, OpsActionResult, OpsRoute, OpsSnapshot } from '../../../src/operations/types.js';

export type {
	FixtureStage, JobResolution, JobStatus, OpsAction, OpsActionResult, OpsAuditEvent, OpsJob, OpsReview, OpsRoute, OpsSnapshot
} from '../../../src/operations/types.js';
export type { RoutePolicy } from '../../../src/policy.js';

const actionTypes = ['connect', 'enqueue', 'observe', 'approve', 'release', 'pause', 'resolve', 'fixture-advance'] as const;

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isOpsAction(value: unknown): value is OpsAction {
	return record(value) && typeof value.type === 'string' && actionTypes.some((type) => type === value.type);
}

export function isOpsSnapshot(value: unknown): value is OpsSnapshot {
	return record(value) && (value.mode === 'fixture' || value.mode === 'testnet') &&
		Array.isArray(value.routes) && value.routes.every((item) => record(item) && typeof item.id === 'string' &&
			typeof item.name === 'string' && typeof item.paused === 'boolean' && record(item.policy) && record(item.policy.enrollment)) &&
		Array.isArray(value.jobs) && value.jobs.every((item) => record(item) && typeof item.id === 'string' &&
			typeof item.routeId === 'string' && typeof item.status === 'string' && typeof item.subject === 'string') &&
		Array.isArray(value.audit) && value.audit.every((item) => record(item) && typeof item.id === 'number' &&
			typeof item.type === 'string' && typeof item.routeId === 'string');
}

export function isOpsActionResult(value: unknown): value is OpsActionResult {
	return record(value) && typeof value.message === 'string' && isOpsSnapshot(value.snapshot);
}

export function routeState(route: OpsRoute): 'paused' | 'ready' | 'held' | 'unavailable' {
	if (route.paused) return 'paused';
	return route.review?.status ?? 'unavailable';
}

export const routeLabels = {
	paused: 'Paused', ready: 'Verified', held: 'Held', unavailable: 'Awaiting check'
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
