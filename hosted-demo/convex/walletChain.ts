"use node";

import { BlockHash, TransactionHash } from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { ConvexError, v } from 'convex/values';
import { TESTNET_GENESIS } from '../convex-core/concordium/abi.js';
import { internal } from './_generated/api';
import { action } from './_generated/server';

const reader = new ConcordiumGRPCNodeClient('grpc.testnet.concordium.com', 20_000, credentials.createSsl(), { timeout: 10_000 });

export const resolveMint = action({
  args: { sessionId: v.id('sessions'), secret: v.string(), transactionHash: v.string() },
  returns: v.string(),
  handler: async (ctx, { sessionId, secret, transactionHash }): Promise<string> => {
    if (!await ctx.runQuery(internal.sessions.getWatch, { sessionId, secret })) throw new ConvexError('Start a Daleel session first.');
    if (!/^[a-f0-9]{64}$/i.test(transactionHash)) throw new ConvexError('Enter a valid Concordium transaction hash.');
    const consensus = await reader.getConsensusStatus();
    if (BlockHash.toHexString(consensus.genesisBlock) !== TESTNET_GENESIS) throw new ConvexError('The Testnet node could not be verified.');
    const status = await reader.getBlockItemStatus(TransactionHash.fromHexString(transactionHash));
    if (status.status !== 'finalized') throw new ConvexError('The mint has not finalized yet. Try again in a moment.');
    const { summary } = status.outcome;
    if (!summary || summary.type !== 'accountTransaction' || summary.transactionType !== 'update') throw new ConvexError('This transaction did not register a Testnet agent.');
    const tokenIds: string[] = [];
    for (const effect of summary.events) {
      if (effect?.tag !== 'Updated' || effect.address.index !== 12802n || effect.address.subindex !== 0n) continue;
      for (const event of effect.events) {
        const bytes = Buffer.from(event.buffer);
        if (bytes[0] === 240 && bytes[1] === 8 && bytes.length >= 10) tokenIds.push(bytes.readBigUInt64LE(2).toString());
      }
    }
    if (tokenIds.length !== 1) throw new ConvexError('Expected exactly one registered agent in this transaction.');
    return tokenIds[0];
  },
});
