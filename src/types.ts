export interface Checkpoint {
  height: string;
  hash: string;
  timeMs: number;
}

export type AuthorityEvent =
  | { kind: 'transfer'; id: string; from: string; to: string }
  | { kind: 'reference'; id: string; keyHex: string | null }
  | { kind: 'key'; id: string; keyHex: string }
  | { kind: 'status'; id: string; active: boolean };

export interface ChainSnapshot {
  checkpoint: Checkpoint;
  owner: string;
  active: boolean;
  keyHex: string | null;
  events: AuthorityEvent[];
}

export interface ChainReader {
  readonly chainId?: string;
  /** Includes ordered finalized events strictly after `after`, up to the returned snapshot. */
  read(tokenId: string, after?: Checkpoint, until?: Checkpoint): Promise<ChainSnapshot>;
  /** Read one bounded contiguous segment toward a head observed on the same trusted chain. */
  readIncremental?(tokenId: string, after: Checkpoint): Promise<IncrementalChainRead>;
}

export interface IncrementalChainRead {
  snapshot: ChainSnapshot;
  head: Checkpoint;
}

export interface DispatchRequest {
  routeId: string;
  action: string;
  requestId: string;
}

export interface DispatchContext extends DispatchRequest {
  tenantId: string;
  origin: string;
  chainId: string;
  tokenId: string;
  owner: string;
  custodyEpoch: string;
  bindingRevision: string;
}

export interface ProofChallenge extends DispatchContext {
  challengeId: string;
  expiresAt: number;
}

export const SUPPLIER_RECEIPT_HEADER = 'x-daleel-receipt';
export const SUPPLIER_RECEIPT_VERSION = 'v1';
export const MAX_SIGNED_SUPPLIER_RECEIPT_BYTES = 8 * 1024;

export interface SupplierSendAttempt {
  challenge: ProofChallenge;
  keyHex: string;
  envelopeSha256: string;
  /** Buyer-local approval fence. Excluded from supplier messages and receipt signatures. */
  canaryApprovalEventId?: number;
}

export interface SupplierTransport {
  requestProof(challenge: ProofChallenge): Promise<string>;
  deliver(challenge: ProofChallenge, envelope: string, options?: { signedReceipt?: boolean }): Promise<{ receiptId: string; signedReceipt?: string }>;
}

interface Evidence {
  evidenceId: string;
  checkpoint?: Checkpoint;
}

export type DispatchResult = Evidence & (
  | { status: 'delivered'; receiptId: string; receiptSource?: 'supplier_signature' }
  | { status: 'held' | 'denied' | 'uncertain'; reason: string; historyTarget?: Checkpoint }
);
