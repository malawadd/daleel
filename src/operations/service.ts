import { createHash, randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { Held } from '../authority.js';
import { DaleelGate } from '../gate.js';
import type { AuthorityInspection } from '../gate.js';
import { sameAccount, supplierOrigin } from '../policy.js';
import type { ReviewedApproval } from '../policy.js';
import { createSupplierTransport, hasExactKeys, isAccessToken, isRecord, MAX_JOB_BYTES, normalizeSupplierOrigin } from '../protocol.js';
import { reconcileSupplierReceipt, SupplierReceiptReconciliationError } from '../reconciliation.js';
import { dispatchStorageKey } from '../store.js';
import type { SqliteGateStore } from '../store.js';
import type { ChainReader, DispatchResult, SupplierTransport } from '../types.js';
import type { SignedHandoverEvidence } from './evidence.js';
import { describeIntakeContract, MAX_OPERATIONS_INTAKE_REQUEST_BYTES } from './intake-contract.js';
import type { OpsIntakeBindingInfo, OpsIntakeContractInfo } from './intake-contract.js';
import { SupplierRuntimeProbeError, verifySupplierRuntime } from './probe.js';
import { queueHoldResult, sameQueueHoldGuard, type QueueHoldGuard, type QueueHoldResult } from './queue-hold.js';
import type { EnqueueResult, OperationsStore } from './store.js';
import type { ConnectRoute, EnqueueJob, FixtureStage, OpsAction, OpsActionResult, OpsAuditPage, OpsAuditQuery, OpsFleetSummary, OpsIntakeJobStatus, OpsJob, OpsMode, OpsQueuePage, OpsQueueQuery, OpsReview, OpsRoute, OpsSnapshot, OpsSuccessorCanary, OpsSuccessorEndpoint } from './types.js';

export class OperationsError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

export interface DaleelOperationsOptions {
  mode: OpsMode;
  tenantId: string;
  chain: ChainReader;
  store: OperationsStore;
  gateStore: SqliteGateStore;
  allowedSupplierOrigins: readonly string[];
  maxCheckpointAgeMs?: number;
  requireDistinctSuccessorReleaser?: boolean;
  requireVerifiedSuccessorCanary?: boolean;
  fixture?: { stage(): FixtureStage; advance(): Promise<void> };
}

const identifier = /^[a-zA-Z0-9._:-]{1,128}$/;
const reviewWindowMs = 10 * 60 * 1000;
const approvalLifetimeMs = 7 * 24 * 60 * 60 * 1000;
const endpointLifetimeMs = 30 * 60 * 1000;
const holdBatchSize = 64;
const intakeBatchSize = 16;
const maxPendingIntake = 128;
const maxPendingIntakePerRoute = 32;
const namedApprovalRequired = 'NAMED_HANDOVER_APPROVAL_REQUIRED';
const inspectionTransport: SupplierTransport = {
  async requestProof() { throw new Error('Read-only authority inspection cannot contact a supplier.'); },
  async deliver() { throw new Error('Read-only authority inspection cannot deliver.'); },
};

function supportedPolicy(value: unknown): boolean {
  return isRecord(value) && hasExactKeys(value, [
    'routeId', 'action', 'origin', 'chainId', 'tokenId', 'enrollment', 'expiresAt',
  ]) && isRecord(value.enrollment) && hasExactKeys(value.enrollment, ['checkpoint', 'owner', 'keyHex']) &&
    isRecord(value.enrollment.checkpoint) && hasExactKeys(value.enrollment.checkpoint, ['height', 'hash', 'timeMs']);
}

function requiredText(value: string, max: number, code: string, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new OperationsError(400, code, `Enter a valid ${label}.`);
  }
  return value.trim();
}

function requireLiveSupplier(route: OpsRoute): void {
  if (route.lifecycle === 'retired') {
    throw new OperationsError(410, 'ROUTE_RETIRED', 'This supplier route is retired.');
  }
}

function intakeContractInfo(route: OpsRoute): OpsIntakeContractInfo {
  const limits = { maxPayloadBytes: MAX_JOB_BYTES, maxRequestBytes: MAX_OPERATIONS_INTAKE_REQUEST_BYTES };
  return route.intakeContract && route.intakeContractDigest
    ? { contract: route.intakeContract, contractDigest: route.intakeContractDigest, ...limits }
    : { contract: null, contractDigest: null, ...limits };
}

function reviewPoint(route: OpsRoute, authority: AuthorityInspection): OpsReview {
  const { routeId: _id, ...point } = authority;
  const { intakeContractDigest } = route;
  const candidate = route.pendingSuccessorEndpoint;
  const review = [
    route.id, route.version, point.owner, point.keyHex, point.custodyEpoch, point.bindingRevision,
    ...(intakeContractDigest ? [intakeContractDigest] : []),
    ...(candidate ? [candidate.id, candidate.origin] : []),
  ];
  const id = createHash('sha256').update(JSON.stringify(review)).digest('hex');
  return { ...point, id, observedAt: Date.now(), ...(intakeContractDigest && { intakeContractDigest }) };
}

function freshReview(route: OpsRoute, reviewId: string): OpsReview {
  const reviewed = route.review;
  if (!reviewed || reviewed.id !== reviewId || Date.now() - reviewed.observedAt >= reviewWindowMs) {
    throw new OperationsError(409, 'STALE_REVIEW', 'Inspect the latest finalized authority before approving or staging a successor.');
  }
  return reviewed;
}

