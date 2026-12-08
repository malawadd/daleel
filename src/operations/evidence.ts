import {
  createHash, createPrivateKey, createPublicKey, hkdfSync, sign, verify,
} from 'node:crypto';
import type { ReviewedApproval } from '../policy.js';
import type { Checkpoint } from '../types.js';
import {
  assertHandoverEvidenceFingerprint, decodeHandoverEvidenceEnvelope, documentSchema, envelopeSchema,
  handoverEvidenceSigningBytes, isDocument, isEventType, isIdentifier, maxBodyBytes, maxEvents, parseHandoverEvidenceDocument,
} from './evidence-format.js';
import type { HandoverEvidenceDocument, HandoverEvidenceEvent, PreviousHandoverBinding, SignedHandoverEvidence } from './evidence-format.js';
import type { OpsAuditEvent, OpsJob, OpsMode, OpsRoute } from './types.js';

export type { HandoverEvidenceDocument, PreviousHandoverBinding, SignedHandoverEvidence } from './evidence-format.js';

// RFC 8410 PrivateKeyInfo for a 32-byte Ed25519 seed.
const ed25519PrivateKeyPrefix = Buffer.from('302e020100300506032b657004220420', 'hex');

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

export interface HandoverEvidenceSigner {
  readonly fingerprint: string;
  sign(input: HandoverEvidenceInput): SignedHandoverEvidence;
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
    route: { id, action, origin: approval.origin ?? origin, chainId, tokenId },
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
      const signature = sign(null, handoverEvidenceSigningBytes(body), privateKey);
      return { schema: envelopeSchema, publicKey, fingerprint, body: body.toString('base64url'), signature: signature.toString('base64url') };
    },
  };
}

/** With a pin, also verifies the deployment identity established out of band. */
export function verifyHandoverEvidence(input: unknown, expectedFingerprint?: string): HandoverEvidenceDocument {
  const { publicDer, signature, body, fingerprint } = decodeHandoverEvidenceEnvelope(input);
  assertHandoverEvidenceFingerprint(publicFingerprint(publicDer), fingerprint, expectedFingerprint);
  const publicKey = createPublicKey({ key: Buffer.from(publicDer), format: 'der', type: 'spki' });
  if (publicKey.asymmetricKeyType !== 'ed25519' || !publicKey.export({ format: 'der', type: 'spki' }).equals(publicDer) ||
    signature.length !== 64 || !verify(null, handoverEvidenceSigningBytes(body), publicKey, signature)) {
    throw new Error('Invalid handover evidence signature');
  }
  return parseHandoverEvidenceDocument(body);
}
