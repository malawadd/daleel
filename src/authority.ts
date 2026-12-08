import { advanceAuthority, enrolledState, validateCheckpoint } from './policy.js';
import type { AuthorityState, RoutePolicy } from './policy.js';
import type { SqliteGateStore } from './store.js';
import type { ChainReader, Checkpoint, IncrementalChainRead } from './types.js';

export class Held extends Error {
  constructor(readonly reason: string, readonly checkpoint?: Checkpoint, readonly target?: Checkpoint) {
    super(reason);
  }
}

function incompleteHistory({ snapshot, head }: IncrementalChainRead, after: Checkpoint): boolean {
  const at = snapshot.checkpoint;
  validateCheckpoint(head);
  validateCheckpoint(at);
  const end = BigInt(at.height);
  const target = BigInt(head.height);
  if (end > target || at.timeMs > head.timeMs ||
      (end === target && (at.hash !== head.hash || at.timeMs !== head.timeMs))) throw new Error('Invalid history target');
  if (end < target && end <= BigInt(after.height)) throw new Error('History segment did not advance');
  return end < target;
}

export async function observeAuthority(
  chain: ChainReader, store: SqliteGateStore, policy: RoutePolicy, stateKey: string, maxCheckpointAgeMs: number,
): Promise<AuthorityState> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const stored = store.getAuthority(stateKey);
    const initial = policy.enrollment.checkpoint;
    let observed;
    if (stored) {
      observed = stored.state;
    } else {
      try {
        observed = enrolledState(policy, await chain.read(policy.tokenId, undefined, initial));
      } catch {
        throw new Held('ENROLLMENT_UNVERIFIED');
      }
    }
    let read: IncrementalChainRead;
    try {
      if (chain.readIncremental) read = await chain.readIncremental(policy.tokenId, observed.checkpoint);
      else {
        const snapshot = await chain.read(policy.tokenId, observed.checkpoint);
        read = { snapshot, head: snapshot.checkpoint };
      }
    } catch {
      throw new Held('CHAIN_STATE_UNAVAILABLE');
    }
    const { snapshot, head } = read;
    const now = Date.now();
    let state;
    let incomplete;
    try {
      incomplete = incompleteHistory(read, observed.checkpoint);
      state = advanceAuthority(observed, snapshot, policy, now);
    } catch {
      throw new Held('CHAIN_HISTORY_UNVERIFIED', snapshot.checkpoint);
    }
    if (head.timeMs - now > 5_000 || (!incomplete && now - head.timeMs > maxCheckpointAgeMs)) {
      throw new Held('CHAIN_STATE_STALE', snapshot.checkpoint);
    }
    if (store.saveAuthority(stateKey, stored?.revision, state)) {
      if (incomplete) throw new Held('CHAIN_HISTORY_CATCHING_UP', state.checkpoint, head);
      return state;
    }
  }
  throw new Held('AUTHORITY_CHECK_IN_PROGRESS');
}
