import type { ReviewedApproval, RoutePolicy } from '../policy.js';
import type { Checkpoint, DispatchResult } from '../types.js';
import type { OpsIntakeContract } from './intake-contract.js';

export type OpsMode = 'fixture' | 'testnet';
export type FixtureStage = 'original' | 'transferred' | 'rebound';
export type JobStatus = 'queued' | 'held' | 'dispatching' | 'delivered' | 'uncertain' | 'closed';
export type JobResolution = 'completed' | 'closed';
export type OpsRouteLifecycle = 'active' | 'draining' | 'retired';
export const jobStatuses = ['queued', 'held', 'dispatching', 'delivered', 'uncertain', 'closed'] as const satisfies readonly JobStatus[];

export function isOperationsRequestId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(value);
}

export function isOperationsWorkspaceRevision(value: unknown): value is string {
  return typeof value === 'string' && value.length === 43 && /^[A-Za-z0-9_-]+$/.test(value);
}

export interface OpsReview {
  id: string;
  status: 'ready' | 'held';
  reason?: string;
  observedAt: number;
  checkpoint: Checkpoint;
  owner: string;
  keyHex: string | null;
  custodyEpoch: string;
  bindingRevision: string;
  intakeContractDigest?: string;
  history?: { checkpoint: Checkpoint; target: Checkpoint };
}

export interface OpsRoute {
  id: string;
  name: string;
  policy: RoutePolicy;
  lifecycle: OpsRouteLifecycle;
  paused: boolean;
  version: number;
  createdAt: number;
  review?: OpsReview;
  intakeContract?: OpsIntakeContract;
  intakeContractDigest?: string;
  pendingSuccessorEndpoint?: OpsSuccessorEndpoint;
  /** Present on snapshots when reviewed releases require a different named operator. */
  twoPersonRelease?: { approverId: string | null };
  successorCanary?: OpsSuccessorCanary;
  /** Present on operator snapshots while a route hold applies, including when no queued rows remain. */
  queueHold?: { reason: string; remainingQueued: number };
}

export interface OpsSuccessorCanary {
  approvalEventId: number;
  phase: 'awaiting_selection' | 'dispatching' | 'retry_pre_send' | 'awaiting_receipt' | 'verified' | 'blocked';
  jobId?: string;
}

export interface OpsSuccessorEndpoint {
  id: string;
  origin: string;
  stagedAt: number;
  expiresAt: number;
  owner: string;
  keyHex: string;
  custodyEpoch: string;
  bindingRevision: string;
}

export interface ConnectRoute {
  name: string;
  policy: RoutePolicy;
  supplierToken: string;
  intakeContract?: OpsIntakeContract;
}

export interface EnqueueJob {
  routeId: string;
  requestId: string;
  subject: string;
  payload: unknown;
}

export interface OpsJob {
  id: string;
  routeId: string;
  requestId: string;
  subject: string;
  status: JobStatus;
  createdAt: number;
  updatedAt: number;
  attempts: number;
  result?: DispatchResult;
  resolution?: { outcome: JobResolution; note: string; receiptId?: string; resolvedAt: number };
}

export interface OpsIntakeJobStatus {
  id: string;
  status: JobStatus;
  updatedAt: number;
}

export interface OpsIntakeRequestStatus extends OpsIntakeJobStatus {
  requestId: string;
}

export interface OpsQueueQuery {
  routeId?: string;
  status?: JobStatus;
  limit?: number;
  cursor?: string;
}

export interface OpsQueuePage {
  jobs: OpsJob[];
  counts: Record<JobStatus, number>;
  nextCursor: string | null;
}

export interface OpsFleetRoute {
  routeId: string;
  counts: Record<JobStatus, number>;
  oldestOpenAt: number | null;
}

export interface OpsFleetSummary {
  capturedAt: number;
  routes: OpsFleetRoute[];
}

export interface OpsAuditEvent {
  id: number;
  type: string;
  at: number;
  actor: string;
  routeId: string;
  jobId?: string;
  note?: string;
  evidenceId?: string;
  intakeContractDigest?: string;
  approval?: ReviewedApproval;
  supplierEndpoint?: { fromOrigin: string; toOrigin: string };
  observation?: Pick<OpsReview, 'owner' | 'keyHex' | 'custodyEpoch' | 'bindingRevision' | 'checkpoint'>;
}

export interface OpsAuditQuery {
  routeId?: string;
  jobId?: string;
  limit?: number;
  cursor?: string;
}

export interface OpsAuditPage {
  events: OpsAuditEvent[];
  nextCursor: string | null;
}

export interface OpsSnapshot {
  mode: OpsMode;
  routes: OpsRoute[];
  jobs: OpsJob[];
  audit: OpsAuditEvent[];
  fixtureStage?: FixtureStage;
}

export type OpsAction =
  | ({ type: 'connect' } & ConnectRoute)
  | ({ type: 'enqueue' } & EnqueueJob)
  | { type: 'observe'; routeId: string }
  | { type: 'stage-successor-endpoint'; routeId: string; reviewId: string; origin: string; supplierToken: string; note: string }
  | { type: 'cancel-successor-endpoint'; routeId: string; successorEndpointId: string; note: string }
  | { type: 'approve'; routeId: string; reviewId: string; note: string; successorEndpointId?: string }
  | { type: 'release'; routeId: string; jobIds: string[] }
  | { type: 'pause'; routeId: string; paused: boolean; note: string }
  | { type: 'drain-route'; routeId: string; note: string }
  | { type: 'retire-route'; routeId: string; note: string }
  | { type: 'resolve'; jobId: string; resolution: JobResolution; note: string; receiptId?: string }
  | { type: 'reconcile'; jobId: string; signedReceipt: string }
  | { type: 'fixture-advance' };

export interface OpsActionResult {
  snapshot: OpsSnapshot;
  message: string;
}
