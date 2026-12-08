import { createHash, randomUUID } from 'node:crypto';
import { Held, observeAuthority } from './authority.js';
import { holdReason, sameAccount, validateCheckpoint } from './policy.js';
import type { AuthorityState, RoutePolicy } from './policy.js';
import { sealJob, verifySupplierProof } from './protocol.js';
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
}

export type AuthorityStatus = { routeId: string; checkpoint?: Checkpoint } & (
  | { status: 'ready' }
  | { status: 'held'; reason: string }
);

const identifier = /^[a-zA-Z0-9._:-]{1,128}$/;
const key = /^[a-f0-9]{64}$/;

function validateRoute(policy: RoutePolicy): void {
  const origin = new URL(policy.origin);
  const local = ['127.0.0.1', '[::1]'].includes(origin.hostname);
  if (origin.origin !== policy.origin || (origin.protocol !== 'https:' && !(local && origin.protocol === 'http:')) ||
      !identifier.test(policy.routeId) || !identifier.test(policy.action) || !identifier.test(policy.chainId) ||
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
}

function matchesProof(challenge: ProofChallenge, state: AuthorityState, keyHex: string): boolean {
  return sameAccount(challenge.owner, state.owner) && challenge.custodyEpoch === state.custodyEpoch &&
    challenge.bindingRevision === state.bindingRevision && keyHex === state.referenceKeyHex;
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
      const fingerprint = createHash('sha256').update(JSON.stringify(policy)).digest('hex');
      this.routes.set(policy.routeId, { ...route, policy, stateKey: JSON.stringify([options.tenantId, policy.routeId, fingerprint]) });
    }
  }

  private async enforce(policy: RoutePolicy, stateKey: string): Promise<AuthorityState> {
    const state = await observeAuthority(this.options.chain, this.options.store, policy, stateKey, this.maxCheckpointAgeMs);
    const reason = holdReason(state, Date.now(), policy);
    if (reason) throw new Held(reason, state.checkpoint);
    return state;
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
          ? { routeId: policy.routeId, status: 'held', reason: error.reason, checkpoint: error.checkpoint }
          : { routeId: policy.routeId, status: 'held', reason: 'LOCAL_STATE_UNAVAILABLE' });
      }
    }
    return results;
  }

  async dispatch(request: DispatchRequest, loadJob: () => unknown | Promise<unknown>): Promise<DispatchResult> {
    const evidenceId = randomUUID();
    const route = this.routes.get(request.routeId);
    if (!route || request.action !== route.policy.action || !identifier.test(request.requestId)) {
      return { evidenceId, status: 'denied', reason: 'UNAPPROVED_REQUEST' };
    }
    const { policy, transport, stateKey } = route;
    const { store, tenantId } = this.options;
    const requestKey = JSON.stringify([tenantId, request.routeId, request.action, request.requestId]);
    let checkpoint: Checkpoint | undefined;
    let reserved = false;
    let sendAttempted = false;

    try {
      const previous = store.getDelivery(requestKey);
      if (previous) return previous;
      const initial = await this.enforce(policy, stateKey);
      checkpoint = initial.checkpoint;
      const keyHex = initial.referenceKeyHex;
      if (!keyHex) throw new Held('REBIND_REQUIRED', checkpoint);
      const challenge: ProofChallenge = {
        routeId: request.routeId, action: request.action, requestId: request.requestId,
        tenantId, origin: policy.origin, chainId: policy.chainId, tokenId: policy.tokenId,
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
      if (!store.recordSendAttempt(requestKey, evidenceId, checkpoint)) {
        throw new Error('Could not persist the final dispatch checkpoint');
      }
      if (Date.now() >= challenge.expiresAt) throw new Held('AUTHORITY_OR_PROOF_CHANGED', checkpoint);
      sendAttempted = true;
      const { receiptId } = await transport.deliver(challenge, envelope);
      if (!identifier.test(receiptId) || !store.recordDelivery(requestKey, evidenceId, receiptId)) {
        throw new Error('Could not persist a valid supplier receipt');
      }
      return { evidenceId, checkpoint, status: 'delivered', receiptId };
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
        ? { evidenceId, checkpoint: error.checkpoint ?? checkpoint, status: 'held', reason: error.reason }
        : { evidenceId, checkpoint, status: 'held', reason: 'LOCAL_STATE_UNAVAILABLE' };
    }
  }
}
