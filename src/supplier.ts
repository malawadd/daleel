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

interface StoredRequest {
  action: string;
  receiptId: string | null;
}

function existingClaim(existing: StoredRequest, action: string): ExistingRequest {
  if (existing.action !== action) return { status: 'conflict' };
  if (existing.receiptId) return { status: 'completed', receiptId: existing.receiptId };
  return { status: 'pending' };
}

export class MemorySupplierStore implements SupplierStore {
  readonly #requests = new Map<string, StoredRequest>();

  constructor(private readonly maxRequests = 10_000) {
    if (!Number.isSafeInteger(maxRequests) || maxRequests < 1) throw new Error('Invalid supplier request limit');
  }

  #id({ tenantId, routeId, requestId }: SupplierRequest): string {
    return JSON.stringify([tenantId, routeId, requestId]);
  }

  claim(request: SupplierRequest): SupplierClaim {
    const id = this.#id(request);
    const existing = this.#requests.get(id);
    if (existing) return existingClaim(existing, request.action);
    if (this.#requests.size >= this.maxRequests) throw new Error('Supplier request storage is full');
    this.#requests.set(id, { action: request.action, receiptId: null });
    return { status: 'claimed' };
  }

  status(request: SupplierRequest): SupplierRequestStatus {
    const existing = this.#requests.get(this.#id(request));
    return existing ? existingClaim(existing, request.action) : { status: 'missing' };
  }

  complete(request: SupplierRequest, receiptId: string): void {
    const existing = this.#requests.get(this.#id(request));
    if (!existing || existing.action !== request.action || existing.receiptId !== null) {
      throw new Error('Supplier request is not pending');
    }
    existing.receiptId = receiptId;
  }
}

export class SqliteSupplierStore implements SupplierStore {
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
        PRIMARY KEY (tenant_id, route_id, request_id)
      ) STRICT;
    `);
  }

  claim({ tenantId, routeId, requestId, action }: SupplierRequest): SupplierClaim {
    const inserted = this.#database.prepare(`
      INSERT INTO supplier_requests (tenant_id, route_id, request_id, action)
      VALUES (?, ?, ?, ?) ON CONFLICT (tenant_id, route_id, request_id) DO NOTHING
    `).run(tenantId, routeId, requestId, action);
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

  complete({ tenantId, routeId, requestId, action }: SupplierRequest, receiptId: string): void {
    const updated = this.#database.prepare(`
      UPDATE supplier_requests SET receipt_id = ?
      WHERE tenant_id = ? AND route_id = ? AND request_id = ? AND action = ? AND receipt_id IS NULL
    `).run(receiptId, tenantId, routeId, requestId, action);
    if (Number(updated.changes) !== 1) throw new Error('Supplier request is not pending');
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

  async function deliver(challenge: ProofChallenge, envelope: string): Promise<{ receiptId: string }> {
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
    await authorize(challenge, pending.keyHex);
    const claim = store.claim(challenge);
    if (claim.status === 'completed') return { receiptId: claim.receiptId };
    if (claim.status !== 'claimed') throw new HttpInputError(409, 'REQUEST_ALREADY_CLAIMED');
    await options.executeJob(challenge, job);
    const receiptId = randomUUID();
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
      const result = envelope === undefined ? await proof(challenge) : await deliver(challenge, envelope);
      sendJson(response, 200, result);
    } catch (error) {
      sendHttpError(response, error);
    }
  };
}
