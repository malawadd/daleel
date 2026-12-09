import { v } from 'convex/values';
import { internal } from './_generated/api';
import { internalMutation, internalQuery } from './_generated/server';

export const registerChallenge = internalMutation({
  args: { challengeId: v.string(), expiresAt: v.number(), wrappedKey: v.string() },
  handler: async (ctx, input): Promise<boolean> => {
    if (input.expiresAt <= Date.now()) return false;
    const existing = await ctx.db.query('supplierChallenges')
      .withIndex('by_challenge', (q) => q.eq('challengeId', input.challengeId)).unique();
    if (existing) return false;
    const id = await ctx.db.insert('supplierChallenges', input);
    await ctx.scheduler.runAt(input.expiresAt, internal.supplierState.expireChallenge, { id });
    return true;
  },
});

export const expireChallenge = internalMutation({
  args: { id: v.id('supplierChallenges') },
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    if (row && row.expiresAt <= Date.now()) await ctx.db.delete(id);
  },
});

export const pendingChallenge = internalQuery({
  args: { challengeId: v.string() },
  handler: async (ctx, { challengeId }) => {
    const row = await ctx.db.query('supplierChallenges')
      .withIndex('by_challenge', (q) => q.eq('challengeId', challengeId)).unique();
    return row && row.expiresAt > Date.now() ? row : null;
  },
});

export const acceptJob = internalMutation({
  args: {
    challengeRow: v.id('supplierChallenges'),
    tenantId: v.string(), routeId: v.string(), requestId: v.string(), action: v.string(), challengeId: v.string(),
    envelopeSha256: v.string(), receiptId: v.string(), signedReceipt: v.string(), encryptedJob: v.string(),
    category: v.union(v.literal('security'), v.literal('service-disruption'), v.literal('billing'), v.literal('general')),
  },
  handler: async (ctx, { challengeRow, ...entry }): Promise<boolean> => {
    const row = await ctx.db.get(challengeRow);
    const acceptedAt = Date.now();
    if (!row || row.challengeId !== entry.challengeId || row.expiresAt <= acceptedAt) return false;

    const existing = await ctx.db.query('supplierInbox').withIndex('by_request', (q) => q
      .eq('tenantId', entry.tenantId).eq('routeId', entry.routeId).eq('requestId', entry.requestId)).unique();
    if (existing) return false;

    await ctx.db.insert('supplierInbox', { ...entry, acceptedAt });
    await ctx.db.delete(challengeRow);
    return true;
  },
});
