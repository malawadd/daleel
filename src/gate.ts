import { createHash, randomUUID } from 'node:crypto';
import { Held, observeAuthority } from './authority.js';
import { holdReason, sameAccount, supplierOrigin, validateCheckpoint } from './policy.js';
import type { AuthorityState, RoutePolicy } from './policy.js';
import { sealJob, verifySupplierProof } from './protocol.js';
import { deliveryEnvelopeSha256, verifySupplierReceipt } from './receipts.js';
import { dispatchStorageKey } from './store.js';
import type { SqliteGateStore } from './store.js';
import type { ChainReader, Checkpoint, DispatchRequest, DispatchResult, ProofChallenge, SupplierTransport } from './types.js';

interface Route {
  policy: RoutePolicy;
  transport: SupplierTransport;
}

export interface DaleelGateOptions {
  tenantId: string;
  chain: ChainReader;
  store: SqliteGateStore;
  routes: Route[];
  /** Rejects stale finalized chain observations. Defaults to 90 seconds. */
  maxCheckpointAgeMs?: number;
  /** Require a review tied to the observed binding before accepting a successor. */
  requireReviewedSuccessor?: boolean;
  /** Optional local administrative interlock, checked before loading a job and again immediately before sending. */
  canRelease?: (request: Readonly<DispatchRequest>) => boolean;
}

export type AuthorityStatus = { routeId: string; checkpoint?: Checkpoint } & (
  | { status: 'ready' }
  | { status: 'held'; reason: string; historyTarget?: Checkpoint }
);

export interface AuthorityInspection {
  routeId: string;
  status: 'ready' | 'held';
  reason?: string;
  checkpoint: Checkpoint;
  owner: string;
  keyHex: string | null;
  custodyEpoch: string;
  bindingRevision: string;
}

const identifier = /^[a-zA-Z0-9._:-]{1,128}$/;
const key = /^[a-f0-9]{64}$/;

function validateOrigin(value: string): void {
  const origin = new URL(value);
  const local = ['127.0.0.1', '[::1]'].includes(origin.hostname);
  if (origin.origin !== value || (origin.protocol !== 'https:' && !(local && origin.protocol === 'http:'))) {
    throw new Error('Invalid supplier origin');
  }
}

function validateRoute(policy: RoutePolicy): void {
  validateOrigin(policy.origin);
  if (!identifier.test(policy.routeId) || !identifier.test(policy.action) || !identifier.test(policy.chainId) ||
      !identifier.test(policy.enrollment.owner) || !/^(0|[1-9]\d{0,19})$/.test(policy.tokenId) ||
      BigInt(policy.tokenId) > 0xffffffffffffffffn || !key.test(policy.enrollment.keyHex) ||
      !Number.isSafeInteger(policy.expiresAt) || policy.expiresAt <= policy.enrollment.checkpoint.timeMs) {
    throw new Error('Invalid route policy');
  }
  validateCheckpoint(policy.enrollment.checkpoint);
  const next = policy.successor;
  if (next && (!identifier.test(next.owner) || sameAccount(next.owner, policy.enrollment.owner) ||
      !key.test(next.keyHex) || next.keyHex === policy.enrollment.keyHex ||
      !Number.isSafeInteger(next.expiresAt) || next.expiresAt <= policy.enrollment.checkpoint.timeMs)) {
    throw new Error('Invalid successor approval');
  }
  const reviewed = policy.reviewedApproval;
  if (reviewed) {
    if (reviewed.origin !== undefined) validateOrigin(reviewed.origin);
    validateCheckpoint(reviewed.checkpoint);
    if (!identifier.test(reviewed.owner) || !key.test(reviewed.keyHex) ||
        !/^[\x21-\x7e]{1,256}$/.test(reviewed.custodyEpoch) || !/^[\x21-\x7e]{1,256}$/.test(reviewed.bindingRevision) ||
        !Number.isSafeInteger(reviewed.expiresAt) || reviewed.expiresAt <= reviewed.checkpoint.timeMs ||
        reviewed.expiresAt > policy.expiresAt || BigInt(reviewed.checkpoint.height) < BigInt(policy.enrollment.checkpoint.height)) {
      throw new Error('Invalid reviewed approval');
    }
  }
}

function matchesProof(challenge: ProofChallenge, state: AuthorityState, keyHex: string): boolean {
  return sameAccount(challenge.owner, state.owner) && challenge.custodyEpoch === state.custodyEpoch &&
    challenge.bindingRevision === state.bindingRevision && keyHex === state.verifiedKeyHex;
}

