import { createPublicKey, KeyObject } from 'node:crypto';
import {
  CompactEncrypt,
  CompactSign,
  compactDecrypt,
  compactVerify,
  exportJWK,
  generateKeyPair,
  importJWK,
  type JWK,
} from 'jose';
import type { ProofChallenge, SupplierTransport } from './types.js';
import { MAX_SIGNED_SUPPLIER_RECEIPT_BYTES, SUPPLIER_RECEIPT_HEADER, SUPPLIER_RECEIPT_VERSION } from './types.js';

export const PROOF_PATH = '/daleel/v1/proof';
export const JOB_PATH = '/daleel/v1/jobs';
export const MAX_JOB_BYTES = 64 * 1024;
export const MAX_CHALLENGE_LIFETIME_MS = 60_000;
export const MAX_PROOF_BYTES = 16 * 1024;
export const MAX_ENVELOPE_BYTES = 104 * 1024;
export const MAX_WIRE_BYTES = MAX_ENVELOPE_BYTES + 8192;

const SIGNING_ALGORITHM = 'Ed25519';
const ENCRYPTION_ALGORITHM = 'ECDH-ES';
const CONTENT_ENCRYPTION = 'A256GCM';
const PROOF_TYPE = 'daleel-proof+jws';
const JOB_TYPE = 'daleel-job+jwe';
const ENCODER = new TextEncoder();
const DECODER = new TextDecoder('utf-8', { fatal: true });
const ED25519_SPKI_PREFIX = '302a300506032b6570032100';
const UINT64_MAX = 18_446_744_073_709_551_615n;

export type SupplierSigningKey = KeyObject | CryptoKey;

export interface VerifiedSupplierProof {
  readonly challenge: Readonly<ProofChallenge>;
  readonly recipient: CryptoKey;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(record).length === keys.length && keys.every((key) => Object.hasOwn(record, key));
}

export function isContextValue(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256 && /^[\x21-\x7e]+$/.test(value);
}

export function normalizeSupplierOrigin(value: string, allowLoopbackHttp = false): string {
  const parsed = new URL(value);
  const isLoopback = ['127.0.0.1', '[::1]', 'localhost'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(allowLoopbackHttp && parsed.protocol === 'http:' && isLoopback)) {
    throw new Error('Supplier origin must use HTTPS');
  }
  if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('Supplier origin must not contain credentials, a path, query, or fragment');
  }
  return parsed.origin;
}

export function isAccessToken(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._~-]{16,256}$/.test(value);
}

const CHALLENGE_STRING_KEYS = [
  'tenantId', 'routeId', 'action', 'requestId', 'origin', 'chainId', 'tokenId',
  'owner', 'custodyEpoch', 'bindingRevision', 'challengeId',
] as const;

/** The fixed field order also makes independent exact comparison straightforward. */
export function parseChallenge(input: unknown, now = Date.now()): ProofChallenge {
  if (!isRecord(input) || !hasExactKeys(input, [...CHALLENGE_STRING_KEYS, 'expiresAt'])) {
    throw new Error('Invalid proof challenge fields');
  }
  const strings = {} as Pick<ProofChallenge, typeof CHALLENGE_STRING_KEYS[number]>;
  for (const key of CHALLENGE_STRING_KEYS) {
    const value = input[key];
    if (!isContextValue(value)) throw new Error('Invalid proof challenge value');
    strings[key] = value;
  }
  if (!/^(0|[1-9]\d{0,19})$/.test(strings.tokenId) || BigInt(strings.tokenId) > UINT64_MAX) {
    throw new Error('Invalid agent token ID');
  }
  const { expiresAt } = input;
  if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) ||
      expiresAt <= now || expiresAt > now + MAX_CHALLENGE_LIFETIME_MS) {
    throw new Error('Expired or invalid proof challenge');
  }
  return { ...strings, expiresAt };
}

export function identicalChallenge(a: ProofChallenge, b: ProofChallenge): boolean {
  return a.expiresAt === b.expiresAt && CHALLENGE_STRING_KEYS.every((key) => a[key] === b[key]);
}

