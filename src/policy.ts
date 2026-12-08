import { AccountAddress } from '@concordium/web-sdk';
import type { AuthorityEvent, ChainSnapshot, Checkpoint } from './types.js';

export interface Enrollment {
  checkpoint: Checkpoint;
  owner: string;
  keyHex: string;
}

export interface SuccessorApproval {
  owner: string;
  keyHex: string;
  expiresAt: number;
}

export interface ReviewedApproval {
  checkpoint: Checkpoint;
  owner: string;
  keyHex: string;
  custodyEpoch: string;
  bindingRevision: string;
  expiresAt: number;
  /** A reviewed successor recipient. The policy's enrollment origin anchors authority history. */
  origin?: string;
}

export interface RoutePolicy {
  routeId: string;
  action: string;
  origin: string;
  chainId: string;
  tokenId: string;
  enrollment: Enrollment;
  expiresAt: number;
  successor?: SuccessorApproval;
  reviewedApproval?: ReviewedApproval;
}

export function supplierOrigin(policy: Pick<RoutePolicy, 'origin' | 'reviewedApproval'>): string {
  return policy.reviewedApproval?.origin ?? policy.origin;
}

export interface AuthorityState {
  checkpoint: Checkpoint;
  owner: string;
  active: boolean;
  referenceKeyHex: string | null;
  verifiedKeyHex: string | null;
  custodyEpoch: string;
  bindingRevision: string;
  grant: 'original' | 'waiting' | 'successor' | 'invalid';
  successorEligible: boolean;
  reason?: string;
}

export function sameAccount(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return AccountAddress.isAlias(AccountAddress.fromBase58(a), AccountAddress.fromBase58(b));
  } catch {
    return false;
  }
}

export function validateCheckpoint(checkpoint: Checkpoint): void {
  if (!/^(0|[1-9]\d{0,19})$/.test(checkpoint.height) || BigInt(checkpoint.height) > 0xffffffffffffffffn ||
      !/^[a-f0-9]{64}$/.test(checkpoint.hash) || !Number.isSafeInteger(checkpoint.timeMs) || checkpoint.timeMs < 0) {
    throw new Error('Invalid checkpoint');
  }
}

export function enrolledState(policy: RoutePolicy, chain: ChainSnapshot): AuthorityState {
  validateCheckpoint(chain.checkpoint);
  const { checkpoint, owner, keyHex } = policy.enrollment;
  if (!chain.active || !sameAccount(owner, chain.owner) || keyHex !== chain.keyHex ||
      chain.checkpoint.hash !== checkpoint.hash || chain.checkpoint.height !== checkpoint.height ||
      chain.checkpoint.timeMs !== checkpoint.timeMs) {
    throw new Error('Enrollment does not match the finalized registry and key');
  }
  return {
    checkpoint: chain.checkpoint,
    owner: chain.owner,
    active: true,
    referenceKeyHex: chain.keyHex,
    verifiedKeyHex: chain.keyHex,
    custodyEpoch: `enrollment:${checkpoint.hash}`,
    bindingRevision: `enrollment:${checkpoint.hash}`,
    grant: 'original',
    successorEligible: Boolean(policy.successor),
  };
}

function invalidate(state: AuthorityState, reason: string): void {
  if (state.grant === 'invalid') return;
  state.grant = 'invalid';
  state.successorEligible = false;
  state.reason = reason;
}

