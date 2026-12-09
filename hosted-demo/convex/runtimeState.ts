import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalMutation, internalQuery } from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";

const MAX_RUNTIME_KEYS = 4;
const KEY_TTL_MS = 24 * 60 * 60_000;
const WATCH_FRESHNESS_MS = 45_000;
const KEY_HEX = /^[a-f0-9]{64}$/;
const enrollmentArgs = {
  sessionId: v.id("sessions"),
  secret: v.string(),
  tokenId: v.string(),
  owner: v.string(),
  checkpoint: v.number(),
};

async function verifyEnrollment(
  ctx: QueryCtx | MutationCtx,
  args: { sessionId: Id<"sessions">; secret: string; tokenId: string; owner: string; checkpoint: number },
  now: number,
) {
  const session = await ctx.db.get(args.sessionId);
  if (!session || session.secret !== args.secret) throw new ConvexError("Session credentials are invalid.");
  if (session.tokenId !== args.tokenId || session.authorityOwner !== args.owner ||
      session.checkpoint !== args.checkpoint || !session.active || session.watchError ||
      session.watchVerifiedRevision !== session.watchRevision || session.watchExpiresAt === undefined ||
      session.watchExpiresAt <= now || session.observedAt === undefined ||
      now - session.observedAt > WATCH_FRESHNESS_MS) {
    throw new ConvexError("Refresh the watched agent and verify its current owner before enrolling a runtime.");
  }
}

export const getSessionRuntimeKey = internalQuery({
  args: enrollmentArgs,
  handler: async (ctx, args) => {
    const now = Date.now();
    await verifyEnrollment(ctx, args, now);
    const entries = await ctx.db.query("runtimeKeys")
      .withIndex("by_session", (q) => q.eq("sessionId", args.sessionId))
      .take(MAX_RUNTIME_KEYS);
    const entry = entries.find((key) => key.expiresAt > now && key.tokenId === args.tokenId && key.owner === args.owner);
    return entry ? { keyHex: entry.keyHex, expiresAt: entry.expiresAt } : null;
  },
});

export const storeRuntimeKey = internalMutation({
  args: { ...enrollmentArgs, keyHex: v.string(), encryptedKey: v.string(), expiresAt: v.number() },
  returns: v.object({ keyHex: v.string(), expiresAt: v.number(), created: v.boolean() }),
  handler: async (ctx, args) => {
    const now = Date.now();
    await verifyEnrollment(ctx, args, now);
    if (!KEY_HEX.test(args.keyHex) || !/^[A-Za-z0-9_-]{39,8192}$/.test(args.encryptedKey) ||
        !Number.isSafeInteger(args.expiresAt) || args.expiresAt <= now || args.expiresAt > now + KEY_TTL_MS + 5_000) {
      throw new ConvexError("The runtime key enrollment is invalid.");
    }

    const entries = await ctx.db.query("runtimeKeys")
      .withIndex("by_session", (q) => q.eq("sessionId", args.sessionId))
      .take(MAX_RUNTIME_KEYS);
    const current = entries.find((key) => key.expiresAt > now && key.tokenId === args.tokenId && key.owner === args.owner);
    if (current) return { keyHex: current.keyHex, expiresAt: current.expiresAt, created: false };

    for (const entry of entries) {
      if (entry.expiresAt <= now) await ctx.db.delete(entry._id);
    }
    if (entries.filter((entry) => entry.expiresAt > now).length >= MAX_RUNTIME_KEYS) {
      throw new ConvexError("This session has reached its runtime key limit.");
    }
    const existing = await ctx.db.query("runtimeKeys")
      .withIndex("by_token_key", (q) => q.eq("tokenId", args.tokenId).eq("keyHex", args.keyHex))
      .unique();
    if (existing) throw new ConvexError("The runtime key is already enrolled.");

    const expiresAt = Math.min(args.expiresAt, now + KEY_TTL_MS);
    const runtimeKeyId = await ctx.db.insert("runtimeKeys", {
      sessionId: args.sessionId,
      tokenId: args.tokenId,
      owner: args.owner,
      keyHex: args.keyHex,
      encryptedKey: args.encryptedKey,
      expiresAt,
    });
    await ctx.scheduler.runAt(expiresAt, internal.runtimeState.expireRuntimeKey, { runtimeKeyId });
    return { keyHex: args.keyHex, expiresAt, created: true };
  },
});

export const readRuntimeKey = internalQuery({
  args: { tokenId: v.string(), keyHex: v.string() },
  handler: async (ctx, { tokenId, keyHex }) => {
    if (!KEY_HEX.test(keyHex)) return null;
    const entry = await ctx.db.query("runtimeKeys")
      .withIndex("by_token_key", (q) => q.eq("tokenId", tokenId).eq("keyHex", keyHex))
      .unique();
    if (!entry || entry.expiresAt <= Date.now()) return null;
    return { sessionId: entry.sessionId, tokenId, owner: entry.owner, keyHex, encryptedKey: entry.encryptedKey, expiresAt: entry.expiresAt };
  },
});

export const expireRuntimeKey = internalMutation({
  args: { runtimeKeyId: v.id("runtimeKeys") },
  returns: v.null(),
  handler: async (ctx, { runtimeKeyId }) => {
    const entry = await ctx.db.get(runtimeKeyId);
    if (entry && entry.expiresAt <= Date.now()) await ctx.db.delete(runtimeKeyId);
    return null;
  },
});