export function signingPublicKeyHex(key: SupplierSigningKey): string {
  const keyObject = key instanceof KeyObject ? key : KeyObject.from(key);
  const jwk = createPublicKey(keyObject).export({ format: 'jwk' });
  if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || !jwk.x) {
    throw new Error('Supplier signing key must use Ed25519');
  }
  return Buffer.from(jwk.x, 'base64url').toString('hex');
}

class ProtocolError extends Error {}

function parseJson(data: Uint8Array, maxBytes: number): unknown {
  if (data.byteLength > maxBytes) throw new ProtocolError('Daleel message exceeds size limit');
  return JSON.parse(DECODER.decode(data));
}

function parseRecipient(input: unknown): JWK {
  if (!isRecord(input) || !hasExactKeys(input, ['kty', 'crv', 'x']) || input.kty !== 'OKP' ||
      input.crv !== 'X25519' || typeof input.x !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(input.x)) {
    throw new ProtocolError('Invalid X25519 recipient');
  }
  const bytes = Buffer.from(input.x, 'base64url');
  if (bytes.length !== 32 || bytes.toString('base64url') !== input.x) {
    throw new ProtocolError('Invalid X25519 encoding');
  }
  return { kty: 'OKP', crv: 'X25519', x: input.x };
}

export async function issueSupplierProof(challenge: ProofChallenge, key: SupplierSigningKey): Promise<{
  proof: string;
  recipientKey: CryptoKey;
}> {
  const { publicKey, privateKey } = await generateKeyPair(ENCRYPTION_ALGORITHM, { crv: 'X25519' });
  const { x } = await exportJWK(publicKey);
  const recipient = parseRecipient({ kty: 'OKP', crv: 'X25519', x });
  const payload = ENCODER.encode(JSON.stringify({ version: 1, challenge, recipient }));
  const proof = await new CompactSign(payload)
    .setProtectedHeader({ alg: SIGNING_ALGORITHM, typ: PROOF_TYPE })
    .sign(key);
  return { proof, recipientKey: privateKey };
}

export async function verifySupplierProof(
  proof: string, challenge: ProofChallenge, expectedKeyHex: string, now = Date.now(),
): Promise<VerifiedSupplierProof> {
  if (typeof proof !== 'string' || proof.length > MAX_PROOF_BYTES || !/^(?:[0-9a-f]{2}){32}$/.test(expectedKeyHex)) {
    throw new ProtocolError('Invalid proof or pinned Ed25519 key');
  }
  const expected = parseChallenge(challenge, now);
  const key = createPublicKey({ key: Buffer.from(ED25519_SPKI_PREFIX + expectedKeyHex, 'hex'), format: 'der', type: 'spki' });
  const { payload, protectedHeader } = await compactVerify(proof, key, { algorithms: [SIGNING_ALGORITHM] });
  if (protectedHeader.typ !== PROOF_TYPE || !hasExactKeys(protectedHeader, ['alg', 'typ'])) {
    throw new ProtocolError('Unexpected Daleel proof header');
  }
  const value = parseJson(payload, MAX_PROOF_BYTES);
  if (!isRecord(value) || !hasExactKeys(value, ['version', 'challenge', 'recipient']) || value.version !== 1) {
    throw new ProtocolError('Unexpected Daleel proof message');
  }
  const received = parseChallenge(value.challenge, now);
  if (!identicalChallenge(received, expected)) throw new ProtocolError('Proof does not match the challenge');
  const recipient = await importJWK(parseRecipient(value.recipient), ENCRYPTION_ALGORITHM);
  if (!(recipient instanceof CryptoKey)) throw new ProtocolError('Invalid recipient key');
  return { challenge: Object.freeze(expected), recipient };
}

export async function sealJob(verified: VerifiedSupplierProof, job: unknown): Promise<string> {
  const serialized = JSON.stringify(job);
  if (serialized === undefined || Buffer.byteLength(serialized) > MAX_JOB_BYTES) {
    throw new ProtocolError('Job must be JSON and fit within the size limit');
  }
  const payload = ENCODER.encode(JSON.stringify({ version: 1, challenge: verified.challenge, job: JSON.parse(serialized) }));
  return new CompactEncrypt(payload).setProtectedHeader({
    alg: ENCRYPTION_ALGORITHM, enc: CONTENT_ENCRYPTION, typ: JOB_TYPE, kid: verified.challenge.challengeId,
  }).encrypt(verified.recipient);
}

