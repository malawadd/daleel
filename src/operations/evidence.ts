import {
  createHash, createPrivateKey, createPublicKey, hkdfSync, sign, verify,
} from 'node:crypto';
import type { ReviewedApproval } from '../policy.js';
import { hasExactKeys, isContextValue, isRecord, normalizeSupplierOrigin } from '../protocol.js';
import type { Checkpoint } from '../types.js';
import type { JobResolution, OpsAuditEvent, OpsJob, OpsMode, OpsRoute } from './types.js';

const envelopeSchema = 'daleel-handover-evidence-envelope/v1';
const documentSchema = 'daleel-handover-evidence/v1';
const signatureDomain = Buffer.from('daleel operations handover evidence v1\0', 'utf8');
// RFC 8410 PrivateKeyInfo for a 32-byte Ed25519 seed.
const ed25519PrivateKeyPrefix = Buffer.from('302e020100300506032b657004220420', 'hex');
const maxBodyBytes = 512 * 1024;
const maxEvents = 500;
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

export type HandoverEvidenceJob = Pick<OpsJob, 'id' | 'routeId' | 'status' | 'result'> & {
  resolution?: Pick<NonNullable<OpsJob['resolution']>, 'outcome'>;
};

export interface HandoverEvidenceInput {
  mode: OpsMode;
  route: Pick<OpsRoute, 'id' | 'policy'>;
  approvalEvent: OpsAuditEvent;
  previousBinding?: PreviousHandoverBinding;
  events: readonly OpsAuditEvent[];
  jobs: readonly HandoverEvidenceJob[];
  exportedAt: number;
  /** Inclusive audit ID at which the caller's authority scope ends. */
  throughEventId?: number;
  timelineTruncated?: boolean;
}

