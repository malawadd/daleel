"use node";

import { ConcordiumTestnetReader, accountAliasEqual } from '../convex-core/concordium.js';
import type { Checkpoint } from '../convex-core/types.js';

export interface LiveAuthority {
  checkpoint: Checkpoint;
  owner: string;
  keyHex: string | null;
  referenceKeyHex?: string | null;
  active: boolean;
  custodyEpoch: string;
  bindingRevision: string;
  transactionHash?: string;
}

const reader = new ConcordiumTestnetReader({ maxHistoryBlocks: 512 });

export function validAgentId(value: string): boolean {
  return /^(0|[1-9]\d{0,19})$/.test(value) && BigInt(value) <= 0xffffffffffffffffn;
}

export async function liveAuthority(tokenId: string, cursor?: LiveAuthority): Promise<LiveAuthority> {
  if (!validAgentId(tokenId)) throw new Error('Enter a numeric Concordium Testnet agent ID.');
  const snapshot = await reader.read(tokenId, cursor?.checkpoint);
  if (Date.now() - snapshot.checkpoint.timeMs > 90_000 || snapshot.checkpoint.timeMs > Date.now() + 5000) {
    throw new Error('Concordium Testnet finality is temporarily unavailable.');
  }
  if (!cursor) {
    const enrollment = `enrollment:${snapshot.checkpoint.hash}`;
    return {
      checkpoint: snapshot.checkpoint, owner: snapshot.owner, keyHex: snapshot.keyHex,
      referenceKeyHex: snapshot.keyHex, active: snapshot.active, custodyEpoch: enrollment, bindingRevision: enrollment,
    };
  }

  let { owner, custodyEpoch, bindingRevision, active, transactionHash } = cursor;
  let reference = cursor.referenceKeyHex === undefined ? cursor.keyHex : cursor.referenceKeyHex;
  for (const event of snapshot.events) {
    if (event.kind === 'transfer') {
      if (!accountAliasEqual(owner, event.from)) throw new Error('Finalized transfer history disagrees with the enrolled owner.');
      owner = event.to;
      reference = null;
      custodyEpoch = event.id;
    } else if (event.kind === 'reference') {
      if (reference === null && event.keyHex === null) continue;
      reference = event.keyHex;
    } else if (event.kind === 'key') {
      if (event.keyHex !== reference) continue;
    } else {
      active = event.active;
    }
    bindingRevision = event.id;
    transactionHash = event.id.split(':')[1];
  }
  if (!accountAliasEqual(owner, snapshot.owner) || active !== snapshot.active ||
      (snapshot.keyHex !== null && reference !== snapshot.keyHex)) {
    throw new Error('Finalized history and the registry snapshot disagree.');
  }
  return {
    checkpoint: snapshot.checkpoint, owner: snapshot.owner, keyHex: snapshot.keyHex,
    referenceKeyHex: reference, active: snapshot.active, custodyEpoch, bindingRevision,
    ...(transactionHash ? { transactionHash } : {}),
  };
}