export async function openJob(envelope: string, challenge: ProofChallenge, recipientKey: CryptoKey, now = Date.now()): Promise<unknown> {
  if (typeof envelope !== 'string' || envelope.length > MAX_ENVELOPE_BYTES) throw new ProtocolError('Invalid envelope');
  const { protectedHeader, plaintext } = await compactDecrypt(envelope, recipientKey, {
    keyManagementAlgorithms: [ENCRYPTION_ALGORITHM], contentEncryptionAlgorithms: [CONTENT_ENCRYPTION],
  });
  if (protectedHeader.typ !== JOB_TYPE || protectedHeader.kid !== challenge.challengeId ||
      !hasExactKeys(protectedHeader, ['alg', 'enc', 'typ', 'kid', 'epk'])) {
    throw new ProtocolError('Unexpected Daleel job header');
  }
  parseRecipient(protectedHeader.epk);
  const body = parseJson(plaintext, MAX_JOB_BYTES + 8192);
  if (!isRecord(body) || !hasExactKeys(body, ['version', 'challenge', 'job']) || body.version !== 1 ||
      !identicalChallenge(parseChallenge(body.challenge, now), challenge) || Buffer.byteLength(JSON.stringify(body.job)) > MAX_JOB_BYTES) {
    throw new ProtocolError('Envelope does not match the signed challenge');
  }
  return body.job;
}

export interface SupplierTransportOptions {
  origin: string;
  accessToken: string;
  allowLoopbackHttp?: boolean;
  timeoutMs?: number;
}

async function readResponse(response: Response): Promise<unknown> {
  if (!response.body) throw new ProtocolError('Empty supplier response');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_PROOF_BYTES + 1024) {
        await reader.cancel();
        throw new ProtocolError('Supplier response exceeds size limit');
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  return parseJson(Buffer.concat(chunks, size), MAX_PROOF_BYTES + 1024);
}

export function createSupplierTransport(options: SupplierTransportOptions): SupplierTransport {
  const { accessToken, timeoutMs = 5000 } = options;
  const origin = normalizeSupplierOrigin(options.origin, options.allowLoopbackHttp ?? false);
  if (!isAccessToken(accessToken)) throw new Error('Invalid supplier access token');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) throw new Error('Invalid supplier timeout');

  async function post(path: string, challenge: ProofChallenge, body: unknown, signedReceipt = false): Promise<Record<string, unknown>> {
    if (challenge.origin !== origin) throw new ProtocolError('Supplier origin does not match the configured route');
    const response = await fetch(new URL(path, origin), {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        authorization: `Bearer ${accessToken}`, 'content-type': 'application/json', accept: 'application/json',
        ...(signedReceipt && { [SUPPLIER_RECEIPT_HEADER]: SUPPLIER_RECEIPT_VERSION }),
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new ProtocolError(`Supplier request failed (${response.status})`);
    }
    const result = await readResponse(response);
    if (!isRecord(result)) throw new ProtocolError('Unexpected supplier response');
    return result;
  }

  return {
    async requestProof(challenge) {
      const result = await post(PROOF_PATH, challenge, challenge);
      if (!hasExactKeys(result, ['proof']) || typeof result.proof !== 'string' || result.proof.length > MAX_PROOF_BYTES) {
        throw new ProtocolError('Missing supplier proof');
      }
      return result.proof;
    },
    async deliver(challenge, envelope, { signedReceipt = false } = {}) {
      if (envelope.length > MAX_ENVELOPE_BYTES) throw new ProtocolError('Envelope exceeds size limit');
      const result = await post(JOB_PATH, challenge, { challenge, envelope }, signedReceipt);
      if (!isContextValue(result.receiptId)) throw new ProtocolError('Missing supplier receipt');
      if (hasExactKeys(result, ['receiptId'])) return { receiptId: result.receiptId };
      if (signedReceipt && hasExactKeys(result, ['receiptId', 'signedReceipt']) &&
          typeof result.signedReceipt === 'string' && Buffer.byteLength(result.signedReceipt, 'utf8') <= MAX_SIGNED_SUPPLIER_RECEIPT_BYTES) {
        return { receiptId: result.receiptId, signedReceipt: result.signedReceipt };
      }
      throw new ProtocolError('Invalid supplier receipt response');
    },
  };
}