export class DaleelGate {
  private readonly routes = new Map<string, Route & { stateKey: string }>();
  private readonly maxCheckpointAgeMs: number;

  constructor(private readonly options: DaleelGateOptions) {
    this.maxCheckpointAgeMs = options.maxCheckpointAgeMs ?? 90_000;
    if (!identifier.test(options.tenantId) || !Number.isSafeInteger(this.maxCheckpointAgeMs) ||
        this.maxCheckpointAgeMs < 1 || options.routes.length === 0) throw new Error('Invalid Daleel gate configuration');
    for (const route of options.routes) {
      const policy = structuredClone(route.policy);
      validateRoute(policy);
      if (options.chain.chainId !== undefined && options.chain.chainId !== policy.chainId) {
        throw new Error('Route and chain reader must use the same network');
      }
      if (this.routes.has(policy.routeId)) throw new Error('Route IDs must be unique');
      const { reviewedApproval: _decision, ...historyPolicy } = policy;
      const fingerprint = createHash('sha256').update(JSON.stringify(historyPolicy)).digest('hex');
      this.routes.set(policy.routeId, { ...route, policy, stateKey: JSON.stringify([options.tenantId, policy.routeId, fingerprint]) });
    }
  }

  private async enforce(policy: RoutePolicy, stateKey: string): Promise<AuthorityState> {
    const state = await observeAuthority(this.options.chain, this.options.store, policy, stateKey, this.maxCheckpointAgeMs);
    const reason = holdReason(state, Date.now(), policy, this.options.requireReviewedSuccessor);
    if (reason) throw new Held(reason, state.checkpoint);
    return state;
  }

  /** Read the finalized state for human review without proving a supplier or materializing a job. */
  async inspect(routeId: string): Promise<AuthorityInspection> {
    const route = this.routes.get(routeId);
    if (!route) throw new Held('UNKNOWN_ROUTE');
    const state = await observeAuthority(this.options.chain, this.options.store, route.policy, route.stateKey, this.maxCheckpointAgeMs);
    const reason = holdReason(state, Date.now(), route.policy, this.options.requireReviewedSuccessor);
    return {
      routeId, status: reason ? 'held' : 'ready', reason, checkpoint: state.checkpoint, owner: state.owner,
      keyHex: state.verifiedKeyHex, custodyEpoch: state.custodyEpoch, bindingRevision: state.bindingRevision,
    };
  }

  /** Persist finalized authority while idle. This neither requests a proof nor dispatches a job. */
  async synchronize(): Promise<AuthorityStatus[]> {
    const results: AuthorityStatus[] = [];
    for (const { policy, stateKey } of this.routes.values()) {
      try {
        const state = await this.enforce(policy, stateKey);
        results.push({ routeId: policy.routeId, status: 'ready', checkpoint: state.checkpoint });
      } catch (error) {
        results.push(error instanceof Held
          ? { routeId: policy.routeId, status: 'held', reason: error.reason, checkpoint: error.checkpoint,
            ...(error.target && { historyTarget: error.target }) }
          : { routeId: policy.routeId, status: 'held', reason: 'LOCAL_STATE_UNAVAILABLE' });
      }
    }
    return results;
  }

