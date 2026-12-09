"use node";

import { createCipheriv, createDecipheriv, createPrivateKey, generateKeyPairSync, randomBytes, sign, type JsonWebKey, type KeyObject } from 'node:crypto';
import { AccountAddress } from '@concordium/web-sdk';
import { ConvexError, v } from 'convex/values';
import { accountAliasEqual, KEY_NAMESPACE, KEY_TYPE, TESTNET_GENESIS, TESTNET_KEYS } from '../convex-core/concordium/abi';
import { signingPublicKeyHex } from '../convex-core/protocol';
import { internal } from './_generated/api';
import { action, type ActionCtx } from './_generated/server';
import { liveAuthority } from './chain';

const RUNTIME_LIFETIME_MS = 24 * 60 * 60_000;

export function supplierWrapKey(): Buffer {
  const encoded = process.env.DALEEL_STAGING_SUPPLIER_WRAP_KEY ?? '';
  const wrapKey = Buffer.from(encoded, 'base64url');
  if (wrapKey.length !== 32 || wrapKey.toString('base64url') !== encoded) {
    throw new Error('Invalid staging supplier encryption key');
  }
  return wrapKey;
}

export function encryptRecord(key: Buffer, context: string, value: unknown): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(context));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString('base64url');
}

export function decryptRecord(key: Buffer, context: string, value: string): unknown {
  const packet = Buffer.from(value, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, packet.subarray(0, 12));
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(packet.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(packet.subarray(28)), decipher.final()]).toString('utf8'));
}

function runtimeContext({ tokenId, owner, keyHex }: { tokenId: string; owner: string; keyHex: string }): string {
  return JSON.stringify(['runtime-key', tokenId, owner, keyHex]);
}

export async function loadRuntimeSigningKey(ctx: ActionCtx, binding: {
  tokenId: string; owner: string; keyHex: string;
}, wrapKey: Buffer): Promise<KeyObject | null> {
  const record = await ctx.runQuery(internal.runtimeState.readRuntimeKey, { tokenId: binding.tokenId, keyHex: binding.keyHex });
  if (!record || record.expiresAt <= Date.now() || !accountAliasEqual(record.owner, binding.owner)) return null;
  const key = decryptRecord(wrapKey, runtimeContext(record), record.encryptedKey) as JsonWebKey;
  const privateKey = createPrivateKey({ key, format: 'jwk' });
  if (signingPublicKeyHex(privateKey) !== binding.keyHex) throw new Error('Stored runtime key does not match its public key');
  return privateKey;
}

function binaryU64(value: bigint): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(value);
  return bytes;
}

function bytestring(value: string | Buffer): Buffer {
  const bytes = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
  const length = Buffer.alloc(4);
  length.writeUInt32LE(bytes.length);
  return Buffer.concat([length, bytes]);
}

function cis8Proof(owner: AccountAddress.Type, keyHex: string, privateKey: KeyObject): string {
  const payload = Buffer.concat([
    Buffer.from('CIS-8/v1/canonical'), Buffer.from(owner.decodedAddress),
    binaryU64(TESTNET_KEYS.index), binaryU64(TESTNET_KEYS.subindex), Buffer.from(TESTNET_GENESIS, 'hex'),
    bytestring(KEY_NAMESPACE), bytestring(KEY_NAMESPACE), bytestring(KEY_TYPE),
    bytestring(Buffer.from(keyHex, 'hex')), bytestring('solana-ed25519'),
  ]);
  return sign(null, payload, privateKey).toString('hex');
}

export const provision = action({
  args: { sessionId: v.id('sessions'), secret: v.string(), owner: v.string() },
  returns: v.object({ tokenId: v.string(), keyHex: v.string(), proofHex: v.string(), expiresAt: v.number() }),
  handler: async (ctx, { sessionId, secret, owner }): Promise<{
    tokenId: string; keyHex: string; proofHex: string; expiresAt: number;
  }> => {
    const session = await ctx.runQuery(internal.sessions.getWatch, { sessionId, secret });
    if (!session?.tokenId || !session.authorityOwner || (session.watchExpiresAt ?? 0) <= Date.now()) {
      throw new ConvexError('Start a watch and wait for the finalized Testnet owner.');
    }
    let wallet: AccountAddress.Type;
    try {
      wallet = AccountAddress.fromBase58(owner);
    } catch {
      throw new ConvexError('Connect a valid Concordium Testnet wallet.');
    }
    const { tokenId, checkpoint } = session;
    const authority = await liveAuthority(tokenId);
    if (!authority.active || authority.owner !== session.authorityOwner || !accountAliasEqual(authority.owner, owner)) {
      throw new ConvexError('The connected wallet must own the active agent at a finalized checkpoint.');
    }

    const wrapKey = supplierWrapKey();
    const watched = { sessionId, secret, tokenId, owner: authority.owner, checkpoint };
    let runtime = await ctx.runQuery(internal.runtimeState.getSessionRuntimeKey, watched);
    let privateKey: KeyObject | null = null;
    if (!runtime) {
      const generated = generateKeyPairSync('ed25519').privateKey;
      const keyHex = signingPublicKeyHex(generated);
      const encryptedKey = encryptRecord(wrapKey, runtimeContext({ ...watched, keyHex }), generated.export({ format: 'jwk' }));
      runtime = await ctx.runMutation(internal.runtimeState.storeRuntimeKey, {
        ...watched, keyHex, encryptedKey, expiresAt: Date.now() + RUNTIME_LIFETIME_MS,
      });
      if (runtime.keyHex === keyHex) privateKey = generated;
    }
    privateKey ??= await loadRuntimeSigningKey(ctx, { tokenId, owner: authority.owner, keyHex: runtime.keyHex }, wrapKey);
    if (!privateKey) throw new ConvexError('The provisioned runtime key is unavailable. Start a new watch.');
    return { tokenId, keyHex: runtime.keyHex, proofHex: cis8Proof(wallet, runtime.keyHex, privateKey), expiresAt: runtime.expiresAt };
  },
});
