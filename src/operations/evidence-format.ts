import type { ReviewedApproval } from '../policy.js';
import { hasExactKeys, isContextValue, isRecord, normalizeSupplierOrigin } from '../protocol-shape.js';
import type { Checkpoint } from '../types.js';
import type { JobResolution, OpsMode } from './types.js';

export const envelopeSchema = 'daleel-handover-evidence-envelope/v1';
export const documentSchema = 'daleel-handover-evidence/v1';
const signatureDomain = new TextEncoder().encode('daleel operations handover evidence v1\0');
export const maxBodyBytes = 512 * 1024;
export const maxEvents = 500;
const hex32 = /^[a-f0-9]{64}$/;
const identifier = /^[a-zA-Z0-9._:-]{1,128}$/;
const fingerprintPattern = /^sha256:[a-f0-9]{64}$/;
const eventTypes = [
  'route_paused', 'route_resumed', 'release_started', 'job_held',
  'job_delivered', 'job_uncertain', 'job_resolved', 'job_closed',
] as const;
type EventType = typeof eventTypes[number];

export type PreviousHandoverBinding = Pick<ReviewedApproval, 'checkpoint' | 'owner' | 'keyHex'> & {
  source: 'enrollment' | 'prior_approval';
};

export interface HandoverEvidenceEvent {
  id: number;
  at: number;
  type: EventType;
  jobId?: string;
  evidenceId?: string;
  supplierReceiptId?: string;
  operatorResolution?: JobResolution;
}

export interface HandoverEvidenceDocument {
  schema: typeof documentSchema;
  mode: OpsMode;
  exportedAt: number;
  route: { id: string; action: string; origin: string; chainId: string; tokenId: string };
  approval: {
    source: 'local_operations_audit';
    eventId: number;
    approvedAt: number;
    evidenceId?: string;
    expiresAt: number;
    previousBinding?: PreviousHandoverBinding;
    binding: {
      source: 'fixture' | 'concordium_finalized_observation';
      owner: string;
      keyHex: string;
      custodyEpoch: string;
      bindingRevision: string;
      checkpoint: Checkpoint;
    };
  };
  timeline: {
    source: 'local_operations_audit';
    throughEventId?: number;
    truncated: boolean;
    events: HandoverEvidenceEvent[];
  };
}

export interface SignedHandoverEvidence {
  schema: typeof envelopeSchema;
  publicKey: string;
  fingerprint: string;
  body: string;
  signature: string;
}

export function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && identifier.test(value);
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isEventId(value: unknown): value is number {
  return isTimestamp(value) && value > 0;
}

function isUint64(value: unknown): value is string {
  return typeof value === 'string' && /^(0|[1-9]\d{0,19})$/.test(value) && BigInt(value) <= 0xffffffffffffffffn;
}

function isHex32(value: unknown): value is string {
  return typeof value === 'string' && hex32.test(value);
}

function isCheckpoint(value: unknown): value is Checkpoint {
  return isRecord(value) && hasExactKeys(value, ['height', 'hash', 'timeMs']) &&
    isUint64(value.height) && isHex32(value.hash) && isTimestamp(value.timeMs);
}

function isOrigin(value: unknown, mode: OpsMode): boolean {
  try {
    return typeof value === 'string' && normalizeSupplierOrigin(value, mode === 'fixture') === value;
  } catch {
    return false;
  }
}

function optionalKeys(record: Record<string, unknown>, required: string[], optional: string[]): boolean {
  return hasExactKeys(record, [...required, ...optional.filter((key) => Object.hasOwn(record, key))]);
}

export function isEventType(value: unknown): value is EventType {
  return eventTypes.some((eventType) => eventType === value);
}

function isEvidenceEvent(value: unknown): value is HandoverEvidenceEvent {
  if (!isRecord(value) || !optionalKeys(value, ['id', 'at', 'type'],
    ['jobId', 'evidenceId', 'supplierReceiptId', 'operatorResolution']) ||
    !isEventId(value.id) || !isTimestamp(value.at) || !isEventType(value.type)) return false;
  const jobEvent = value.type.startsWith('job_') || value.type === 'release_started';
  return (jobEvent ? isIdentifier(value.jobId) : !Object.hasOwn(value, 'jobId')) &&
    (!Object.hasOwn(value, 'evidenceId') || isIdentifier(value.evidenceId)) &&
    (!Object.hasOwn(value, 'supplierReceiptId') || (value.type === 'job_delivered' && isIdentifier(value.supplierReceiptId))) &&
    (!Object.hasOwn(value, 'operatorResolution') || (value.type === 'job_resolved' &&
      (value.operatorResolution === 'completed' || value.operatorResolution === 'closed')));
}