function assertCandidateBinding(candidate: OpsSuccessorEndpoint, review: OpsReview): void {
  if (!sameAccount(candidate.owner, review.owner) || candidate.keyHex !== review.keyHex ||
      candidate.custodyEpoch !== review.custodyEpoch || candidate.bindingRevision !== review.bindingRevision) {
    throw new OperationsError(409, 'SUCCESSOR_ENDPOINT_STALE', 'The staged endpoint is for an earlier binding. Stage a new endpoint for the reviewed supplier.');
  }
}

interface PendingIntake {
  input: EnqueueJob;
  actor: string;
  resolve(result: EnqueueResult): void;
  reject(error: unknown): void;
}

export class DaleelOperations {
  private readonly origins: Set<string>;
  private synchronizing = false;
  private drainingHolds = false;
  private resumeHoldTask?: Promise<void>;
  private readonly holdTasks = new Set<{ routeId: string; guard: QueueHoldGuard; task: Promise<void> }>();
  private readonly pendingIntake: PendingIntake[] = [];
  private readonly pendingIntakeByRoute = new Map<string, number>();
  private intakeFlushScheduled = false;

  constructor(private readonly options: DaleelOperationsOptions) {
    if (!identifier.test(options.tenantId) || (options.mode === 'fixture') !== Boolean(options.fixture)) {
      throw new Error('Invalid Daleel operations configuration');
    }
    this.origins = new Set(options.allowedSupplierOrigins.map((origin) => normalizeSupplierOrigin(origin, options.mode === 'fixture')));
    options.store.expirePendingEndpointTokens();
  }

  get requiresDistinctSuccessorReleaser(): boolean {
    return this.options.requireDistinctSuccessorReleaser === true;
  }

  workspaceGeneration(): string {
    return `${this.options.store.databaseGeneration()}|${this.options.gateStore.databaseGeneration()}`;
  }

  snapshot(summary: boolean | 'workspace' = false): OpsSnapshot {
    const { mode, fixture, store, requireVerifiedSuccessorCanary } = this.options;
    const routes = store.listRoutes();
    return {
      mode, fixtureStage: fixture?.stage(),
      routes: this.requiresDistinctSuccessorReleaser || requireVerifiedSuccessorCanary ? routes.map((route) => {
        const canary = this.successorCanary(route);
        return {
          ...route,
          ...(this.requiresDistinctSuccessorReleaser && { twoPersonRelease: {
            approverId: route.policy.reviewedApproval ? store.getNamedHandoverApprover(route.id, route.version) ?? null : null,
          } }),
          ...(canary && { successorCanary: canary }),
        };
      }) : routes,
      jobs: summary ? [] : store.listJobs(200),
      audit: summary === 'workspace' ? [] : store.listAudit(summary ? 25 : 120),
    };
  }

  queue(query: OpsQueueQuery = {}): OpsQueuePage {
    if (query.routeId !== undefined) this.route(query.routeId);
    return this.options.store.queue(query);
  }

  job(routeId: string, jobId: string): OpsJob | undefined {
    return this.options.store.getJob(jobId, routeId);
  }

  jobByRequestId(routeId: string, requestId: string): OpsJob | undefined {
    return this.options.store.getJobByRequestId(routeId, requestId);
  }

  fleet(): OpsFleetSummary {
    return this.options.store.fleet();
  }

  /** Use the route ID obtained from the authenticated intake binding. */
  intakeStatus(routeId: string, jobId: string): OpsIntakeJobStatus | undefined {
    return this.options.store.intakeStatus(routeId, jobId);
  }

  /** Use the route ID obtained from the authenticated intake binding. */
  intakeStatusByRequestId(routeId: string, requestId: string) {
    return this.options.store.intakeStatusByRequestId(routeId, requestId);
  }

  /** Use the route ID obtained from the authenticated intake binding. */
  intakeContract(routeId: string): OpsIntakeContractInfo | undefined {
    const route = this.options.store.getRoute(routeId);
    return route && intakeContractInfo(route);
  }

  /** Use the route ID obtained from the authenticated intake binding. */
  intakeBinding(routeId: string): OpsIntakeBindingInfo | undefined {
    const route = this.options.store.getRoute(routeId);
    if (!route) return;
    return { routeId: route.id, lifecycle: route.lifecycle, paused: route.paused, ...intakeContractInfo(route) };
  }

  handoverEvidence(routeId: string, approvalEventId?: number): SignedHandoverEvidence {
    return this.options.store.handoverEvidence(routeId, this.options.mode, approvalEventId);
  }

  audit(query: OpsAuditQuery = {}): OpsAuditPage {
    return this.options.store.auditPage(query);
  }

  recoverInterruptedDeliveries(actor = 'system'): number {
    const { store, gateStore, tenantId } = this.options;
    return store.recoverExpiredClaims(actor, (routeId, requestId) => {
      const route = store.getRoute(routeId);
      return route && gateStore.getDelivery(dispatchStorageKey(tenantId, { routeId, requestId, action: route.policy.action }));
    });
  }

  private route(id: string): OpsRoute {
    const route = this.options.store.getRoute(id);
    if (!route) throw new OperationsError(404, 'ROUTE_NOT_FOUND', 'That supplier route does not exist.');
    return route;
  }

