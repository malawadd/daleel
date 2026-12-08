import { randomUUID } from 'node:crypto';
import type { RequestListener } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { accessTokenFrom, HttpInputError, readJsonRequest, sendHttpError, sendJson, tokensMatch } from './http.js';
import {
  hasExactKeys,
  identicalChallenge,
  isAccessToken,
  isRecord,
  issueSupplierProof,
  JOB_PATH,
  MAX_ENVELOPE_BYTES,
  MAX_WIRE_BYTES,
  normalizeSupplierOrigin,
  openJob,
  parseChallenge,
  PROOF_PATH,
  signingPublicKeyHex,
  type SupplierSigningKey,
} from './protocol.js';
import { deliveryEnvelopeSha256, issueSupplierReceipt, SUPPLIER_RECEIPT_HEADER, SUPPLIER_RECEIPT_VERSION } from './receipts.js';
import type { DispatchContext, ProofChallenge } from './types.js';

export type SupplierRequest = Pick<DispatchContext, 'tenantId' | 'routeId' | 'requestId' | 'action'>;

type ExistingRequest =
  | { status: 'pending' | 'conflict' }
  | { status: 'completed'; receiptId: string };

export type SupplierClaim = ExistingRequest | { status: 'claimed' };
export type SupplierRequestStatus = ExistingRequest | { status: 'missing' };

export interface SupplierStore {
  /** Atomically persist the claim before side effects. An unresolved claim must stay pending. */
  claim(request: SupplierRequest): SupplierClaim;
  complete(request: SupplierRequest, receiptId: string): void;
}

export interface SupplierDeliveryAttempt {
  challengeId: string;
  envelopeSha256: string;
}

export interface SupplierReceiptStore extends SupplierStore {
  claimDelivery(request: SupplierRequest, attempt: SupplierDeliveryAttempt): SupplierClaim;
  /** Atomically finish the original attempt and archive its signed receipt. */
  completeDelivery(request: SupplierRequest, attempt: SupplierDeliveryAttempt, receiptId: string, signedReceipt: string): void;
  /** Read the completed record for local export. */
  exportReceipt(request: SupplierRequest): string | undefined;
}

interface StoredRequest {
  action: string;
  receiptId: string | null;
  attempt?: SupplierDeliveryAttempt;
  signedReceipt?: string;
}

function existingClaim(existing: StoredRequest, action: string): ExistingRequest {
  if (existing.action !== action) return { status: 'conflict' };
  if (existing.receiptId) return { status: 'completed', receiptId: existing.receiptId };
  return { status: 'pending' };
}

function supportsReceipts(store: SupplierStore): store is SupplierReceiptStore {
  return 'claimDelivery' in store && typeof store.claimDelivery === 'function' &&
    'completeDelivery' in store && typeof store.completeDelivery === 'function' &&
    'exportReceipt' in store && typeof store.exportReceipt === 'function';
}

export class MemorySupplierStore implements SupplierReceiptStore {
  readonly #requests = new Map<string, StoredRequest>();

  constructor(private readonly maxRequests = 10_000) {
    if (!Number.isSafeInteger(maxRequests) || maxRequests < 1) throw new Error('Invalid supplier request limit');
  }

  #id({ tenantId, routeId, requestId }: SupplierRequest): string {
    return JSON.stringify([tenantId, routeId, requestId]);
  }

  claim(request: SupplierRequest): SupplierClaim {
    return this.#claim(request);
  }

  claimDelivery(request: SupplierRequest, attempt: SupplierDeliveryAttempt): SupplierClaim {
    return this.#claim(request, attempt);
  }

  #claim(request: SupplierRequest, attempt?: SupplierDeliveryAttempt): SupplierClaim {
    const id = this.#id(request);
    const existing = this.#requests.get(id);
    if (existing) return existingClaim(existing, request.action);
    if (this.#requests.size >= this.maxRequests) throw new Error('Supplier request storage is full');
    this.#requests.set(id, { action: request.action, receiptId: null, ...(attempt && { attempt: { ...attempt } }) });
    return { status: 'claimed' };
  }

  status(request: SupplierRequest): SupplierRequestStatus {
    const existing = this.#requests.get(this.#id(request));
    return existing ? existingClaim(existing, request.action) : { status: 'missing' };
  }

  complete(request: SupplierRequest, receiptId: string): void {
    this.#complete(request, receiptId);
  }

  completeDelivery(request: SupplierRequest, attempt: SupplierDeliveryAttempt, receiptId: string, signedReceipt: string): void {
    this.#complete(request, receiptId, attempt, signedReceipt);
  }

  #complete(request: SupplierRequest, receiptId: string, attempt?: SupplierDeliveryAttempt, signedReceipt?: string): void {
    const existing = this.#requests.get(this.#id(request));
    if (!existing || existing.action !== request.action || existing.receiptId !== null ||
        existing.attempt?.challengeId !== attempt?.challengeId || existing.attempt?.envelopeSha256 !== attempt?.envelopeSha256) {
      throw new Error('Supplier request is not pending');
    }
    existing.receiptId = receiptId;
    if (signedReceipt !== undefined) existing.signedReceipt = signedReceipt;
  }

  exportReceipt(request: SupplierRequest): string | undefined {
    const existing = this.#requests.get(this.#id(request));
    return existing?.action === request.action ? existing.signedReceipt : undefined;
  }
}