interface HandoverEvidenceEvent {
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

export interface HandoverEvidenceSigner {
  readonly fingerprint: string;
  sign(input: HandoverEvidenceInput): SignedHandoverEvidence;
}

function isIdentifier(value: unknown): value is string {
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

function isEventType(value: unknown): value is EventType {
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

function isDocument(value: unknown): value is HandoverEvidenceDocument {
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

function publicCheckpoint(checkpoint: Checkpoint): Checkpoint {
  return { height: checkpoint.height, hash: checkpoint.hash, timeMs: checkpoint.timeMs };
}

function approvalBinding(approval: ReviewedApproval, mode: OpsMode): HandoverEvidenceDocument['approval']['binding'] {
  const { owner, keyHex, custodyEpoch, bindingRevision, checkpoint } = approval;
  return {
    source: mode === 'fixture' ? 'fixture' : 'concordium_finalized_observation',
    owner, keyHex, custodyEpoch, bindingRevision,
    checkpoint: publicCheckpoint(checkpoint),
  };
}

function jobDetails(event: HandoverEvidenceEvent, job: HandoverEvidenceJob | undefined): void {
  if (!job || !event.evidenceId || job.result?.evidenceId !== event.evidenceId) return;
  if (event.type === 'job_delivered' && job.result.status === 'delivered' &&
    job.status === 'delivered' && isIdentifier(job.result.receiptId)) {
    event.supplierReceiptId = job.result.receiptId;
  }
  if (event.type === 'job_resolved' && job.resolution) {
    event.operatorResolution = job.resolution.outcome;
  }
}

function makeDocument(input: HandoverEvidenceInput): HandoverEvidenceDocument {
  const { route, approvalEvent, mode } = input;
  const approval = approvalEvent.approval;
  if (route.id !== route.policy.routeId || approvalEvent.routeId !== route.id ||
    approvalEvent.type !== 'successor_approved' || !approval) {
    throw new Error('A recorded approval is required for handover evidence');
  }

  const scoped = input.events.filter((event) => event.routeId === route.id && event.id > approvalEvent.id)
    .sort((left, right) => left.id - right.id);
  const nextApproval = scoped.find((event) => event.type === 'successor_approved');
  const through = nextApproval ? Math.min(input.throughEventId ?? Infinity, nextApproval.id - 1) : input.throughEventId;
  const jobs = new Map(input.jobs.filter((job) => job.routeId === route.id).map((job) => [job.id, job]));
  const started = new Set<string>();
  const events: HandoverEvidenceEvent[] = [];
  let truncated = input.timelineTruncated ?? false;
  for (const event of scoped) {
    if (through !== undefined && event.id > through) break;
    if (!isEventType(event.type)) continue;
    if (event.type === 'release_started' && event.jobId) started.add(event.jobId);
    if ((event.type === 'job_delivered' || event.type === 'job_uncertain' || event.type === 'job_resolved') &&
      (!event.jobId || !started.has(event.jobId))) continue;
    if (events.length >= maxEvents) {
      truncated = true;
      break;
    }
    const entry = {
      id: event.id, at: event.at, type: event.type,
      ...(event.jobId === undefined ? {} : { jobId: event.jobId }),
      ...(event.evidenceId === undefined ? {} : { evidenceId: event.evidenceId }),
    };
    jobDetails(entry, event.jobId ? jobs.get(event.jobId) : undefined);
    events.push(entry);
  }

  const { id, policy: { action, origin, chainId, tokenId } } = route;
  const previous = input.previousBinding;
  const document: HandoverEvidenceDocument = {
    schema: documentSchema, mode, exportedAt: input.exportedAt,
    route: { id, action, origin, chainId, tokenId },
    approval: {
      source: 'local_operations_audit', eventId: approvalEvent.id, approvedAt: approvalEvent.at,
      ...(approvalEvent.evidenceId === undefined ? {} : { evidenceId: approvalEvent.evidenceId }),
      expiresAt: approval.expiresAt, binding: approvalBinding(approval, mode),
      ...(previous === undefined ? {} : {
        previousBinding: {
          source: previous.source, owner: previous.owner, keyHex: previous.keyHex,
          checkpoint: publicCheckpoint(previous.checkpoint),
        },
      }),
    },
    timeline: {
      source: 'local_operations_audit',
      ...(through === undefined ? {} : { throughEventId: through }),
      truncated, events,
    },
  };
  if (!isDocument(document)) throw new Error('Invalid handover evidence records');
  return document;
}

function publicFingerprint(spki: Uint8Array): string {
  return `sha256:${createHash('sha256').update(spki).digest('hex')}`;
}

/** Use a per-deployment random salt persisted alongside the encrypted database. */
export function createHandoverEvidenceSigner(storageKey: Uint8Array, storeSalt: Uint8Array): HandoverEvidenceSigner {
  if (storageKey.byteLength !== 32 || storeSalt.byteLength !== 32) throw new Error('Invalid handover evidence signing key');
  const seed = Buffer.from(hkdfSync('sha256', storageKey, storeSalt, 'daleel operations Ed25519 handover evidence key v1', 32));
  const privateDer = Buffer.concat([ed25519PrivateKeyPrefix, seed]);
  seed.fill(0);
  let privateKey;
  try {
    privateKey = createPrivateKey({ key: privateDer, format: 'der', type: 'pkcs8' });
  } finally {
    privateDer.fill(0);
  }
  const publicDer = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  const publicKey = publicDer.toString('base64url');
  const fingerprint = publicFingerprint(publicDer);
  return {
    fingerprint,
    sign(input) {
      const body = Buffer.from(JSON.stringify(makeDocument(input)), 'utf8');
      if (body.length > maxBodyBytes) throw new Error('Handover evidence exceeds the size limit');
      const signature = sign(null, Buffer.concat([signatureDomain, body]), privateKey);
      return { schema: envelopeSchema, publicKey, fingerprint, body: body.toString('base64url'), signature: signature.toString('base64url') };
    },
  };
}

function decodeBase64Url(value: unknown, maxBytes: number): Buffer {
  if (typeof value !== 'string' || value.length > Math.ceil(maxBytes * 4 / 3) || !/^[a-zA-Z0-9_-]+$/.test(value)) {
    throw new Error('Invalid handover evidence encoding');
  }
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.length > maxBytes || decoded.toString('base64url') !== value) throw new Error('Invalid handover evidence encoding');
  return decoded;
}

/** With a pin, also verifies the deployment identity established out of band. */
export function verifyHandoverEvidence(input: unknown, expectedFingerprint?: string): HandoverEvidenceDocument {
  if (!isRecord(input) || !hasExactKeys(input, ['schema', 'publicKey', 'fingerprint', 'body', 'signature']) ||
    input.schema !== envelopeSchema || typeof input.fingerprint !== 'string' || !fingerprintPattern.test(input.fingerprint)) {
    throw new Error('Invalid handover evidence envelope');
  }
  const publicDer = decodeBase64Url(input.publicKey, 44);
  const signature = decodeBase64Url(input.signature, 64);
  const body = decodeBase64Url(input.body, maxBodyBytes);
  if (publicFingerprint(publicDer) !== input.fingerprint ||
    (expectedFingerprint !== undefined && expectedFingerprint !== input.fingerprint)) throw new Error('Handover evidence fingerprint mismatch');
  const publicKey = createPublicKey({ key: publicDer, format: 'der', type: 'spki' });
  if (publicKey.asymmetricKeyType !== 'ed25519' || !publicKey.export({ format: 'der', type: 'spki' }).equals(publicDer) ||
    signature.length !== 64 || !verify(null, Buffer.concat([signatureDomain, body]), publicKey, signature)) {
    throw new Error('Invalid handover evidence signature');
  }
  const document: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  if (!isDocument(document)) throw new Error('Invalid handover evidence document');
  return document;
}