  private successorCanary(route: OpsRoute): OpsSuccessorCanary | undefined {
    const { requireVerifiedSuccessorCanary, store, gateStore, tenantId } = this.options;
    if (!requireVerifiedSuccessorCanary || !route.policy.reviewedApproval || route.lifecycle === 'retired') return;
    const selection = store.getCanarySelection(route.id);
    if (!selection) return;
    const { approvalEventId, job } = selection;
    if (!job) return { approvalEventId, phase: 'awaiting_selection' };
    const canary = { approvalEventId, jobId: job.id };
    if (job.status === 'dispatching') return { ...canary, phase: 'dispatching' };
    if (job.status === 'uncertain' && !job.hasManualResolution) return { ...canary, phase: 'awaiting_receipt' };
    if (job.status === 'closed' || job.hasManualResolution) return { ...canary, phase: 'blocked' };
    const requestKey = dispatchStorageKey(tenantId, { routeId: route.id, requestId: job.requestId, action: route.policy.action });
    const delivery = gateStore.getDelivery(requestKey);
    if (job.status === 'held' && !delivery) return { ...canary, phase: 'retry_pre_send' };
    if (job.status === 'delivered' && delivery?.status === 'delivered' && delivery.receiptSource === 'supplier_signature' &&
        gateStore.getSendAttempt(requestKey)?.canaryApprovalEventId === approvalEventId) return { ...canary, phase: 'verified' };
    return { ...canary, phase: 'blocked' };
  }

  private transport(route: OpsRoute, token?: string, origin = supplierOrigin(route.policy)): SupplierTransport {
    requireLiveSupplier(route);
    if (!this.origins.has(origin)) throw new OperationsError(409, 'ORIGIN_NOT_ALLOWED', 'The supplier origin is outside this deployment’s allowlist.');
    return createSupplierTransport({
      origin, accessToken: token ?? this.options.store.getSupplierToken(route.id),
      allowLoopbackHttp: this.options.mode === 'fixture',
    });
  }

  private gate(route: OpsRoute, transport: SupplierTransport, guardSupplierProof = false): DaleelGate {
    const { tenantId, chain, gateStore, maxCheckpointAgeMs, store } = this.options;
    const canRelease = () => {
      const current = store.getRoute(route.id);
      return Boolean(current && current.lifecycle !== 'retired' && !current.paused && current.version === route.version &&
        current.review?.status !== 'held' && !store.getQueueHoldGuard(route.id)?.observationFailure);
    };
    const guardedTransport: SupplierTransport = guardSupplierProof ? {
      requestProof(challenge) {
        if (!canRelease()) return Promise.reject(new Error('The route settings changed before the supplier proof.'));
        return transport.requestProof(challenge);
      },
      deliver: (challenge, envelope, options) => transport.deliver(challenge, envelope, options),
    } : transport;
    return new DaleelGate({
      tenantId, chain, store: gateStore, maxCheckpointAgeMs, requireReviewedSuccessor: true,
      routes: [{ policy: route.policy, transport: guardedTransport }], canRelease,
    });
  }

  private async inspect(route: OpsRoute, gate: DaleelGate): Promise<OpsReview> {
    return reviewPoint(route, await gate.inspect(route.id));
  }

  private async verifiedRuntime(route: OpsRoute, transport: SupplierTransport, authority: () => Promise<AuthorityInspection>,
    origin = supplierOrigin(route.policy)): Promise<AuthorityInspection> {
    try {
      const { confirmed } = await verifySupplierRuntime({ tenantId: this.options.tenantId, policy: { ...route.policy, origin }, transport, authority });
      return confirmed;
    } catch (error) {
      if (!(error instanceof SupplierRuntimeProbeError)) throw error;
      const messages = {
        SUPPLIER_KEY_MISSING: 'Wait for the supplier to attach a verified runtime key.',
        SUPPLIER_PROOF_UNVERIFIED: 'The supplier could not prove control of the currently verified key. Check the endpoint and token.',
        AUTHORITY_CHANGED: 'The supplier authority changed during the proof. Review the latest binding.',
        POLICY_EXPIRED: 'This connection expired. Review a new supplier connection.',
      };
      throw new OperationsError(409, error.code, messages[error.code]);
    }
  }

  private holdQueue(routeId: string, actor: string, ownsGuard: (guard: QueueHoldGuard) => boolean): Promise<void> | undefined {
    if (this.drainingHolds) return;
    const guard = this.options.store.getQueueHoldGuard(routeId);
    if (!guard || !ownsGuard(guard)) return;
    const existing = [...this.holdTasks].find((entry) => entry.routeId === routeId && sameQueueHoldGuard(guard, entry.guard));
    if (existing) return existing.task;
    const result = queueHoldResult(guard);
    if (!result) return;
    const task = this.materializeHold(routeId, guard, result, actor).catch(() => {
      console.error('Operations could not finish marking held work. The saved route hold remains in effect.');
    }).finally(() => { this.holdTasks.delete(entry); });
    const entry = { routeId, guard, task };
    this.holdTasks.add(entry);
    return task;
  }