export class SqliteSupplierStore implements SupplierReceiptStore {
  readonly #database: DatabaseSync;

  constructor(filename: string) {
    this.#database = new DatabaseSync(filename);
    this.#database.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS supplier_requests (
        tenant_id TEXT NOT NULL,
        route_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        action TEXT NOT NULL,
        receipt_id TEXT,
        challenge_id TEXT, envelope_sha256 TEXT, signed_receipt TEXT,
        PRIMARY KEY (tenant_id, route_id, request_id)
      ) STRICT;
    `);
    this.#database.exec('BEGIN IMMEDIATE');
    try {
      const columns = new Set(this.#database.prepare('PRAGMA table_info(supplier_requests)').all().map((row) => row.name));
      for (const name of ['challenge_id', 'envelope_sha256', 'signed_receipt']) {
        if (!columns.has(name)) this.#database.exec(`ALTER TABLE supplier_requests ADD COLUMN ${name} TEXT`);
      }
      this.#database.exec('COMMIT');
    } catch (error) {
      this.#database.exec('ROLLBACK');
      this.#database.close();
      throw error;
    }
  }

  claim(request: SupplierRequest): SupplierClaim {
    return this.#claim(request);
  }

  claimDelivery(request: SupplierRequest, attempt: SupplierDeliveryAttempt): SupplierClaim {
    return this.#claim(request, attempt);
  }

  #claim({ tenantId, routeId, requestId, action }: SupplierRequest, attempt?: SupplierDeliveryAttempt): SupplierClaim {
    const inserted = this.#database.prepare(`
      INSERT INTO supplier_requests (tenant_id, route_id, request_id, action, challenge_id, envelope_sha256)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (tenant_id, route_id, request_id) DO NOTHING
    `).run(tenantId, routeId, requestId, action, attempt?.challengeId ?? null, attempt?.envelopeSha256 ?? null);
    if (Number(inserted.changes) === 1) return { status: 'claimed' };
    const status = this.status({ tenantId, routeId, requestId, action });
    if (status.status === 'missing') throw new Error('Supplier request disappeared');
    return status;
  }

  status({ tenantId, routeId, requestId, action }: SupplierRequest): SupplierRequestStatus {
    const row = this.#database.prepare(`
      SELECT action, receipt_id AS receiptId FROM supplier_requests
      WHERE tenant_id = ? AND route_id = ? AND request_id = ?
    `).get(tenantId, routeId, requestId);
    if (!row) return { status: 'missing' };
    if (typeof row.action !== 'string' || (row.receiptId !== null && typeof row.receiptId !== 'string')) {
      throw new Error('Invalid stored supplier request');
    }
    return existingClaim({ action: row.action, receiptId: row.receiptId }, action);
  }

  complete(request: SupplierRequest, receiptId: string): void {
    this.#complete(request, receiptId);
  }

  completeDelivery(request: SupplierRequest, attempt: SupplierDeliveryAttempt, receiptId: string, signedReceipt: string): void {
    this.#complete(request, receiptId, attempt, signedReceipt);
  }

  #complete({ tenantId, routeId, requestId, action }: SupplierRequest, receiptId: string, attempt?: SupplierDeliveryAttempt, signedReceipt?: string): void {
    const updated = this.#database.prepare(`
      UPDATE supplier_requests SET receipt_id = ?, signed_receipt = ?
      WHERE tenant_id = ? AND route_id = ? AND request_id = ? AND action = ? AND receipt_id IS NULL
        AND challenge_id IS ? AND envelope_sha256 IS ?
    `).run(receiptId, signedReceipt ?? null, tenantId, routeId, requestId, action, attempt?.challengeId ?? null, attempt?.envelopeSha256 ?? null);
    if (Number(updated.changes) !== 1) throw new Error('Supplier request is not pending');
  }

  exportReceipt({ tenantId, routeId, requestId, action }: SupplierRequest): string | undefined {
    const row = this.#database.prepare(`
      SELECT signed_receipt FROM supplier_requests
      WHERE tenant_id = ? AND route_id = ? AND request_id = ? AND action = ? AND receipt_id IS NOT NULL
    `).get(tenantId, routeId, requestId, action);
    return typeof row?.signed_receipt === 'string' ? row.signed_receipt : undefined;
  }

  close(): void {
    this.#database.close();
  }
}

type PendingChallenge =
  | { status: 'issuing' | 'used'; expiresAt: number }
  | { status: 'ready'; expiresAt: number; challenge: ProofChallenge; keyHex: string; recipient: CryptoKey };

export interface SupplierHandlerOptions {
  origin: string;
  allowLoopbackHttp?: boolean;
  accessToken: string | ((tenantId: string) => string | undefined | Promise<string | undefined>);
  /** Match the tenant and intended action and freshly verify the finalized owner and attached key. */
  authorize(context: Readonly<DispatchContext>, keyHex: string): boolean | Promise<boolean>;
  getSigningKey(context: Readonly<DispatchContext>): SupplierSigningKey | Promise<SupplierSigningKey>;
  executeJob(context: Readonly<DispatchContext>, job: unknown): void | Promise<void>;
  store?: SupplierStore;
  maxPendingChallenges?: number;
  now?: () => number;
}

export function createSupplierHandler(options: SupplierHandlerOptions): RequestListener {
  const { now = Date.now, store = new MemorySupplierStore(), maxPendingChallenges = 2048 } = options;
  const receiptStore = supportsReceipts(store) ? store : undefined;
  const origin = normalizeSupplierOrigin(options.origin, options.allowLoopbackHttp ?? false);
  if (typeof options.accessToken !== 'function' && !isAccessToken(options.accessToken)) {
    throw new Error('Invalid supplier access token');
  }
  if (!Number.isSafeInteger(maxPendingChallenges) || maxPendingChallenges < 1) {
    throw new Error('Invalid pending challenge limit');
  }
  const challenges = new Map<string, PendingChallenge>();

  function cleanup() {
    const currentTime = now();
    for (const [id, pending] of challenges) {
      if (pending.expiresAt <= currentTime) challenges.delete(id);
    }
  }

  async function authorize(challenge: ProofChallenge, keyHex: string) {
    let permitted: boolean;
    try {
      permitted = await options.authorize(challenge, keyHex);
    } catch {
      throw new HttpInputError(503, 'AUTHORITY_UNAVAILABLE');
    }
    if (permitted !== true) throw new HttpInputError(409, 'AUTHORITY_CHANGED');
    if (challenge.expiresAt <= now()) throw new HttpInputError(409, 'CHALLENGE_EXPIRED');
  }

  async function proof(challenge: ProofChallenge): Promise<{ proof: string }> {
    const { challengeId: id, expiresAt } = challenge;
    if (challenges.has(id)) throw new HttpInputError(409, 'CHALLENGE_ALREADY_ISSUED');
    if (challenges.size >= maxPendingChallenges) throw new HttpInputError(503, 'SUPPLIER_BUSY');
    const issuing: PendingChallenge = { status: 'issuing', expiresAt };
    challenges.set(id, issuing);
    try {
      const signingKey = await options.getSigningKey(challenge);
      const keyHex = signingPublicKeyHex(signingKey);
      await authorize(challenge, keyHex);
      const result = await issueSupplierProof(challenge, signingKey);
      if (challenges.get(id) !== issuing || expiresAt <= now()) throw new HttpInputError(409, 'CHALLENGE_EXPIRED');
      challenges.set(id, { status: 'ready', expiresAt, challenge, keyHex, recipient: result.recipientKey });
      return { proof: result.proof };
    } catch (error) {
      if (challenges.get(id) === issuing) challenges.delete(id);
      throw error;
    }
  }

  async function originalSigningKey(challenge: ProofChallenge, expectedKeyHex: string): Promise<SupplierSigningKey> {
    let key: SupplierSigningKey;
    let keyHex: string;
    try {
      key = await options.getSigningKey(challenge);
      if (key.type !== 'private' || ('usages' in key && !key.usages.includes('sign'))) throw new Error('Key cannot sign');
      keyHex = signingPublicKeyHex(key);
    } catch {
      throw new HttpInputError(503, 'SUPPLIER_SIGNING_KEY_UNAVAILABLE');
    }
    if (keyHex !== expectedKeyHex) throw new HttpInputError(409, 'AUTHORITY_CHANGED');
    return key;
  }

  async function deliver(challenge: ProofChallenge, envelope: string, includeReceipt: boolean): Promise<{ receiptId: string; signedReceipt?: string }> {
    const { challengeId: id, expiresAt } = challenge;
    const pending = challenges.get(id);
    if (pending?.status !== 'ready' || !identicalChallenge(pending.challenge, challenge)) {
      throw new HttpInputError(409, 'CHALLENGE_UNKNOWN');
    }
    let job: unknown;
    try {
      job = await openJob(envelope, challenge, pending.recipient, now());
    } catch {
      throw new HttpInputError(400, 'INVALID_ENVELOPE');
    }
    if (challenges.get(id) !== pending) throw new HttpInputError(409, 'CHALLENGE_ALREADY_USED');
    challenges.set(id, { status: 'used', expiresAt });

    const signingKey = receiptStore ? await originalSigningKey(challenge, pending.keyHex) : undefined;
    await authorize(challenge, pending.keyHex);
    const attempt = receiptStore && { challengeId: id, envelopeSha256: deliveryEnvelopeSha256(envelope) };
    const claim = receiptStore && attempt ? receiptStore.claimDelivery(challenge, attempt) : store.claim(challenge);
    if (claim.status === 'completed') return { receiptId: claim.receiptId };
    if (claim.status !== 'claimed') throw new HttpInputError(409, 'REQUEST_ALREADY_CLAIMED');
    await options.executeJob(challenge, job);
    const receiptId = randomUUID();
    if (receiptStore && attempt && signingKey) {
      const signedReceipt = await issueSupplierReceipt(challenge, attempt.envelopeSha256, receiptId, signingKey);
      receiptStore.completeDelivery(challenge, attempt, receiptId, signedReceipt);
      return includeReceipt ? { receiptId, signedReceipt } : { receiptId };
    }
    store.complete(challenge, receiptId);
    return { receiptId };
  }

  return async (request, response) => {
    try {
      const path = request.url;
      if (path !== PROOF_PATH && path !== JOB_PATH) throw new HttpInputError(404, 'NOT_FOUND');
      if (request.method !== 'POST') throw new HttpInputError(405, 'METHOD_NOT_ALLOWED');
      const suppliedToken = accessTokenFrom(request);
      if (!suppliedToken || (typeof options.accessToken === 'string' && !tokensMatch(suppliedToken, options.accessToken))) {
        throw new HttpInputError(401, 'UNAUTHORIZED');
      }
      const body = await readJsonRequest(request, path === PROOF_PATH ? 8192 : MAX_WIRE_BYTES);
      let challengeInput: unknown = body;
      let envelope: string | undefined;
      if (path === JOB_PATH) {
        if (!isRecord(body) || !hasExactKeys(body, ['challenge', 'envelope']) ||
            typeof body.envelope !== 'string' || body.envelope.length > MAX_ENVELOPE_BYTES) {
          throw new HttpInputError(400, 'INVALID_ENVELOPE');
        }
        challengeInput = body.challenge;
        envelope = body.envelope;
      }
      let challenge: ProofChallenge;
      try {
        challenge = Object.freeze(parseChallenge(challengeInput, now()));
        if (challenge.origin !== origin) throw new Error('Supplier origin mismatch');
      } catch {
        throw new HttpInputError(400, 'INVALID_CHALLENGE');
      }
      if (typeof options.accessToken === 'function' && !tokensMatch(suppliedToken, await options.accessToken(challenge.tenantId))) {
        throw new HttpInputError(401, 'UNAUTHORIZED');
      }
      cleanup();
      const includeReceipt = request.headers[SUPPLIER_RECEIPT_HEADER] === SUPPLIER_RECEIPT_VERSION;
      const result = envelope === undefined ? await proof(challenge) : await deliver(challenge, envelope, includeReceipt);
      sendJson(response, 200, result);
    } catch (error) {
      sendHttpError(response, error);
    }
  };
}
