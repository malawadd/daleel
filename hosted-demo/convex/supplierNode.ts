"use node";

import { createPrivateKey, KeyObject, randomUUID, type JsonWebKey } from 'node:crypto';
import { v } from 'convex/values';
import { importJWK, type JWK } from 'jose';
import { internal } from './_generated/api';
import { internalAction, type ActionCtx } from './_generated/server';
import { liveAuthority, validAgentId } from './chain.js';
import { decryptRecord, encryptRecord, loadRuntimeSigningKey, supplierWrapKey } from './runtimeNode';
import { TESTNET_CHAIN_ID } from '../convex-core/concordium/abi';
import {
  hasExactKeys,
  identicalChallenge,
  isRecord,
  issueSupplierProof,
  MAX_ENVELOPE_BYTES,
  openJob,
  parseChallenge,
  signingPublicKeyHex,
} from '../convex-core/protocol';
import { deliveryEnvelopeSha256, issueSupplierReceipt } from '../convex-core/receipts';
import type { ProofChallenge } from '../convex-core/types';

type SupplierResponse = { status: number; body: Record<string, string> };
type LiveAuthority = Awaited<ReturnType<typeof liveAuthority>>;
type Ticket = { subject: string; body: string };

function rejected(status: number, error: string): SupplierResponse {
  return { status, body: { error } };
}

function assertRoute(challenge: ProofChallenge) {
  if (challenge.origin !== process.env.DALEEL_STAGING_SUPPLIER_ORIGIN ||
      !validAgentId(challenge.tokenId) ||
      challenge.chainId !== TESTNET_CHAIN_ID || challenge.tenantId !== 'daleel-judging' ||
      challenge.routeId !== 'support-triage' || challenge.action !== 'triage') {
    throw new Error('Supplier route is not configured');
  }
}

async function signingKeyFor(ctx: ActionCtx, tokenId: string, owner: string, keyHex: string, wrapKey: Buffer) {
  const setting = process.env.DALEEL_STAGING_SUPPLIER_KEY;
  if (setting && tokenId === process.env.DALEEL_STAGING_SUPPLIER_TOKEN_ID) {
    const configured = JSON.parse(setting) as JsonWebKey | JsonWebKey[];
    for (const key of Array.isArray(configured) ? configured : [configured]) {
      const privateKey = createPrivateKey({ key, format: 'jwk' });
      if (signingPublicKeyHex(privateKey) === keyHex) return privateKey;
    }
  }
  return loadRuntimeSigningKey(ctx, { tokenId, owner, keyHex }, wrapKey);
}

function isAuthorized(challenge: ProofChallenge, authority: LiveAuthority, expectedKeyHex: string): boolean {
  return authority.active && authority.owner === challenge.owner && authority.keyHex === expectedKeyHex &&
    challenge.expiresAt > Date.now();
}

function parseTicket(job: unknown): Ticket {
  if (!isRecord(job) || !hasExactKeys(job, ['subject', 'body']) ||
      typeof job.subject !== 'string' || !job.subject.trim() || typeof job.body !== 'string' || !job.body.trim()) {
    throw new Error('Invalid support ticket');
  }
  return { subject: job.subject, body: job.body };
}