  private async materializeHold(routeId: string, guard: QueueHoldGuard, result: QueueHoldResult, actor: string): Promise<void> {
    while (!this.drainingHolds) {
      const held = this.options.store.holdQueuedChunk(routeId, guard, result, actor, holdBatchSize);
      if (held === undefined || held < holdBatchSize) return;
      await setImmediate();
    }
  }

  resumeHeldQueues(actor = 'operations-startup'): Promise<void> {
    if (this.drainingHolds) return Promise.resolve();
    return this.resumeHoldTask ??= Promise.resolve().then(async () => {
      if (this.drainingHolds) return;
      for (const route of this.options.store.listRoutes()) {
        if (this.drainingHolds) return;
        if (route.lifecycle !== 'retired') await this.holdQueue(route.id, actor, (guard) => guard.version === route.version);
      }
    }).finally(() => { this.resumeHoldTask = undefined; });
  }

  async stopHeldQueues(): Promise<void> {
    this.drainingHolds = true;
    const tasks = Array.from(this.holdTasks, ({ task }) => task);
    const settled = await Promise.allSettled([this.resumeHoldTask, ...tasks]);
    const failure = settled.find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;
  }

  private async connect(input: ConnectRoute, actor: string): Promise<string> {
    const { store } = this.options;
    const name = requiredText(input.name, 100, 'INVALID_NAME', 'supplier name');
    if (!supportedPolicy(input.policy) || !isAccessToken(input.supplierToken)) {
      throw new OperationsError(400, 'INVALID_CONNECTION', 'Use a supplier connection offer with a route policy and a valid supplier token.');
    }
    const id = input.policy.routeId;
    if (store.getRoute(id)) throw new OperationsError(409, 'ROUTE_EXISTS', 'A route already uses that ID.');
    let scope: ReturnType<typeof describeIntakeContract> | undefined;
    if (input.intakeContract !== undefined) {
      try { scope = describeIntakeContract(input.intakeContract); }
      catch {
        throw new OperationsError(400, 'INVALID_INTAKE_CONTRACT', 'Use a valid version 1 intake contract with supported fields and string limits.');
      }
    }
    const draft: OpsRoute = { id, name, policy: input.policy, lifecycle: 'active', version: 1, paused: false, createdAt: Date.now(), ...scope };
    const transport = this.transport(draft, input.supplierToken);
    let gate;
    try { gate = this.gate(draft, transport); }
    catch { throw new OperationsError(400, 'INVALID_CONNECTION', 'The supplier policy or enrollment checkpoint is invalid.'); }
    const confirmed = await this.verifiedRuntime(draft, transport, async () => {
      const point = await gate.inspect(id);
      if (point.status === 'held' && point.keyHex) {
        throw new OperationsError(409, 'AUTHORITY_CHANGED', 'The offer no longer matches the observed authority. Ask for a new offer.');
      }
      return point;
    });
    const route = store.createRoute({ name, policy: draft.policy, supplierToken: input.supplierToken, intakeContract: scope?.intakeContract }, actor);
    store.saveReview(route.id, reviewPoint(route, confirmed), route.version, actor);
    return `Connected ${route.name} after verifying its authority and supplier proof.`;
  }

  private async observe(route: OpsRoute, actor: string): Promise<OpsReview> {
    requireLiveSupplier(route);
    const { store } = this.options;
    let review: OpsReview;
    try { review = await this.inspect(route, this.gate(route, inspectionTransport)); }
    catch (error) {
      if (store.getRoute(route.id)?.version === route.version) {
        const reason = error instanceof Held ? error.reason : 'ROUTE_UNAVAILABLE';
        const history = error instanceof Held && error.checkpoint && error.target
          ? { checkpoint: error.checkpoint, target: error.target } : undefined;
        const held = route.review && { ...route.review, status: 'held' as const, reason, history };
        const saved = held ? store.saveReview(route.id, held, route.version, actor, route.review)
          : store.saveFirstObservationFailure(route.id, route.version, reason);
        if (saved) {
          const review = held ? JSON.stringify(held) : null;
          void this.holdQueue(route.id, actor, (guard) => guard.version === route.version && guard.review === review &&
            guard.observationFailure === (held ? null : reason));
        }
      }
      throw error;
    }
    if (this.requiresDistinctSuccessorReleaser && route.policy.reviewedApproval && review.status === 'ready' &&
        !store.getNamedHandoverApprover(route.id, route.version)) {
      review = { ...review, status: 'held', reason: namedApprovalRequired };
    }
    if (review.status === 'ready' && !this.origins.has(supplierOrigin(route.policy))) {
      review = { ...review, status: 'held', reason: 'ORIGIN_NOT_ALLOWED' };
    }
    if (!store.saveReview(route.id, review, route.version, actor)) {
      throw new OperationsError(409, 'ROUTE_CHANGED', 'The route settings changed. Inspect the latest state again.');
    }
    if (route.paused || review.status === 'held') {
      const expectedReview = JSON.stringify(review);
      void this.holdQueue(route.id, actor, (guard) => guard.version === route.version && guard.review === expectedReview);
    }
    return review;
  }