function applyEvent(state: AuthorityState, event: AuthorityEvent, policy: RoutePolicy, now: number): void {
  switch (event.kind) {
    case 'transfer': {
      if (!sameAccount(state.owner, event.from)) throw new Error('Transfer history does not start at the expected owner');
      const successor = policy.successor;
      const eligible = state.grant === 'original' && state.successorEligible && successor &&
        successor.expiresAt > now && sameAccount(event.to, successor.owner);
      state.owner = event.to;
      state.custodyEpoch = event.id;
      state.bindingRevision = event.id;
      state.referenceKeyHex = null;
      state.successorEligible = false;
      if (eligible) {
        state.grant = 'waiting';
        state.reason = 'REBIND_REQUIRED';
      } else {
        invalidate(state, 'OWNER_CHANGED');
      }
      break;
    }
    case 'reference': {
      // A transfer clears the reference even on registry versions that also emit a clear event.
      if (state.referenceKeyHex === null && event.keyHex === null) return;
      state.referenceKeyHex = event.keyHex;
      state.bindingRevision = event.id;
      if (state.grant === 'waiting' && policy.successor && policy.successor.expiresAt > now &&
          policy.successor.keyHex === event.keyHex) {
        state.grant = 'successor';
        delete state.reason;
      } else {
        invalidate(state, 'BINDING_CHANGED');
      }
      break;
    }
    case 'key':
      if (event.keyHex === policy.successor?.keyHex) {
        state.successorEligible = false;
        if (state.grant === 'waiting') invalidate(state, 'BINDING_CHANGED');
      }
      if (event.keyHex === state.referenceKeyHex) {
        state.bindingRevision = event.id;
        invalidate(state, 'BINDING_CHANGED');
      }
      break;
    case 'status':
      state.active = event.active;
      state.bindingRevision = event.id;
      invalidate(state, 'AGENT_STATUS_CHANGED');
      break;
    default:
      throw new Error('Unsupported authority event');
  }
}

export function advanceAuthority(previous: AuthorityState, chain: ChainSnapshot, policy: RoutePolicy, now: number): AuthorityState {
  validateCheckpoint(chain.checkpoint);
  if (BigInt(chain.checkpoint.height) < BigInt(previous.checkpoint.height) ||
      chain.checkpoint.timeMs < previous.checkpoint.timeMs ||
      (chain.checkpoint.height === previous.checkpoint.height &&
        (chain.checkpoint.hash !== previous.checkpoint.hash || chain.events.length !== 0))) {
    throw new Error('Non-monotonic finalized checkpoint');
  }
  const state = { ...previous, checkpoint: chain.checkpoint };
  const ids = new Set<string>();
  for (const event of chain.events) {
    if (!event.id || ids.has(event.id)) throw new Error('Missing or repeated authority event ID');
    ids.add(event.id);
    applyEvent(state, event, policy, now);
  }
  if (!sameAccount(state.owner, chain.owner) || state.active !== chain.active ||
      (chain.keyHex !== null && chain.keyHex !== state.referenceKeyHex)) {
    throw new Error('Finalized history and current registry state disagree');
  }
  if (state.referenceKeyHex !== null && chain.keyHex === null) invalidate(state, 'BINDING_UNVERIFIED');
  state.verifiedKeyHex = chain.keyHex;
  return state;
}

export function holdReason(state: AuthorityState, now: number, policy: RoutePolicy, requireReviewedSuccessor = false): string | undefined {
  if (policy.expiresAt <= now) return 'POLICY_EXPIRED';
  if (!state.active) return 'AGENT_INACTIVE';
  const approval = policy.reviewedApproval;
  if (approval) {
    if (now >= approval.expiresAt) return 'REVIEW_APPROVAL_EXPIRED';
    if (!state.verifiedKeyHex) return 'REBIND_REQUIRED';
    if (state.custodyEpoch !== approval.custodyEpoch || state.bindingRevision !== approval.bindingRevision ||
        !sameAccount(state.owner, approval.owner) || state.verifiedKeyHex !== approval.keyHex ||
        BigInt(state.checkpoint.height) < BigInt(approval.checkpoint.height) ||
        (state.checkpoint.height === approval.checkpoint.height && state.checkpoint.hash !== approval.checkpoint.hash)) {
      return 'REVIEW_APPROVAL_CHANGED';
    }
    return undefined;
  }
  if (state.grant === 'invalid' || state.grant === 'waiting') return state.reason ?? 'REAUTHORIZATION_REQUIRED';
  if (state.grant === 'successor') {
    if (requireReviewedSuccessor || !policy.successor) return 'SUCCESSOR_NOT_APPROVED';
    if (policy.successor.expiresAt <= now) return 'SUCCESSOR_APPROVAL_EXPIRED';
  }
  if (state.referenceKeyHex === null) return 'REBIND_REQUIRED';
  return undefined;
}
