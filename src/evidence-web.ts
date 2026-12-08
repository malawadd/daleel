import {
  assertHandoverEvidenceFingerprint, decodeHandoverEvidenceEnvelope, handoverEvidenceSigningBytes, parseHandoverEvidenceDocument,
} from './operations/evidence-format.js';
import type { HandoverEvidenceDocument } from './operations/evidence-format.js';

export type { HandoverEvidenceDocument, PreviousHandoverBinding, SignedHandoverEvidence } from './operations/evidence-format.js';

// RFC 8410 SubjectPublicKeyInfo for an Ed25519 key, followed by its 32-byte public key.
const ed25519SpkiPrefix = Uint8Array.of(0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00);

/** Verify evidence entirely within the browser. Pin a fingerprint established separately to authenticate its issuer. */
export async function verifyHandoverEvidenceWeb(input: unknown, expectedFingerprint?: string): Promise<HandoverEvidenceDocument> {
  const { publicDer, signature, body, fingerprint } = decodeHandoverEvidenceEnvelope(input);
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('Offline handover evidence verification requires Web Crypto in a secure context');
  const digest = new Uint8Array(await subtle.digest('SHA-256', publicDer));
  const computed = `sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
  assertHandoverEvidenceFingerprint(computed, fingerprint, expectedFingerprint);

  if (publicDer.length !== ed25519SpkiPrefix.length + 32 || signature.length !== 64 ||
      !ed25519SpkiPrefix.every((byte, index) => publicDer[index] === byte)) throw new Error('Invalid handover evidence signature');
  let valid: boolean;
  try {
    const key = await subtle.importKey('spki', publicDer, 'Ed25519', false, ['verify']);
    valid = await subtle.verify('Ed25519', key, signature, handoverEvidenceSigningBytes(body));
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotSupportedError') throw new Error('Offline Ed25519 verification is unavailable in this browser');
    throw new Error('Invalid handover evidence signature');
  }
  if (!valid) throw new Error('Invalid handover evidence signature');
  return parseHandoverEvidenceDocument(body);
}