  async synchronize(actor = 'authority-monitor'): Promise<void> {
    if (this.synchronizing || this.drainingHolds) return;
    this.synchronizing = true;
    try {
      this.options.store.expirePendingEndpointTokens();
      this.recoverInterruptedDeliveries(actor);
      const routes = this.options.store.listRoutes();
      const remaining = routes.values();
      const observeRoutes = async () => {
        for (const route of remaining) {
          if (this.drainingHolds) return;
          if (route.lifecycle === 'retired') continue;
          try { await this.observe(route, actor); } catch { /* Queue status already records a failed observation. */ }
        }
      };
      await Promise.all(Array.from({ length: Math.min(routes.length, 3) }, () => observeRoutes()));
      void this.resumeHeldQueues(actor).catch(() => {
        console.error('Operations could not resume marking held work. The saved route hold remains in effect.');
      });
    } finally { this.synchronizing = false; }
  }

  private async stageSuccessorEndpoint(input: Extract<OpsAction, { type: 'stage-successor-endpoint' }>, actor: string): Promise<string> {
    const route = this.route(input.routeId);
    requireLiveSupplier(route);
    freshReview(route, input.reviewId);
    let origin: string;
    try { origin = normalizeSupplierOrigin(input.origin, this.options.mode === 'fixture'); }
    catch { throw new OperationsError(400, 'INVALID_SUPPLIER_ORIGIN', 'Enter a canonical supplier HTTPS origin.'); }
    if (!this.origins.has(origin)) throw new OperationsError(409, 'ORIGIN_NOT_ALLOWED', 'The supplier origin is outside this deployment’s allowlist.');
    if (origin === supplierOrigin(route.policy) || !isAccessToken(input.supplierToken)) {
      throw new OperationsError(400, 'INVALID_SUCCESSOR_ENDPOINT', 'Use a different allowed origin and a valid supplier token.');
    }
    const note = requiredText(input.note, 280, 'INVALID_NOTE', 'staging reason');
    const review = await this.observe(route, actor);
    if (review.id !== input.reviewId) throw new OperationsError(409, 'STALE_REVIEW', 'Review the latest finalized supplier binding.');
    const previous = route.policy.reviewedApproval ?? route.policy.enrollment;
    const priorEpoch = route.policy.reviewedApproval?.custodyEpoch ?? `enrollment:${route.policy.enrollment.checkpoint.hash}`;
    if (!review.keyHex || review.reason === 'AGENT_INACTIVE' || sameAccount(previous.owner, review.owner) || review.custodyEpoch === priorEpoch) {
      throw new OperationsError(409, 'SUCCESSOR_CUSTODY_REQUIRED', 'Wait for finalized successor custody and an attached runtime key before staging an endpoint.');
    }
    const now = Date.now();
    if (route.policy.expiresAt <= now) throw new OperationsError(409, 'POLICY_EXPIRED', 'This connection expired. Review a new supplier connection.');
    const { owner, keyHex, custodyEpoch, bindingRevision } = review;
    const candidate = { id: randomUUID(), origin, stagedAt: now, expiresAt: Math.min(route.policy.expiresAt, now + endpointLifetimeMs),
      owner, keyHex, custodyEpoch, bindingRevision };
    if (!this.options.store.stageSuccessorEndpoint(route.id, route.version, review.id, candidate, input.supplierToken, actor, note)) {
      throw new OperationsError(409, 'ROUTE_CHANGED', 'The route settings changed. Inspect the latest state again.');
    }
    await this.refreshEndpointReview(route.id, actor);
    return 'Staged the successor endpoint. Review its origin and supplier binding before approval.';
  }

  private async cancelSuccessorEndpoint(input: Extract<OpsAction, { type: 'cancel-successor-endpoint' }>, actor: string): Promise<string> {
    const route = this.route(input.routeId);
    requireLiveSupplier(route);
    const note = requiredText(input.note, 280, 'INVALID_NOTE', 'cancellation reason');
    if (!this.options.store.cancelSuccessorEndpoint(route.id, route.version, input.successorEndpointId, actor, note)) {
      throw new OperationsError(409, 'SUCCESSOR_ENDPOINT_CHANGED', 'Inspect the currently staged endpoint before canceling it.');
    }
    await this.refreshEndpointReview(route.id, actor);
    return 'Removed the staged endpoint. The active supplier settings are unchanged.';
  }

  private async refreshEndpointReview(routeId: string, actor: string): Promise<void> {
    try { await this.observe(this.route(routeId), actor); }
    catch { /* Candidate is already saved or removed. A failed observation holds work. */ }
  }

