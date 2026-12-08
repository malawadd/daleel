import { randomUUID } from 'node:crypto';
import type { AuthorityInspection } from '../gate.js';
import { sameAccount, validateCheckpoint } from '../policy.js';
import type { RoutePolicy } from '../policy.js';
import { parseChallenge, verifySupplierProof } from '../protocol.js';
import type { ProofChallenge, SupplierTransport } from '../types.js';

const lifetimeMs = 15_000;
const runtimeKey = /^[a-f0-9]{64}$/;

export interface VerifySupplierRuntimeOptions {
  tenantId: string;
  policy: Pick<RoutePolicy, 'routeId' | 'action' | 'origin' | 'chainId' | 'tokenId' | 'expiresAt'>;
  /** Return the latest finalized authority for this route, including a reviewed candidate when needed. */
  authority: () => Promise<AuthorityInspection>;
  transport: Pick<SupplierTransport, 'requestProof'>;
}

export interface SupplierRuntimeProof {
  observed: AuthorityInspection;
  confirmed: AuthorityInspection;
  proofExpiresAt: number;
}

export class SupplierRuntimeProbeError extends Error {
  constructor(readonly code: 'SUPPLIER_KEY_MISSING' | 'SUPPLIER_PROOF_UNVERIFIED' | 'AUTHORITY_CHANGED' | 'POLICY_EXPIRED') {
    super(code);
  }
}

function sameBinding(before: AuthorityInspection, after: AuthorityInspection): boolean {
  if (after.routeId !== before.routeId || !sameAccount(before.owner, after.owner) || before.keyHex !== after.keyHex ||
      before.custodyEpoch !== after.custodyEpoch || before.bindingRevision !== after.bindingRevision) return false;
  const previous = before.checkpoint;
  const current = after.checkpoint;
  validateCheckpoint(current);
  return current.timeMs >= previous.timeMs && (BigInt(current.height) > BigInt(previous.height) ||
    (current.height === previous.height && current.hash === previous.hash && current.timeMs === previous.timeMs));
}

async function beforeExpiry<T>(expiresAt: number, work: Promise<T>, code: 'SUPPLIER_PROOF_UNVERIFIED' | 'AUTHORITY_CHANGED'): Promise<T> {
  const remaining = expiresAt - Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const elapsed = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new SupplierRuntimeProbeError(code)), Math.max(0, remaining));
    });
    const result = await Promise.race([work, elapsed]);
    if (Date.now() >= expiresAt) throw new SupplierRuntimeProbeError(code);
    return result;
  } finally { clearTimeout(timer); }
}

/** Verify the runtime key for one finalized route without materializing or dispatching any work. */
export async function verifySupplierRuntime({ tenantId, policy, authority, transport }: VerifySupplierRuntimeOptions): Promise<SupplierRuntimeProof> {
  const { routeId, action, origin, chainId, tokenId, expiresAt: policyExpiry } = policy;
  if (!Number.isSafeInteger(policyExpiry) || policyExpiry <= Date.now()) throw new SupplierRuntimeProbeError('POLICY_EXPIRED');
  const observed = structuredClone(await authority());
  if (observed.routeId !== routeId) throw new SupplierRuntimeProbeError('AUTHORITY_CHANGED');
  if (!observed.keyHex || !runtimeKey.test(observed.keyHex)) throw new SupplierRuntimeProbeError('SUPPLIER_KEY_MISSING');
  validateCheckpoint(observed.checkpoint);
  const now = Date.now();
  if (policyExpiry <= now) throw new SupplierRuntimeProbeError('POLICY_EXPIRED');
  const proofExpiresAt = Math.min(now + lifetimeMs, policyExpiry);
  const challenge: ProofChallenge = Object.freeze(parseChallenge({
    tenantId, routeId, action, origin, chainId, tokenId, owner: observed.owner, custodyEpoch: observed.custodyEpoch,
    bindingRevision: observed.bindingRevision, requestId: `probe-${randomUUID()}`, challengeId: randomUUID(), expiresAt: proofExpiresAt,
  }, now));

  try {
    const signed = await beforeExpiry(proofExpiresAt, transport.requestProof(challenge), 'SUPPLIER_PROOF_UNVERIFIED');
    await verifySupplierProof(signed, challenge, observed.keyHex);
  } catch {
    throw new SupplierRuntimeProbeError('SUPPLIER_PROOF_UNVERIFIED');
  }
  if (Date.now() >= proofExpiresAt) throw new SupplierRuntimeProbeError('SUPPLIER_PROOF_UNVERIFIED');

  const confirmed = structuredClone(await beforeExpiry(proofExpiresAt, authority(), 'AUTHORITY_CHANGED'));
  if (!sameBinding(observed, confirmed)) throw new SupplierRuntimeProbeError('AUTHORITY_CHANGED');
  return { observed, confirmed, proofExpiresAt };
}
