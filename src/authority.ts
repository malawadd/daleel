import { advanceAuthority, enrolledState } from './policy.js';
import type { AuthorityState, RoutePolicy } from './policy.js';
import type { SqliteGateStore } from './store.js';
import type { ChainReader, Checkpoint } from './types.js';

export class Held extends Error {
  constructor(readonly reason: string, readonly checkpoint?: Checkpoint) {
    super(reason);
  }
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
    let snapshot;
    try {
      snapshot = await chain.read(policy.tokenId, observed.checkpoint);
    } catch {
      throw new Held('CHAIN_STATE_UNAVAILABLE');
    }
    const now = Date.now();
    if (now - snapshot.checkpoint.timeMs > maxCheckpointAgeMs || snapshot.checkpoint.timeMs - now > 5_000) {
      throw new Held('CHAIN_STATE_STALE', snapshot.checkpoint);
    }
    let state;
    try {
      state = advanceAuthority(observed, snapshot, policy, now);
    } catch {
      throw new Held('CHAIN_HISTORY_UNVERIFIED', snapshot.checkpoint);
    }
    if (store.saveAuthority(stateKey, stored?.revision, state)) return state;
  }
  throw new Held('AUTHORITY_CHECK_IN_PROGRESS');
}