  private async approve(input: Extract<OpsAction, { type: 'approve' }>, actor: string, namedOperatorId?: string): Promise<string> {
    const route = this.route(input.routeId);
    requireLiveSupplier(route);
    if (this.requiresDistinctSuccessorReleaser && !namedOperatorId) {
      throw new OperationsError(403, namedApprovalRequired, 'A named operator must approve the reviewed supplier binding.');
    }
    const reviewed = freshReview(route, input.reviewId);
    const note = requiredText(input.note, 280, 'INVALID_NOTE', 'review reason');
    const candidate = route.pendingSuccessorEndpoint;
    if (candidate?.id !== input.successorEndpointId) {
      throw new OperationsError(409, 'SUCCESSOR_ENDPOINT_CHANGED', 'Review and confirm the currently staged supplier origin.');
    }
    const origin = candidate?.origin ?? supplierOrigin(route.policy);
    let token: string | undefined;
    if (candidate) {
      assertCandidateBinding(candidate, reviewed);
      token = this.options.store.getPendingSupplierToken(route.id, route.version, candidate);
      if (!token) throw new OperationsError(409, 'SUCCESSOR_ENDPOINT_EXPIRED', 'Stage a new credential for the reviewed supplier endpoint.');
    }
    const current = await this.verifiedRuntime(route, this.transport(route, token, origin), async () => {
      const observation = await this.observe(route, actor);
      if (candidate) {
        assertCandidateBinding(candidate, observation);
        if (Date.now() >= candidate.expiresAt) throw new OperationsError(409, 'SUCCESSOR_ENDPOINT_EXPIRED', 'Stage a new credential for the reviewed supplier endpoint.');
      }
      if (observation.id !== reviewed.id) {
        throw new OperationsError(409, 'STALE_REVIEW', 'The owner or runtime binding changed. Review the latest authority.');
      }
      if (observation.status === 'ready') throw new OperationsError(409, 'ALREADY_APPROVED', 'The current owner and key are already approved.');
      return { ...observation, routeId: route.id };
    }, origin);
    if (!current.keyHex) throw new OperationsError(409, 'SUPPLIER_KEY_MISSING', 'Wait for the successor to attach a verified runtime key.');
    const approval: ReviewedApproval = {
      checkpoint: current.checkpoint, owner: current.owner, keyHex: current.keyHex,
      custodyEpoch: current.custodyEpoch, bindingRevision: current.bindingRevision,
      expiresAt: Math.min(route.policy.expiresAt, Date.now() + approvalLifetimeMs),
      ...((candidate || route.policy.reviewedApproval?.origin !== undefined) && { origin }),
    };
    if (!this.options.store.approve(route.id, route.version, approval, actor, note,
      namedOperatorId ? { operatorId: namedOperatorId, reviewId: reviewed.id } : undefined, candidate?.id)) {
      throw new OperationsError(409, 'ROUTE_CHANGED', 'The route settings changed. Inspect the latest state again.');
    }
    await this.observe(this.route(route.id), actor);
    return 'Recorded the reviewed owner and key. Select the held jobs you want to release.';
  }

  private validateEnqueue(input: EnqueueJob): EnqueueJob {
    if (typeof input.requestId !== 'string' || !identifier.test(input.requestId)) {
      throw new OperationsError(400, 'INVALID_REQUEST_ID', 'Use a stable request ID with letters, numbers, dots, underscores, colons or hyphens.');
    }
    this.route(input.routeId);
    const subject = requiredText(input.subject, 160, 'INVALID_SUBJECT', 'job subject');
    if (input.payload === undefined) throw new OperationsError(400, 'INVALID_PAYLOAD', 'Provide a JSON payload for the job.');
    return { ...input, subject };
  }

  enqueue(input: EnqueueJob, actor: string): EnqueueResult {
    return this.options.store.enqueueWithRouteHold(this.validateEnqueue(input), actor);
  }

  /** Commit authenticated HTTP arrivals together and acknowledge each only after its commit. */
  async enqueueIntake(input: EnqueueJob, actor: string): Promise<EnqueueResult> {
    const pendingForRoute = this.pendingIntakeByRoute.get(input.routeId) ?? 0;
    if (this.pendingIntake.length >= maxPendingIntake || pendingForRoute >= maxPendingIntakePerRoute) {
      throw new OperationsError(503, 'INTAKE_BUSY', 'The intake queue is busy. Retry this request with the same ID.');
    }
    const validated = this.validateEnqueue(input);
    return new Promise((resolve, reject) => {
      this.pendingIntakeByRoute.set(validated.routeId, pendingForRoute + 1);
      this.pendingIntake.push({ input: validated, actor, resolve, reject });
      this.scheduleIntakeFlush();
    });
  }

  private scheduleIntakeFlush(): void {
    if (this.intakeFlushScheduled || this.pendingIntake.length === 0) return;
    this.intakeFlushScheduled = true;
    void setImmediate().then(() => {
      this.intakeFlushScheduled = false;
      const entries = this.pendingIntake.splice(0, intakeBatchSize);
      for (const { input: { routeId } } of entries) {
        const remaining = this.pendingIntakeByRoute.get(routeId)! - 1;
        if (remaining === 0) this.pendingIntakeByRoute.delete(routeId);
        else this.pendingIntakeByRoute.set(routeId, remaining);
      }
      try {
        const results = this.options.store.enqueueIntakeBatch(entries);
        for (const [index, outcome] of results.entries()) {
          const entry = entries[index]!;
          if (outcome instanceof Error) entry.reject(outcome);
          else entry.resolve(outcome);
        }
      } catch (error) {
        for (const entry of entries) entry.reject(error);
      }
      this.scheduleIntakeFlush();
    });
  }