export function isDocument(value: unknown): value is HandoverEvidenceDocument {
  if (!isRecord(value) || !hasExactKeys(value, ['schema', 'mode', 'exportedAt', 'route', 'approval', 'timeline']) ||
    value.schema !== documentSchema || (value.mode !== 'fixture' && value.mode !== 'testnet') ||
    !isTimestamp(value.exportedAt)) return false;
  const { route, approval, timeline } = value;
  if (!isRecord(route) || !hasExactKeys(route, ['id', 'action', 'origin', 'chainId', 'tokenId']) ||
    !isIdentifier(route.id) || !isIdentifier(route.action) || !isOrigin(route.origin, value.mode) ||
    !isIdentifier(route.chainId) || !isUint64(route.tokenId)) return false;
  if (!isRecord(approval) || !optionalKeys(approval, ['source', 'eventId', 'approvedAt', 'expiresAt', 'binding'],
    ['evidenceId', 'previousBinding']) ||
    approval.source !== 'local_operations_audit' || !isEventId(approval.eventId) ||
    !isTimestamp(approval.approvedAt) || !isTimestamp(approval.expiresAt) ||
    approval.expiresAt <= approval.approvedAt || value.exportedAt < approval.approvedAt ||
    (Object.hasOwn(approval, 'evidenceId') && !isIdentifier(approval.evidenceId))) return false;
  const { binding } = approval;
  if (!isRecord(binding) || !hasExactKeys(binding, ['source', 'owner', 'keyHex', 'custodyEpoch', 'bindingRevision', 'checkpoint']) ||
    binding.source !== (value.mode === 'fixture' ? 'fixture' : 'concordium_finalized_observation') ||
    !isIdentifier(binding.owner) || !isHex32(binding.keyHex) ||
    !isContextValue(binding.custodyEpoch) || !isContextValue(binding.bindingRevision) ||
    !isCheckpoint(binding.checkpoint) || binding.checkpoint.timeMs >= approval.expiresAt) return false;
  const { previousBinding } = approval;
  if (Object.hasOwn(approval, 'previousBinding') &&
    (!isRecord(previousBinding) || !hasExactKeys(previousBinding, ['source', 'owner', 'keyHex', 'checkpoint']) ||
      (previousBinding.source !== 'enrollment' && previousBinding.source !== 'prior_approval') ||
      !isIdentifier(previousBinding.owner) || !isHex32(previousBinding.keyHex) || !isCheckpoint(previousBinding.checkpoint))) return false;
  if (!isRecord(timeline) || !optionalKeys(timeline, ['source', 'truncated', 'events'], ['throughEventId']) ||
    timeline.source !== 'local_operations_audit' || typeof timeline.truncated !== 'boolean' ||
    !Array.isArray(timeline.events) || timeline.events.length > maxEvents ||
    (Object.hasOwn(timeline, 'throughEventId') &&
      (!isEventId(timeline.throughEventId) || timeline.throughEventId < approval.eventId))) return false;
  let previous = approval.eventId;
  for (const event of timeline.events) {
    if (!isEvidenceEvent(event) || event.id <= previous ||
      (typeof timeline.throughEventId === 'number' && event.id > timeline.throughEventId)) return false;
    previous = event.id;
  }
  return true;
}

function decodeBase64Url(value: unknown, maxBytes: number): Uint8Array<ArrayBuffer> {
  if (typeof value !== 'string' || value.length > Math.ceil(maxBytes * 4 / 3) || !/^[a-zA-Z0-9_-]+$/.test(value)) {
    throw new Error('Invalid handover evidence encoding');
  }
  let binary: string;
  try { binary = atob(value.replace(/-/g, '+').replace(/_/g, '/')); }
  catch { throw new Error('Invalid handover evidence encoding'); }
  if (binary.length > maxBytes || btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') !== value) {
    throw new Error('Invalid handover evidence encoding');
  }
  const decoded = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) decoded[index] = binary.charCodeAt(index);
  return decoded;
}

export function decodeHandoverEvidenceEnvelope(input: unknown) {
  if (!isRecord(input) || !hasExactKeys(input, ['schema', 'publicKey', 'fingerprint', 'body', 'signature']) ||
    input.schema !== envelopeSchema || typeof input.fingerprint !== 'string' || !fingerprintPattern.test(input.fingerprint)) {
    throw new Error('Invalid handover evidence envelope');
  }
  return {
    publicDer: decodeBase64Url(input.publicKey, 44),
    signature: decodeBase64Url(input.signature, 64),
    body: decodeBase64Url(input.body, maxBodyBytes),
    fingerprint: input.fingerprint,
  };
}

export function assertHandoverEvidenceFingerprint(computed: string, declared: string, expected?: string): void {
  if (computed !== declared || (expected !== undefined && expected !== declared)) throw new Error('Handover evidence fingerprint mismatch');
}

export function handoverEvidenceSigningBytes(body: Uint8Array): Uint8Array<ArrayBuffer> {
  const message = new Uint8Array(signatureDomain.length + body.length);
  message.set(signatureDomain);
  message.set(body, signatureDomain.length);
  return message;
}

export function parseHandoverEvidenceDocument(body: Uint8Array): HandoverEvidenceDocument {
  const document: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  if (!isDocument(document)) throw new Error('Invalid handover evidence document');
  return document;
}