function classifyTicket({ subject, body }: Ticket) {
  const text = `${subject}\n${body}`;
  if (/\b(?:fraud|phishing|malware|data breach|account takeover|stolen credentials|unauthori[sz]ed access)\b/i.test(text)) {
    return 'security';
  }
  if (/\b(?:outage|unavailable|service down|system down|work stoppage|cannot log in|can't log in)\b/i.test(text)) {
    return 'service-disruption';
  }
  if (/\b(?:billing|invoice|refund|payment|duplicate charge|overcharged)\b/i.test(text)) return 'billing';
  return 'general';
}

export const proof = internalAction({
  args: { body: v.string() },
  handler: async (ctx, { body }): Promise<SupplierResponse> => {
    let challenge: ProofChallenge;
    try {
      challenge = parseChallenge(JSON.parse(body));
      assertRoute(challenge);
    } catch {
      return rejected(400, 'INVALID_CHALLENGE');
    }

    try {
      const authority = await liveAuthority(challenge.tokenId);
      const { keyHex } = authority;
      if (!keyHex) return rejected(409, 'AUTHORITY_CHANGED');
      if (!isAuthorized(challenge, authority, keyHex)) return rejected(409, 'AUTHORITY_CHANGED');
      const wrapKey = supplierWrapKey();
      const privateKey = await signingKeyFor(ctx, challenge.tokenId, authority.owner, keyHex, wrapKey);
      if (!privateKey) return rejected(409, 'RUNTIME_KEY_UNAVAILABLE');

      const result = await issueSupplierProof(challenge, privateKey);
      const recipient = KeyObject.from(result.recipientKey).export({ format: 'jwk' });
      const wrappedKey = encryptRecord(wrapKey, `recipient:${challenge.challengeId}`, { challenge, authority, recipient });
      const registered = await ctx.runMutation(internal.supplierState.registerChallenge, {
        challengeId: challenge.challengeId, expiresAt: challenge.expiresAt, wrappedKey,
      });
      return registered ? { status: 200, body: { proof: result.proof } } : rejected(409, 'CHALLENGE_UNAVAILABLE');
    } catch {
      return rejected(503, 'SUPPLIER_UNAVAILABLE');
    }
  },
});

export const jobs = internalAction({
  args: { body: v.string(), includeReceipt: v.boolean() },
  handler: async (ctx, { body, includeReceipt }): Promise<SupplierResponse> => {
    let challenge: ProofChallenge;
    let envelope: string;
    try {
      const input: unknown = JSON.parse(body);
      if (!isRecord(input) || !hasExactKeys(input, ['challenge', 'envelope']) ||
          typeof input.envelope !== 'string' || input.envelope.length > MAX_ENVELOPE_BYTES) {
        return rejected(400, 'INVALID_ENVELOPE');
      }
      challenge = parseChallenge(input.challenge);
      assertRoute(challenge);
      envelope = input.envelope;
    } catch {
      return rejected(400, 'INVALID_CHALLENGE');
    }

    try {
      const wrapKey = supplierWrapKey();
      const pending = await ctx.runQuery(internal.supplierState.pendingChallenge, { challengeId: challenge.challengeId });
      if (!pending) return rejected(409, 'CHALLENGE_UNAVAILABLE');
      // The authenticated ciphertext was created by this supplier to carry the short-lived private key across invocations.
      const wrapped = decryptRecord(wrapKey, `recipient:${challenge.challengeId}`, pending.wrappedKey) as {
        challenge: ProofChallenge; authority: LiveAuthority; recipient: JWK;
      };
      const { keyHex } = wrapped.authority;
      if (!keyHex || !identicalChallenge(wrapped.challenge, challenge)) {
        return rejected(409, 'CHALLENGE_UNAVAILABLE');
      }

      let job: Ticket;
      try {
        const recipient = await importJWK(wrapped.recipient, 'ECDH-ES');
        if (!(recipient instanceof CryptoKey)) throw new Error('Invalid recipient key');
        job = parseTicket(await openJob(envelope, challenge, recipient));
      } catch {
        return rejected(400, 'INVALID_ENVELOPE');
      }

      const current = await liveAuthority(challenge.tokenId, wrapped.authority);
      if (!isAuthorized(challenge, current, keyHex) || current.custodyEpoch !== wrapped.authority.custodyEpoch ||
          current.bindingRevision !== wrapped.authority.bindingRevision) return rejected(409, 'AUTHORITY_CHANGED');
      const privateKey = await signingKeyFor(ctx, challenge.tokenId, current.owner, keyHex, wrapKey);
      if (!privateKey) return rejected(409, 'RUNTIME_KEY_UNAVAILABLE');

      const receiptId = randomUUID();
      const envelopeSha256 = deliveryEnvelopeSha256(envelope);
      const signedReceipt = await issueSupplierReceipt(challenge, envelopeSha256, receiptId, privateKey);
      const { tenantId, routeId, requestId, action, challengeId } = challenge;
      const encryptedJob = encryptRecord(wrapKey, `inbox:${receiptId}`, job);
      const accepted = await ctx.runMutation(internal.supplierState.acceptJob, {
        challengeRow: pending._id, tenantId, routeId, requestId, action, challengeId,
        envelopeSha256, receiptId, signedReceipt, encryptedJob, category: classifyTicket(job),
      });
      if (!accepted) return rejected(409, 'REQUEST_ALREADY_CLAIMED');
      return { status: 200, body: includeReceipt ? { receiptId, signedReceipt } : { receiptId } };
    } catch {
      return rejected(503, 'SUPPLIER_UNAVAILABLE');
    }
  },
});