  async dispatch(request: DispatchRequest, loadJob: () => unknown | Promise<unknown>,
    { canaryApprovalEventId }: { canaryApprovalEventId?: number } = {}): Promise<DispatchResult> {
    const evidenceId = randomUUID();
    const route = this.routes.get(request.routeId);
    if (!route || request.action !== route.policy.action || typeof request.requestId !== 'string' || !identifier.test(request.requestId)) {
      return { evidenceId, status: 'denied', reason: 'UNAPPROVED_REQUEST' };
    }
    const { policy, transport, stateKey } = route;
    if (canaryApprovalEventId !== undefined && (!policy.reviewedApproval ||
        !Number.isSafeInteger(canaryApprovalEventId) || canaryApprovalEventId < 1)) {
      return { evidenceId, status: 'denied', reason: 'UNAPPROVED_REQUEST' };
    }
    const { store, tenantId } = this.options;
    const requestKey = dispatchStorageKey(tenantId, request);
    let checkpoint: Checkpoint | undefined;
    let reserved = false;
    let sendAttempted = false;

    try {
      const previous = store.getDelivery(requestKey);
      if (previous) return previous;
      const initial = await this.enforce(policy, stateKey);
      checkpoint = initial.checkpoint;
      const keyHex = initial.verifiedKeyHex;
      if (!keyHex) throw new Held('REBIND_REQUIRED', checkpoint);
      const challenge: ProofChallenge = {
        routeId: request.routeId, action: request.action, requestId: request.requestId,
        tenantId, origin: supplierOrigin(policy), chainId: policy.chainId, tokenId: policy.tokenId,
        owner: initial.owner, custodyEpoch: initial.custodyEpoch, bindingRevision: initial.bindingRevision,
        challengeId: randomUUID(), expiresAt: Date.now() + 15_000,
      };

      let proof;
      try {
        proof = await verifySupplierProof(await transport.requestProof(challenge), challenge, keyHex);
      } catch {
        throw new Held('SUPPLIER_PROOF_UNVERIFIED', checkpoint);
      }
      const beforeLoad = await this.enforce(policy, stateKey);
      checkpoint = beforeLoad.checkpoint;
      if (!matchesProof(challenge, beforeLoad, keyHex) || Date.now() >= challenge.expiresAt) {
        throw new Held('AUTHORITY_OR_PROOF_CHANGED', checkpoint);
      }
      if (this.options.canRelease && !this.options.canRelease(request)) throw new Held('LOCAL_RELEASE_PAUSED', checkpoint);
      reserved = store.beginDelivery(requestKey, evidenceId, checkpoint);
      if (!reserved) return store.getDelivery(requestKey) ?? { evidenceId, checkpoint, status: 'held', reason: 'DELIVERY_IN_PROGRESS' };

      let envelope;
      try {
        envelope = await sealJob(proof, await loadJob());
      } catch {
        store.abandonBeforeSend(requestKey, evidenceId);
        return { evidenceId, checkpoint, status: 'denied', reason: 'JOB_PREPARATION_FAILED' };
      }

      const beforeSend = await this.enforce(policy, stateKey);
      checkpoint = beforeSend.checkpoint;
      if (!matchesProof(challenge, beforeSend, keyHex)) {
        throw new Held('AUTHORITY_OR_PROOF_CHANGED', checkpoint);
      }
      const envelopeSha256 = deliveryEnvelopeSha256(envelope);
      if (!store.recordSendAttempt(requestKey, evidenceId, checkpoint, { challenge, keyHex, envelopeSha256, canaryApprovalEventId })) {
        throw new Error('Could not persist the final dispatch checkpoint');
      }
      if (Date.now() >= challenge.expiresAt) throw new Held('AUTHORITY_OR_PROOF_CHANGED', checkpoint);
      if (this.options.canRelease && !this.options.canRelease(request)) throw new Held('LOCAL_RELEASE_PAUSED', checkpoint);
      sendAttempted = true;
      const { receiptId, signedReceipt } = await transport.deliver(challenge, envelope, { signedReceipt: true });
      if (canaryApprovalEventId !== undefined && signedReceipt === undefined) {
        return { evidenceId, checkpoint, status: 'uncertain', reason: 'CANARY_SIGNED_RECEIPT_REQUIRED' };
      }
      if (signedReceipt !== undefined) {
        const verified = await verifySupplierReceipt(signedReceipt, challenge, envelopeSha256, keyHex);
        if (verified.receiptId !== receiptId) throw new Error('Supplier receipt IDs do not match');
      }
      if (!identifier.test(receiptId) || !store.recordDelivery(requestKey, evidenceId, receiptId, signedReceipt)) {
        throw new Error('Could not persist a valid supplier receipt');
      }
      return { evidenceId, checkpoint, status: 'delivered', receiptId, ...(signedReceipt !== undefined && { receiptSource: 'supplier_signature' }) };
    } catch (error) {
      if (sendAttempted) return { evidenceId, checkpoint, status: 'uncertain', reason: 'DELIVERY_RECONCILIATION_REQUIRED' };
      if (reserved) {
        try {
          store.abandonBeforeSend(requestKey, evidenceId);
        } catch {
          return { evidenceId, checkpoint, status: 'held', reason: 'LOCAL_STATE_UNAVAILABLE' };
        }
      }
      return error instanceof Held
        ? { evidenceId, checkpoint: error.checkpoint ?? checkpoint, status: 'held', reason: error.reason,
          ...(error.target && { historyTarget: error.target }) }
        : { evidenceId, checkpoint, status: 'held', reason: 'LOCAL_STATE_UNAVAILABLE' };
    }
  }
}
