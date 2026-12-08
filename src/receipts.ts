import { createHash } from 'node:crypto';
import { CompactSign, compactVerify, importJWK } from 'jose';
import { hasExactKeys, identicalChallenge, isContextValue, isRecord, parseChallenge } from './protocol.js';
import type { SupplierSigningKey } from './protocol.js';
import { MAX_SIGNED_SUPPLIER_RECEIPT_BYTES } from './types.js';
import type { ProofChallenge } from './types.js';

export { MAX_SIGNED_SUPPLIER_RECEIPT_BYTES, SUPPLIER_RECEIPT_HEADER, SUPPLIER_RECEIPT_VERSION } from './types.js';
const receiptType = 'daleel-supplier-receipt+jws';
const algorithm = 'Ed25519';
const hex32 = /^[a-f0-9]{64}$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export interface SupplierReceipt {
  version: 1;
  challenge: ProofChallenge;
  envelopeSha256: string;
  receiptId: string;
}

export function deliveryEnvelopeSha256(envelope: string): string {
  return createHash('sha256').update(envelope, 'utf8').digest('hex');
}

function historicalChallenge(input: unknown): ProofChallenge {
  if (!isRecord(input) || typeof input.expiresAt !== 'number' || !Number.isSafeInteger(input.expiresAt) || input.expiresAt <= 0) {
    throw new Error('Invalid historical delivery challenge');
  }
  // Reuse the challenge shape checks against its original expiry rather than the verifier's wall clock.
  return parseChallenge(input, input.expiresAt - 1);
}

function receiptPayload(challenge: unknown, envelopeSha256: unknown, receiptId: unknown): SupplierReceipt {
  if (typeof envelopeSha256 !== 'string' || !hex32.test(envelopeSha256) || !isContextValue(receiptId)) {
    throw new Error('Invalid supplier receipt fields');
  }
  return { version: 1, challenge: historicalChallenge(challenge), envelopeSha256, receiptId };
}

export async function issueSupplierReceipt(challenge: ProofChallenge, envelopeSha256: string, receiptId: string, key: SupplierSigningKey): Promise<string> {
  const payload = receiptPayload(challenge, envelopeSha256, receiptId);
  const signedReceipt = await new CompactSign(encoder.encode(JSON.stringify(payload)))
    .setProtectedHeader({ alg: algorithm, typ: receiptType })
    .sign(key);
  if (signedReceipt.length > MAX_SIGNED_SUPPLIER_RECEIPT_BYTES) throw new Error('Supplier receipt exceeds the size limit');
  return signedReceipt;
}

export async function verifySupplierReceipt(signedReceipt: string, challenge: ProofChallenge, envelopeSha256: string, expectedKeyHex: string): Promise<SupplierReceipt> {
  if (typeof signedReceipt !== 'string' || Buffer.byteLength(signedReceipt, 'utf8') > MAX_SIGNED_SUPPLIER_RECEIPT_BYTES ||
      typeof expectedKeyHex !== 'string' || !hex32.test(expectedKeyHex) ||
      typeof envelopeSha256 !== 'string' || !hex32.test(envelopeSha256)) {
    throw new Error('Invalid supplier receipt or historical binding');
  }
  const expected = historicalChallenge(challenge);
  let verified;
  try {
    const key = await importJWK({ kty: 'OKP', crv: 'Ed25519', x: Buffer.from(expectedKeyHex, 'hex').toString('base64url') }, algorithm);
    verified = await compactVerify(signedReceipt, key, { algorithms: [algorithm] });
  } catch {
    throw new Error('Invalid supplier receipt signature');
  }
  const { payload, protectedHeader } = verified;
  if (!hasExactKeys(protectedHeader, ['alg', 'typ']) || protectedHeader.typ !== receiptType) {
    throw new Error('Unexpected supplier receipt purpose');
  }
  let value: unknown;
  try {
    value = JSON.parse(decoder.decode(payload));
  } catch {
    throw new Error('Unexpected supplier receipt format');
  }
  if (!isRecord(value) || !hasExactKeys(value, ['version', 'challenge', 'envelopeSha256', 'receiptId']) || value.version !== 1) {
    throw new Error('Unexpected supplier receipt format');
  }
  const receipt = receiptPayload(value.challenge, value.envelopeSha256, value.receiptId);
  if (receipt.envelopeSha256 !== envelopeSha256 || !identicalChallenge(receipt.challenge, expected)) {
    throw new Error('Supplier receipt does not match the original delivery');
  }
  return receipt;
}
