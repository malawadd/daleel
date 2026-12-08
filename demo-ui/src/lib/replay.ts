export const stages = ['before', 'transferred', 'rebound'] as const;
export const actions = ['dispatch', 'advance', 'reset'] as const;
const modes = ['fixture', 'testnet-replay', 'testnet-live'] as const;
const outcomes = ['delivered', 'held', 'denied', 'uncertain'] as const;

export type Stage = (typeof stages)[number];
export type ReplayAction = (typeof actions)[number];
export type ReplayMode = (typeof modes)[number];
export type Outcome = (typeof outcomes)[number];
export type CustomerId = 'customer-a' | 'customer-b';

export interface Checkpoint {
	stage: Stage;
	title: string;
	blockHash: string;
	blockHeight: string;
	transactionUrl?: string;
}

export interface Customer {
	id: CustomerId;
	name: string;
	policy: string;
	result?: {
		status: Outcome;
		reason?: string;
		receiptId?: string;
		evidenceId?: string;
	};
}

export interface SupplierReceipt {
	tenantId: string;
	receiptId: string;
	requestId: string;
}

export interface ReplaySnapshot {
	mode: ReplayMode;
	stage: Stage;
	tokenId: string;
	owner: string;
	keyHex: string | null;
	checkpoints: Checkpoint[];
	customers: Customer[];
	supplierReceipts: SupplierReceipt[];
	jobsLoaded?: Record<CustomerId, number>;
}

export function isReplayAction(value: unknown): value is ReplayAction {
	return typeof value === 'string' && actions.some((action) => action === value);
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}

function isText(value: unknown): value is string {
	return typeof value === 'string';
}

function isOptionalText(value: unknown): boolean {
	return value === undefined || isText(value);
}

function isCount(value: unknown): boolean {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function isReplaySnapshot(value: unknown): value is ReplaySnapshot {
	if (
		!isObject(value) ||
		!modes.some((mode) => mode === value.mode) ||
		!stages.some((stage) => stage === value.stage) ||
		!isText(value.tokenId) ||
		!isText(value.owner) ||
		!(value.keyHex === null || isText(value.keyHex)) ||
		!Array.isArray(value.checkpoints) ||
		!Array.isArray(value.customers) ||
		!Array.isArray(value.supplierReceipts)
	) return false;

	const checkpoints = value.checkpoints.every((checkpoint: unknown) =>
		isObject(checkpoint) && stages.some((stage) => stage === checkpoint.stage) &&
		isText(checkpoint.title) && isText(checkpoint.blockHash) && isText(checkpoint.blockHeight) &&
		isOptionalText(checkpoint.transactionUrl)
	);
	const customers = value.customers.length === 2 && value.customers.every((customer: unknown) => {
		if (!isObject(customer) || !isText(customer.name) || !isText(customer.policy)) return false;
		if (customer.id !== 'customer-a' && customer.id !== 'customer-b') return false;
		const result = customer.result;
		return result === undefined || (isObject(result) &&
			outcomes.some((outcome) => outcome === result.status) &&
			isOptionalText(result.reason) && isOptionalText(result.receiptId) && isOptionalText(result.evidenceId));
	});
	const receipts = value.supplierReceipts.every((receipt: unknown) =>
		isObject(receipt) && isText(receipt.tenantId) && isText(receipt.receiptId) && isText(receipt.requestId)
	);
	const jobsLoaded = value.jobsLoaded === undefined || (isObject(value.jobsLoaded) &&
		isCount(value.jobsLoaded['customer-a']) && isCount(value.jobsLoaded['customer-b']));
	return checkpoints && customers && receipts && jobsLoaded && new Set(value.customers.map((customer) => customer.id)).size === 2;
}

export function explorerLink(value: string | undefined): string | undefined {
	if (!value) return undefined;
	try {
		const url = new URL(value);
		if (url.origin === 'https://ccdexplorer.io' && url.pathname.startsWith('/testnet/')) return url.href;
		if (url.origin === 'https://testnet.ccdscan.io') return url.href;
	} catch {
		return undefined;
	}
	return undefined;
}

export function shorten(value: string, prefix = 8, suffix = 6): string {
	return value.length > prefix + suffix + 2 ? `${value.slice(0, prefix)}…${value.slice(-suffix)}` : value;
}