  private async release(input: Extract<OpsAction, { type: 'release' }>, actor: string, namedOperatorId?: string): Promise<string> {
    const route = this.route(input.routeId);
    requireLiveSupplier(route);
    const { store } = this.options;
    if (input.jobIds.length < 1 || input.jobIds.length > 12 || new Set(input.jobIds).size !== input.jobIds.length) {
      throw new OperationsError(400, 'INVALID_SELECTION', 'Select up to 12 different jobs from the supplier route.');
    }
    const jobs = input.jobIds.map((id) => store.getJob(id));
    if (jobs.some((job) => job?.routeId !== route.id)) throw new OperationsError(404, 'JOB_NOT_FOUND', 'One or more selected jobs are outside this supplier route.');
    if (this.requiresDistinctSuccessorReleaser && route.policy.reviewedApproval) {
      const approver = store.getNamedHandoverApprover(route.id, route.version);
      if (!approver) throw new OperationsError(403, namedApprovalRequired, 'A named operator must review and approve the current supplier binding before work can be released.');
      if (!namedOperatorId || namedOperatorId === approver) {
        throw new OperationsError(403, 'SECOND_OPERATOR_REQUIRED', 'A different named operator must release work under this supplier approval.');
      }
    }
    if (route.paused) {
      void this.holdQueue(route.id, actor, (guard) => guard.version === route.version && guard.paused);
      return 'This route is paused. The selected jobs stay on hold.';
    }
    const canary = this.successorCanary(route);
    if (this.options.requireVerifiedSuccessorCanary && route.policy.reviewedApproval && !canary) {
      throw new OperationsError(409, 'CANARY_APPROVAL_NOT_RECORDED', 'Record a current supplier approval before selecting a canary job.');
    }
    const canaryPending = canary && canary.phase !== 'verified' ? canary : undefined;
    if (canaryPending) {
      if (canaryPending.phase === 'awaiting_receipt' || canaryPending.phase === 'blocked') {
        throw new OperationsError(409, 'CANARY_RECEIPT_REQUIRED', 'A verified signed receipt for the canary is required before releasing other work.');
      }
      if (canaryPending.phase === 'dispatching') {
        throw new OperationsError(409, 'CANARY_IN_PROGRESS', 'The selected canary is already being dispatched.');
      }
      const [job] = jobs;
      if (jobs.length !== 1 || !job || (canaryPending.jobId && canaryPending.jobId !== job.id)) {
        throw new OperationsError(409, 'CANARY_SELECTION_REQUIRED', 'Select one job as the canary and keep other work on hold.');
      }
      if ((job.status !== 'queued' && job.status !== 'held') || this.options.gateStore.getDelivery(
        dispatchStorageKey(this.options.tenantId, { routeId: route.id, requestId: job.requestId, action: route.policy.action }),
      )) {
        throw new OperationsError(409, 'CANARY_JOB_UNAVAILABLE', 'That job already has an attempted or final delivery state.');
      }
    }
    const review = await this.observe(route, actor);
    if (review.status === 'held') return 'The route needs an authority review. The selected jobs stay on hold.';
    const gate = this.gate(route, this.transport(route), true);
    const canaryAttempt = canaryPending && { canaryApprovalEventId: canaryPending.approvalEventId };
    const fence = { routeId: route.id, version: route.version, reviewId: review.id, ...canaryAttempt };
    const outcomes: DispatchResult[] = [];
    let routeChanged = false;
    for (let from = 0; from < jobs.length; from += 3) {
      const batch = jobs.slice(from, from + 3).map(async (job) => {
        if (!job || routeChanged) return;
        const claim = store.claimForRelease(job.id, actor, fence);
        if (claim.status !== 'claimed') {
          if (canaryPending) throw new OperationsError(409, 'CANARY_CLAIM_UNAVAILABLE', 'The route or canary changed. Refresh the current selection.');
          if (claim.status === 'route_changed') routeChanged = true;
          return;
        }
        const result = await gate.dispatch({ routeId: route.id, action: route.policy.action, requestId: job.requestId },
          () => store.loadClaimPayload(job.id, claim.claimId), canaryAttempt);
        store.settle(job.id, claim.claimId, result, actor);
        outcomes.push(result);
      });
      try { await Promise.all(batch); }
      catch (error) {
        // A sibling may still need to record a supplier result before the ledgers can close.
        await Promise.allSettled(batch);
        throw error;
      }
      if (routeChanged) break;
    }
    const refresh = 'The route or its authority review changed. Refresh before releasing remaining work.';
    if (outcomes.length === 0) return routeChanged ? refresh : 'Those jobs already have a final state or are being dispatched.';
    const delivered = outcomes.filter((result) => result.status === 'delivered').length;
    const uncertain = outcomes.filter((result) => result.status === 'uncertain').length;
    const summary = [
      delivered ? `${delivered} delivered` : '',
      outcomes.length - delivered - uncertain ? `${outcomes.length - delivered - uncertain} held or denied` : '',
      uncertain ? `${uncertain} need reconciliation` : '',
    ].filter(Boolean).join(' · ');
    return routeChanged ? `${summary}. ${refresh}` : summary;
  }

