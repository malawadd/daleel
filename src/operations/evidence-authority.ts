import { accountAliasEqual, ConcordiumTestnetReader, TESTNET_CHAIN_ID } from '../concordium.js';
import type { ChainReader, ChainSnapshot, Checkpoint } from '../types.js';
import { verifyHandoverEvidence } from './evidence.js';
import type { HandoverEvidenceDocument } from './evidence.js';

type Failure = 'TESTNET_EVIDENCE_REQUIRED' | 'AUTHORITY_UNAVAILABLE' | 'AUTHORITY_MISMATCH';
const failureMessage: Record<Failure, string> = {
  TESTNET_EVIDENCE_REQUIRED: 'Use a signed report from the pinned Concordium Testnet.',
  AUTHORITY_UNAVAILABLE: 'The Testnet node could not verify the recorded checkpoint.',
  AUTHORITY_MISMATCH: 'Recorded authority differs from the finalized Testnet state.',
};

export class HandoverAuthorityError extends Error {
  constructor(readonly code: Failure) {
    super(failureMessage[code]);
    this.name = 'HandoverAuthorityError';
  }
}

export interface VerifyHandoverEvidenceOnTestnetOptions {
  expectedFingerprint?: string;
  /** An independently configured reader of the pinned Concordium Testnet deployment. */
  reader?: ChainReader;
}

export interface VerifiedTestnetHandover {
  document: HandoverEvidenceDocument;
  finalizedAuthority: {
    network: typeof TESTNET_CHAIN_ID;
    successorCheckpoint: Checkpoint;
    previousCheckpoint?: Checkpoint;
  };
}

function sameCheckpoint(a: Checkpoint, b: Checkpoint): boolean {
  return a.height === b.height && a.hash === b.hash && a.timeMs === b.timeMs;
}

function matchesBinding(state: ChainSnapshot | undefined, binding: { owner: string; keyHex: string; checkpoint: Checkpoint }): boolean {
  return state !== undefined && sameCheckpoint(state.checkpoint, binding.checkpoint) && state.active && state.keyHex === binding.keyHex &&
    accountAliasEqual(state.owner, binding.owner);
}

/** Verify the customer signature, then independently read the approved and previous binding checkpoints. */
export async function verifyHandoverEvidenceOnTestnet(input: unknown, {
  expectedFingerprint, reader,
}: VerifyHandoverEvidenceOnTestnetOptions = {}): Promise<VerifiedTestnetHandover> {
  const document = verifyHandoverEvidence(input, expectedFingerprint);
  if (document.mode !== 'testnet' || document.route.chainId !== TESTNET_CHAIN_ID ||
      (reader !== undefined && reader.chainId !== TESTNET_CHAIN_ID)) {
    throw new HandoverAuthorityError('TESTNET_EVIDENCE_REQUIRED');
  }
  const { tokenId } = document.route;
  const { binding, previousBinding } = document.approval;
  if (previousBinding && (BigInt(previousBinding.checkpoint.height) > BigInt(binding.checkpoint.height) ||
      previousBinding.checkpoint.timeMs > binding.checkpoint.timeMs ||
      (previousBinding.checkpoint.height === binding.checkpoint.height && !sameCheckpoint(previousBinding.checkpoint, binding.checkpoint)))) {
    throw new HandoverAuthorityError('AUTHORITY_MISMATCH');
  }

  const chain = reader ?? new ConcordiumTestnetReader();
  async function finalizedAt(checkpoint: Checkpoint): Promise<ChainSnapshot> {
    try {
      return await chain.read(tokenId, undefined, checkpoint);
    } catch {
      throw new HandoverAuthorityError('AUTHORITY_UNAVAILABLE');
    }
  }
  const approved = finalizedAt(binding.checkpoint);
  const previous = previousBinding && (sameCheckpoint(previousBinding.checkpoint, binding.checkpoint)
    ? approved : finalizedAt(previousBinding.checkpoint));
  const [approvedState, previousState] = await Promise.all([approved, previous]);
  if (!matchesBinding(approvedState, binding) || (previousBinding && !matchesBinding(previousState, previousBinding))) {
    throw new HandoverAuthorityError('AUTHORITY_MISMATCH');
  }

  return {
    document,
    finalizedAuthority: {
      network: TESTNET_CHAIN_ID,
      successorCheckpoint: binding.checkpoint,
      ...(previousBinding && { previousCheckpoint: previousBinding.checkpoint }),
    },
  };
}
