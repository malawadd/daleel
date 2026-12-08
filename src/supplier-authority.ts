import { createHash } from 'node:crypto';
import { observeAuthority } from './authority.js';
import { sameAccount, validateCheckpoint } from './policy.js';
import type { RoutePolicy } from './policy.js';
import type { SqliteGateStore } from './store.js';
import type { ChainReader, DispatchContext } from './types.js';

export interface RegistrySupplierAuthorityOptions {
  chain: ChainReader;
  store: SqliteGateStore;
  /** Supplier-owned route and enrollment. Customer-specific successor permissions are evaluated by each buyer. */
  route: Omit<RoutePolicy, 'successor' | 'reviewedApproval'>;
  tenantIds: readonly string[];
  maxCheckpointAgeMs?: number;
}

export function createRegistrySupplierAuthority(options: RegistrySupplierAuthorityOptions) {
  const { chain, store, maxCheckpointAgeMs = 90_000 } = options;
  const policy = structuredClone(options.route);
  const tenants = new Set(options.tenantIds);
  if (tenants.size === 0 || !Number.isSafeInteger(maxCheckpointAgeMs) || maxCheckpointAgeMs < 1 ||
      (chain.chainId !== undefined && chain.chainId !== policy.chainId)) {
    throw new Error('Invalid registry supplier authority configuration');
  }
  validateCheckpoint(policy.enrollment.checkpoint);
  const stateKey = `supplier:${createHash('sha256').update(JSON.stringify(policy)).digest('hex')}`;
  const latest = () => observeAuthority(chain, store, policy, stateKey, maxCheckpointAgeMs);

  return {
    async authorize(context: Readonly<DispatchContext>, keyHex: string): Promise<boolean> {
      if (!tenants.has(context.tenantId) || context.chainId !== policy.chainId || context.tokenId !== policy.tokenId ||
          context.origin !== policy.origin || context.routeId !== policy.routeId || context.action !== policy.action ||
          Date.now() >= policy.expiresAt) return false;
      try {
        const state = await latest();
        return state.active && sameAccount(state.owner, context.owner) && state.verifiedKeyHex === keyHex &&
          state.custodyEpoch === context.custodyEpoch && state.bindingRevision === context.bindingRevision;
      } catch {
        return false;
      }
    },
    /** Refresh the supplier cursor while idle. The handler still checks authority on every proof and job. */
    async synchronize(): Promise<void> { await latest(); },
  };
}