  private async reconcile(input: Extract<OpsAction, { type: 'reconcile' }>, actor: string): Promise<string> {
    const { store, gateStore, tenantId } = this.options;
    const job = store.getJob(input.jobId);
    if (!job) throw new OperationsError(404, 'JOB_NOT_FOUND', 'That job does not exist.');
    const previous = job.result;
    const alreadyVerified = job.status === 'delivered' && previous?.status === 'delivered' && previous.receiptSource === 'supplier_signature';
    if (job.status !== 'uncertain' && !alreadyVerified) {
      throw new OperationsError(409, 'JOB_NOT_UNCERTAIN', 'Only jobs pending reconciliation can import a supplier receipt.');
    }
    const route = this.route(job.routeId);
    let result;
    try {
      result = await reconcileSupplierReceipt({
        store: gateStore, tenantId, request: { routeId: route.id, action: route.policy.action, requestId: job.requestId },
        signedReceipt: input.signedReceipt,
      });
    } catch (error) {
      if (!(error instanceof SupplierReceiptReconciliationError)) throw error;
      const messages = {
        NO_RECORDED_SEND: 'This job has no recorded signed-receipt attempt. Check its outcome with the supplier.',
        RECEIPT_UNVERIFIED: 'The file does not verify for this job and its original supplier binding.',
        RECEIPT_CONFLICT: 'The verified receipt disagrees with the retained delivery record.',
      };
      throw new OperationsError(error.code === 'RECEIPT_UNVERIFIED' ? 400 : 409, error.code, messages[error.code]);
    }
    if (!alreadyVerified && !store.reconcileDelivery(job.id, result, actor)) {
      throw new OperationsError(409, 'JOB_ALREADY_RESOLVED', 'Refresh the job to see its current recorded outcome.');
    }
    return 'Verified the original supplier’s receipt and recorded the delivery.';
  }

  /** namedOperatorId is assigned by a trusted operator authenticator, never by the action payload. */
  async act(input: OpsAction, actor: string, compact = false, namedOperatorId?: string): Promise<OpsActionResult> {
    const { store, fixture } = this.options;
    if (namedOperatorId !== undefined && actor !== `operator:${namedOperatorId}`) {
      throw new OperationsError(403, 'OPERATOR_FORBIDDEN', 'The authenticated operator does not match the action identity.');
    }
    this.recoverInterruptedDeliveries(actor);
    let message: string;
    switch (input.type) {
      case 'connect': message = await this.connect(input, actor); break;
      case 'enqueue': {
        const queued = this.enqueue(input, actor);
        message = queued.duplicate ? 'This request already exists in the queue.' : 'Job stored in the customer queue.';
        break;
      }
      case 'observe':
        await this.observe(this.route(input.routeId), actor);
        message = 'Read the latest finalized supplier authority.';
        break;
      case 'stage-successor-endpoint': message = await this.stageSuccessorEndpoint(input, actor); break;
      case 'cancel-successor-endpoint': message = await this.cancelSuccessorEndpoint(input, actor); break;
      case 'approve': message = await this.approve(input, actor, namedOperatorId); break;
      case 'release': message = await this.release(input, actor, namedOperatorId); break;
      case 'reconcile': message = await this.reconcile(input, actor); break;
      case 'pause': {
        const route = this.route(input.routeId);
        requireLiveSupplier(route);
        const note = requiredText(input.note, 280, 'INVALID_NOTE', 'pause or resume reason');
        if (!store.setPaused(route.id, route.version, input.paused, actor, note)) {
          throw new OperationsError(409, 'ROUTE_CHANGED', 'The route settings changed. Inspect the latest state again.');
        }
        if (input.paused) {
          const pausedVersion = route.version + (route.paused ? 0 : 1);
          void this.holdQueue(route.id, actor, (guard) => guard.version === pausedVersion && guard.paused);
        }
        message = input.paused ? 'Route paused. Queued jobs remain with the customer.' : 'Route resumed. Held jobs still require an explicit release.';
        break;
      }
      case 'drain-route':
      case 'retire-route': {
        const route = this.route(input.routeId);
        const draining = input.type === 'drain-route';
        const next = draining ? 'draining' : 'retired';
        const note = requiredText(input.note, 280, 'INVALID_NOTE', draining ? 'drain reason' : 'retirement reason');
        if (!store.setRouteLifecycle(route.id, route.version, next, actor, note)) {
          throw new OperationsError(409, 'ROUTE_CHANGED', 'The route settings changed. Inspect the latest state again.');
        }
        message = draining
          ? 'Route draining. Review, release, or close the work already in the queue.'
          : 'Route retired. Its delivery and audit history remain available.';
        break;
      }
      case 'resolve': {
        const note = requiredText(input.note, 280, 'INVALID_NOTE', 'reason');
        if (input.resolution === 'completed' && (!input.receiptId || !identifier.test(input.receiptId))) {
          throw new OperationsError(400, 'RECEIPT_REQUIRED', 'Record the receipt confirmed by the supplier.');
        }
        if (!store.resolve(input.jobId, input.resolution, actor, note, input.receiptId)) {
          if (input.resolution === 'completed') {
            throw new OperationsError(409, 'JOB_NOT_UNCERTAIN', 'Only a job pending reconciliation can be marked completed.');
          }
          throw new OperationsError(409, 'JOB_NOT_CLOSABLE', 'Only queued, held, or uncertain jobs can be closed.');
        }
        message = input.resolution === 'closed' ? 'Closed the job and removed its stored payload.' : 'Recorded the confirmed receipt.';
        break;
      }
      case 'fixture-advance':
        if (!fixture) throw new OperationsError(404, 'NOT_FOUND', 'This deployment reads the live Testnet.');
        if (fixture.stage() === 'rebound') throw new OperationsError(409, 'FIXTURE_COMPLETE', 'The practice supplier has completed its handover.');
        await fixture.advance();
        await this.synchronize(actor);
        message = 'Advanced the practice supplier and checked its custody.';
        break;
    }
    return { snapshot: this.snapshot(compact), message };
  }
}
