"use node";

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

function storageKey() {
  const key = Buffer.from(process.env.DALEEL_QUEUE_KEY ?? '', 'base64url');
  if (key.length !== 32) throw new Error('The staging queue key is unavailable.');
  return key;
}

export function encryptBody(body: string, sessionId: string) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', storageKey(), nonce);
  cipher.setAAD(Buffer.from(sessionId));
  return Buffer.concat([nonce, cipher.update(body, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64url');
}

export function decryptBody(sealed: string, sessionId: string) {
  const raw = Buffer.from(sealed, 'base64url');
  if (raw.length <= 28) throw new Error('The encrypted ticket is malformed.');
  const decipher = createDecipheriv('aes-256-gcm', storageKey(), raw.subarray(0, 12));
  decipher.setAAD(Buffer.from(sessionId));
  decipher.setAuthTag(raw.subarray(-16));
  return Buffer.concat([decipher.update(raw.subarray(12, -16)), decipher.final()]).toString('utf8');
}
