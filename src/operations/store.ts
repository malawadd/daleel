import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { DatabaseSync, type SQLOutputValue, type StatementSync } from 'node:sqlite';
import { supplierOrigin } from '../policy.js';
import type { ReviewedApproval, RoutePolicy } from '../policy.js';
import { MAX_JOB_BYTES } from '../protocol.js';
import { prepareSqliteGeneration } from '../sqlite-generation.js';
import type { DispatchResult } from '../types.js';
import { createHandoverEvidenceSigner } from './evidence.js';
import type { HandoverEvidenceJob, HandoverEvidenceSigner, SignedHandoverEvidence } from './evidence.js';
import { describeIntakeContract, matchesIntakeContract } from './intake-contract.js';
import { allJobCountsSql, fleetJobCountsSql, initializeJobCounts, routeJobCountsSql } from './job-counts.js';
import { queueHoldReason, queueHoldResult, sameQueueHoldGuard, type QueueHoldGuard, type QueueHoldResult } from './queue-hold.js';
import { jobStatuses } from './types.js';
import type { ConnectRoute, EnqueueJob, JobResolution, JobStatus, OpsAuditEvent, OpsAuditPage, OpsAuditQuery, OpsFleetRoute, OpsFleetSummary, OpsIntakeJobStatus, OpsIntakeRequestStatus, OpsJob, OpsMode, OpsQueuePage, OpsQueueQuery, OpsReview, OpsRoute, OpsRouteLifecycle, OpsSuccessorEndpoint } from './types.js';

const CLAIM_LIFETIME_MS = 180_000;
const MAX_SUBJECT_BYTES = 512;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const ENVELOPE_VERSION = 1;
const SUMMARY_LIMIT = 200;
const EVIDENCE_TIMELINE_LIMIT = 500;

export class OperationsStoreError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'OperationsStoreError';
  }
}

export interface EnqueueResult { job: OpsJob; duplicate: boolean }
const enqueueRejections = new Set([
  'INVALID_PAYLOAD', 'INVALID_SUBJECT', 'REQUEST_CONFLICT', 'ROUTE_NOT_FOUND', 'ROUTE_DRAINING',
  'ROUTE_RETIRED', 'INTAKE_CONTRACT_MISMATCH',
]);

function canonicalJson(raw: string): string {
  return JSON.stringify(JSON.parse(raw), (_key, value: unknown) => {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
    }
    return value;
  });
}

function aad(...parts: string[]): Buffer {
  return Buffer.from(JSON.stringify(['daleel-operations-v1', ...parts]), 'utf8');
}

function pendingEndpointScope(routeId: string, endpoint: OpsSuccessorEndpoint): Buffer {
  return aad('pending-supplier-token', routeId, endpoint.id, endpoint.origin, endpoint.owner,
    endpoint.keyHex, endpoint.custodyEpoch, endpoint.bindingRevision, String(endpoint.expiresAt));
}

function boundedLimit(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new OperationsStoreError('INVALID_LIMIT');
  return limit;
}

function queuePosition(cursor: string, routeId?: string, status?: JobStatus): [number, string] {
  try {
    if (!/^[A-Za-z0-9_-]{1,512}$/.test(cursor)) throw new Error();
    const decoded: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Array.isArray(decoded) && decoded.length === 4 && decoded[0] === (routeId ?? null) &&
        decoded[1] === (status ?? null) && Number.isSafeInteger(decoded[2]) && decoded[2] >= 0 &&
        typeof decoded[3] === 'string' && /^[a-f0-9-]{36}$/.test(decoded[3])) {
      return [decoded[2], decoded[3]];
    }
  } catch { /* Invalid cursors use the same public error. */ }
  throw new OperationsStoreError('INVALID_CURSOR');
}

function auditPosition(cursor: string, routeId?: string, jobId?: string): number {
  if (/^[A-Za-z0-9_-]{1,512}$/.test(cursor)) {
    try {
      const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
      if (Array.isArray(value) && value.length === 3 && value[0] === (routeId ?? null) &&
          value[1] === (jobId ?? null) && Number.isSafeInteger(value[2]) && value[2] > 0) return value[2];
    } catch { /* Reject the cursor below. */ }
  }
  throw new OperationsStoreError('INVALID_CURSOR');
}

class StoreCrypto {
  private readonly encryptionKey: Buffer;
  private readonly identityKey: Buffer;

  constructor(key: Uint8Array, salt: Uint8Array) {
    this.encryptionKey = Buffer.from(hkdfSync('sha256', key, salt, 'daleel operations encryption v1', 32));
    this.identityKey = Buffer.from(hkdfSync('sha256', key, salt, 'daleel operations index v1', 32));
  }

  keyCheck(): Buffer {
    return createHmac('sha256', this.identityKey).update('daleel operations key verification v1').digest();
  }

  fingerprint(routeId: string, requestId: string, subject: string, raw: string): Buffer {
    return createHmac('sha256', this.identityKey)
      .update(aad('intake', routeId, requestId, subject))
      .update(canonicalJson(raw), 'utf8')
      .digest();
  }

  seal(raw: string, scope: Buffer): Buffer {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey, nonce);
    cipher.setAAD(scope);
    const body = Buffer.concat([cipher.update(raw, 'utf8'), cipher.final()]);
    return Buffer.concat([Buffer.from([ENVELOPE_VERSION]), nonce, cipher.getAuthTag(), body]);
  }

  open(blob: Uint8Array, scope: Buffer): string {
    if (blob[0] !== ENVELOPE_VERSION || blob.length < 1 + NONCE_BYTES + TAG_BYTES) {
      throw new OperationsStoreError('STORE_RECORD_UNREADABLE');
    }
    const tagStart = 1 + NONCE_BYTES;
    const bodyStart = tagStart + TAG_BYTES;
    const decipher = createDecipheriv('aes-256-gcm', this.encryptionKey, blob.subarray(1, tagStart), { authTagLength: TAG_BYTES });
    decipher.setAAD(scope);
    decipher.setAuthTag(blob.subarray(tagStart, bodyStart));
    try {
      return Buffer.concat([decipher.update(blob.subarray(bodyStart)), decipher.final()]).toString('utf8');
    } catch {
      throw new OperationsStoreError('STORE_RECORD_UNREADABLE');
    }
  }

  close(): void {
    this.encryptionKey.fill(0);
    this.identityKey.fill(0);
  }
}

const lifecycleColumn = "lifecycle TEXT NOT NULL DEFAULT 'active' CHECK (lifecycle IN ('active', 'draining', 'retired'))";
const schema = `
  PRAGMA busy_timeout = 5000;
  PRAGMA foreign_keys = ON;
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = FULL;
  CREATE TABLE IF NOT EXISTS ops_meta (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), salt BLOB NOT NULL, key_check BLOB NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS ops_routes (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, policy TEXT NOT NULL, supplier_token BLOB NOT NULL,
    review TEXT, paused INTEGER NOT NULL CHECK (paused IN (0, 1)), version INTEGER NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, ${lifecycleColumn}, intake_contract TEXT,
    named_approval TEXT, pending_endpoint TEXT, pending_endpoint_token BLOB, observation_failure TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS ops_jobs (
    id TEXT PRIMARY KEY, route_id TEXT NOT NULL REFERENCES ops_routes(id), request_id TEXT NOT NULL,
    subject BLOB NOT NULL, payload BLOB, fingerprint BLOB NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('queued', 'held', 'dispatching', 'delivered', 'uncertain', 'closed')),
    attempts INTEGER NOT NULL, evidence TEXT, resolution BLOB,
    claim_id TEXT, claim_expires_at INTEGER,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    UNIQUE(route_id, request_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS ops_jobs_by_creation ON ops_jobs(created_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS ops_jobs_by_route_creation ON ops_jobs(route_id, created_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS ops_jobs_by_route_id ON ops_jobs(route_id, id);
  CREATE INDEX IF NOT EXISTS ops_jobs_by_route_status_creation ON ops_jobs(route_id, status, created_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS ops_jobs_by_status_creation ON ops_jobs(status, created_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS ops_jobs_by_claim ON ops_jobs(claim_expires_at) WHERE status = 'dispatching';
  CREATE TABLE IF NOT EXISTS ops_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL,
    actor TEXT NOT NULL, route_id TEXT NOT NULL REFERENCES ops_routes(id), job_id TEXT REFERENCES ops_jobs(id),
    details BLOB NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS ops_audit_by_route_kind ON ops_audit(route_id, kind, id);
  CREATE INDEX IF NOT EXISTS ops_audit_by_route ON ops_audit(route_id, id);
  CREATE INDEX IF NOT EXISTS ops_audit_by_job ON ops_audit(job_id, id) WHERE job_id IS NOT NULL;
  CREATE TABLE IF NOT EXISTS ops_handover_canary (
    approval_event_id INTEGER PRIMARY KEY REFERENCES ops_audit(id), job_id TEXT NOT NULL REFERENCES ops_jobs(id)
  ) STRICT;
`;

type Row = Record<string, SQLOutputValue>;
function readHoldGuard(row: Row): QueueHoldGuard {
  return {
    version: Number(row.version), paused: row.paused === 1,
    review: typeof row.review === 'string' ? row.review : null,
    observationFailure: typeof row.observation_failure === 'string' ? row.observation_failure : null,
  };
}
type AuditDetails = Pick<OpsAuditEvent, 'note' | 'evidenceId' | 'approval' | 'observation' | 'intakeContractDigest' | 'supplierEndpoint'>;

interface CanarySelection {
  approvalEventId: number;
  job?: { id: string; requestId: string; status: JobStatus; hasManualResolution: boolean };
}

interface ReleaseClaimFence {
  routeId: string;
  version: number;
  reviewId: string;
  canaryApprovalEventId?: number;
}

interface JobClaim { id: string; claimId: string }
type ReleaseClaim = (JobClaim & { status: 'claimed' }) | { status: 'route_changed' } | { status: 'unavailable' };

const routeColumns = 'id, name, policy, review, paused, version, created_at, lifecycle, intake_contract, pending_endpoint';
const jobColumns = 'id, route_id, request_id, subject, status, created_at, updated_at, attempts, evidence, resolution';

function emptyJobCounts(): Record<JobStatus, number> {
  return { queued: 0, held: 0, dispatching: 0, delivered: 0, uncertain: 0, closed: 0 };
}

function blob(value: SQLOutputValue | undefined): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new OperationsStoreError('STORE_RECORD_UNREADABLE');
  return value;
}

function parseJson<T>(value: string): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    throw new OperationsStoreError('STORE_RECORD_UNREADABLE');
  }
}

function storedIntakeContract(value: SQLOutputValue | undefined): ReturnType<typeof describeIntakeContract> | undefined {
  if (value === null) return undefined;
  try {
    return describeIntakeContract(parseJson<unknown>(String(value)));
  } catch {
    throw new OperationsStoreError('STORE_RECORD_UNREADABLE');
  }
}

function normalizeRoute(row: Row): OpsRoute {
  return {
    id: String(row.id), name: String(row.name), policy: parseJson<RoutePolicy>(String(row.policy)),
    lifecycle: row.lifecycle as OpsRouteLifecycle, paused: row.paused === 1,
    version: Number(row.version), createdAt: Number(row.created_at),
    ...(row.review === null ? {} : { review: parseJson<OpsReview>(String(row.review)) }),
    ...(typeof row.pending_endpoint === 'string' ? { pendingSuccessorEndpoint: parseJson<OpsSuccessorEndpoint>(row.pending_endpoint) } : {}),
    ...storedIntakeContract(row.intake_contract),
  };
}

function approvalMatches(approval: ReviewedApproval, review: OpsReview | undefined): boolean {
  return !!review && review.keyHex !== null && approval.owner === review.owner && approval.keyHex === review.keyHex &&
    approval.custodyEpoch === review.custodyEpoch && approval.bindingRevision === review.bindingRevision &&
    approval.checkpoint.hash === review.checkpoint.hash && approval.checkpoint.height === review.checkpoint.height &&
    approval.checkpoint.timeMs === review.checkpoint.timeMs;
}

function changedAuthority(current: OpsReview, previous?: OpsReview): boolean {
  return !previous || current.owner !== previous.owner || current.keyHex !== previous.keyHex ||
    current.custodyEpoch !== previous.custodyEpoch || current.bindingRevision !== previous.bindingRevision ||
    current.status !== previous.status || current.reason !== previous.reason;
}

function sameBinding(approval: Pick<ReviewedApproval, 'owner' | 'keyHex' | 'custodyEpoch' | 'bindingRevision'>,
  observation: Pick<OpsReview, 'owner' | 'keyHex' | 'custodyEpoch' | 'bindingRevision'> | undefined): boolean {
  return observation !== undefined && approval.owner === observation.owner && approval.keyHex === observation.keyHex &&
    approval.custodyEpoch === observation.custodyEpoch && approval.bindingRevision === observation.bindingRevision;
}

export class OperationsStore {
  private readonly database: DatabaseSync;
  private readonly readGeneration: () => string;
  private readonly crypto: StoreCrypto;
  private readonly evidenceSigner: HandoverEvidenceSigner;
  private readonly insertAudit: StatementSync;
  private readonly updateAuditDetails: StatementSync;

  constructor(path: string, key: Uint8Array, private readonly now: () => number = Date.now) {
    if (key.length !== 32) throw new OperationsStoreError('INVALID_STORE_KEY');
    this.database = new DatabaseSync(path);
    try {
      this.database.exec(schema);
      const state = this.transaction(() => {
        const meta = this.database.prepare('SELECT salt, key_check FROM ops_meta WHERE singleton = 1').get();
        const salt = meta ? blob(meta.salt) : randomBytes(32);
        const crypto = new StoreCrypto(key, salt);
        try {
          const expected = crypto.keyCheck();
          if (meta) {
            const actual = blob(meta.key_check);
            if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
              throw new OperationsStoreError('INVALID_STORE_KEY');
            }
          } else {
            this.database.prepare('INSERT INTO ops_meta VALUES (1, ?, ?)').run(salt, expected);
          }
          const routeFields = new Set(this.database.prepare('PRAGMA table_info(ops_routes)').all().map(({ name }) => name));
          if (!routeFields.has('lifecycle')) {
            this.database.exec(`ALTER TABLE ops_routes ADD COLUMN ${lifecycleColumn}`);
          }
          if (!routeFields.has('intake_contract')) this.database.exec('ALTER TABLE ops_routes ADD COLUMN intake_contract TEXT');
          if (!routeFields.has('named_approval')) this.database.exec('ALTER TABLE ops_routes ADD COLUMN named_approval TEXT');
          if (!routeFields.has('pending_endpoint')) this.database.exec('ALTER TABLE ops_routes ADD COLUMN pending_endpoint TEXT');
          if (!routeFields.has('pending_endpoint_token')) this.database.exec('ALTER TABLE ops_routes ADD COLUMN pending_endpoint_token BLOB');
          if (!routeFields.has('observation_failure')) this.database.exec('ALTER TABLE ops_routes ADD COLUMN observation_failure TEXT');
          this.database.exec(`
            CREATE TRIGGER IF NOT EXISTS ops_routes_immutable_intake_contract
            BEFORE UPDATE OF intake_contract ON ops_routes WHEN OLD.intake_contract IS NOT NEW.intake_contract
            BEGIN SELECT RAISE(ABORT, 'Use a new route ID to change the intake contract.'); END
          `);
          initializeJobCounts(this.database);
          return { crypto, salt };
        } catch (error) {
          crypto.close();
          throw error;
        }
      });
      this.crypto = state.crypto;
      this.evidenceSigner = createHandoverEvidenceSigner(key, state.salt);
      this.insertAudit = this.database.prepare(`
        INSERT INTO ops_audit (at, kind, actor, route_id, job_id, details) VALUES (?, ?, ?, ?, ?, x'')
      `);
      this.updateAuditDetails = this.database.prepare('UPDATE ops_audit SET details = ? WHERE id = ?');
      this.readGeneration = prepareSqliteGeneration(this.database);
    } catch (error) {
      this.database.close();
      throw error;
    }
  }

  databaseGeneration(): string { return this.readGeneration(); }

  private transaction<T>(apply: () => T, readOnly = false): T {
    this.database.exec(readOnly ? 'BEGIN DEFERRED' : 'BEGIN IMMEDIATE');
    try {
      const result = apply();
      this.database.exec('COMMIT');
      return result;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  private audit(type: string, actor: string, routeId: string, jobId?: string, details: AuditDetails = {}): void {
    const row = this.insertAudit.run(this.now(), type, actor, routeId, jobId ?? null);
    const sealed = this.crypto.seal(JSON.stringify(details), aad('audit', routeId, String(row.lastInsertRowid)));
    this.updateAuditDetails.run(sealed, row.lastInsertRowid);
  }

  createRoute({ name, policy, supplierToken, intakeContract }: ConnectRoute, actor: string): OpsRoute {
    const { routeId } = policy;
    let scope: ReturnType<typeof describeIntakeContract> | undefined;
    if (intakeContract !== undefined) {
      try { scope = describeIntakeContract(intakeContract); }
      catch { throw new OperationsStoreError('INVALID_INTAKE_CONTRACT'); }
    }
    return this.transaction(() => {
      const timestamp = this.now();
      const sealed = this.crypto.seal(supplierToken, aad('token', routeId));
      const result = this.database.prepare(`
        INSERT INTO ops_routes (id, name, policy, supplier_token, paused, version, created_at, updated_at, intake_contract)
        VALUES (?, ?, ?, ?, 0, 1, ?, ?, ?) ON CONFLICT (id) DO NOTHING
      `).run(routeId, name, JSON.stringify(policy), sealed, timestamp, timestamp,
        scope ? JSON.stringify(scope.intakeContract) : null);
      if (Number(result.changes) !== 1) throw new OperationsStoreError('ROUTE_EXISTS');
      this.audit('route_connected', actor, routeId, undefined, { intakeContractDigest: scope?.intakeContractDigest });
      return { id: routeId, name, policy: structuredClone(policy), lifecycle: 'active', paused: false, version: 1, createdAt: timestamp, ...scope };
    });
  }

  getRoute(routeId: string): OpsRoute | undefined {
    const row = this.database.prepare(`SELECT ${routeColumns} FROM ops_routes WHERE id = ?`).get(routeId);
    return row && normalizeRoute(row);
  }

  listRoutes(): OpsRoute[] {
    const rows = this.database.prepare(`
      SELECT ${routeColumns}, route.observation_failure, COALESCE(queued.job_count, 0) AS remaining_queued
      FROM ops_routes AS route LEFT JOIN ops_job_status_counts AS queued ON queued.route_id = route.id AND queued.status = 'queued'
      ORDER BY route.created_at, route.id
    `).all();
    return rows.map((row) => {
      const route = normalizeRoute(row);
      if (route.lifecycle === 'retired') return route;
      const firstFailure = typeof row.observation_failure === 'string' ? row.observation_failure : undefined;
      const reason = queueHoldReason(route.paused, route.review, firstFailure);
      if (reason) route.queueHold = { reason, remainingQueued: Number(row.remaining_queued) };
      return route;
    });
  }

  getSupplierToken(routeId: string): string {
    const row = this.database.prepare('SELECT supplier_token, lifecycle, policy FROM ops_routes WHERE id = ?').get(routeId);
    if (!row) throw new OperationsStoreError('ROUTE_NOT_FOUND');
    if (row.lifecycle === 'retired') throw new OperationsStoreError('ROUTE_RETIRED');
    const origin = parseJson<RoutePolicy>(String(row.policy)).reviewedApproval?.origin;
    const scope = origin === undefined ? aad('token', routeId) : aad('active-supplier-token', routeId, origin);
    return this.crypto.open(blob(row.supplier_token), scope);
  }

  getPendingSupplierToken(routeId: string, expectedVersion: number, endpoint: OpsSuccessorEndpoint): string | undefined {
    if (endpoint.expiresAt <= this.now()) return;
    const row = this.database.prepare(`
      SELECT pending_endpoint_token FROM ops_routes WHERE id = ? AND version = ? AND lifecycle != 'retired'
    `).get(routeId, expectedVersion);
    if (row?.pending_endpoint_token instanceof Uint8Array) {
      return this.crypto.open(row.pending_endpoint_token, pendingEndpointScope(routeId, endpoint));
    }
  }

  expirePendingEndpointTokens(): void {
    // Keep the expired candidate ID visible so a stale review cannot approve the old endpoint implicitly.
    this.database.prepare(`
      UPDATE ops_routes SET pending_endpoint_token = NULL
      WHERE pending_endpoint_token IS NOT NULL AND json_extract(pending_endpoint, '$.expiresAt') <= ?
    `).run(this.now());
  }

  stageSuccessorEndpoint(routeId: string, expectedVersion: number, reviewId: string, endpoint: OpsSuccessorEndpoint,
    token: string, actor: string, note: string): boolean {
    return this.transaction(() => {
      const route = this.getRoute(routeId);
      if (!route || route.lifecycle === 'retired' || route.version !== expectedVersion || route.review?.id !== reviewId ||
          endpoint.expiresAt <= this.now() || !sameBinding(endpoint, route.review)) return false;
      const sealed = this.crypto.seal(token, pendingEndpointScope(routeId, endpoint));
      this.database.prepare(`
        UPDATE ops_routes SET pending_endpoint = ?, pending_endpoint_token = ?, version = version + 1, updated_at = ? WHERE id = ?
      `).run(JSON.stringify(endpoint), sealed, this.now(), routeId);
      this.audit('successor_endpoint_staged', actor, routeId, undefined, {
        note, evidenceId: reviewId, supplierEndpoint: { fromOrigin: supplierOrigin(route.policy), toOrigin: endpoint.origin },
      });
      return true;
    });
  }

  cancelSuccessorEndpoint(routeId: string, expectedVersion: number, endpointId: string, actor: string, note: string): boolean {
    return this.transaction(() => {
      const route = this.getRoute(routeId);
      const candidate = route?.pendingSuccessorEndpoint;
      if (!route || route.lifecycle === 'retired' || route.version !== expectedVersion || !candidate || candidate.id !== endpointId) return false;
      this.database.prepare(`
        UPDATE ops_routes SET pending_endpoint = NULL, pending_endpoint_token = NULL, version = version + 1, updated_at = ? WHERE id = ?
      `).run(this.now(), routeId);
      this.audit('successor_endpoint_canceled', actor, routeId, undefined, {
        note, supplierEndpoint: { fromOrigin: supplierOrigin(route.policy), toOrigin: candidate.origin },
      });
      return true;
    });
  }

  saveReview(routeId: string, review: OpsReview, expectedVersion: number, actor = 'system', expectedPrevious?: OpsReview): boolean {
    return this.transaction(() => {
      const route = this.getRoute(routeId);
      if (!route || route.lifecycle === 'retired' || route.version !== expectedVersion ||
          review.intakeContractDigest !== route.intakeContractDigest) return false;
      const previous = route.review;
      if (expectedPrevious && JSON.stringify(previous) !== JSON.stringify(expectedPrevious)) return false;
      if (previous && (BigInt(review.checkpoint.height) < BigInt(previous.checkpoint.height) ||
          (review.checkpoint.height === previous.checkpoint.height &&
            (review.checkpoint.hash !== previous.checkpoint.hash || review.checkpoint.timeMs !== previous.checkpoint.timeMs ||
              review.observedAt < previous.observedAt)))) return false;
      this.database.prepare('UPDATE ops_routes SET review = ?, observation_failure = NULL, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(review), this.now(), routeId);
      if (changedAuthority(review, previous)) {
        const { owner, keyHex, custodyEpoch, bindingRevision, checkpoint } = review;
        this.audit('authority_observed', actor, routeId, undefined, {
          evidenceId: review.id, note: review.reason, observation: { owner, keyHex, custodyEpoch, bindingRevision, checkpoint },
        });
      }
      return true;
    });
  }

  saveFirstObservationFailure(routeId: string, expectedVersion: number, reason: string): boolean {
    const changed = this.database.prepare(`
      UPDATE ops_routes SET observation_failure = ?, updated_at = ?
      WHERE id = ? AND version = ? AND review IS NULL AND lifecycle != 'retired'
    `).run(reason, this.now(), routeId, expectedVersion);
    return Number(changed.changes) === 1;
  }

  getNamedHandoverApprover(routeId: string, version: number): string | undefined {
    const record = this.database.prepare('SELECT named_approval FROM ops_routes WHERE id = ? AND version = ?').get(routeId, version);
    if (typeof record?.named_approval !== 'string') return;
    const { operatorId } = JSON.parse(record.named_approval) as { operatorId: string; reviewId: string };
    return operatorId;
  }

  approve(routeId: string, expectedVersion: number, approval: ReviewedApproval, actor: string, note: string,
    namedApproval?: { operatorId: string; reviewId: string }, successorEndpointId?: string): boolean {
    return this.transaction(() => {
      const route = this.getRoute(routeId);
      if (!route || route.lifecycle === 'retired' || route.version !== expectedVersion ||
          route.review?.intakeContractDigest !== route.intakeContractDigest || !approvalMatches(approval, route.review)) return false;
      if (namedApproval && (namedApproval.reviewId !== route.review?.id || actor !== `operator:${namedApproval.operatorId}`)) return false;
      const candidate = route.pendingSuccessorEndpoint;
      const fromOrigin = supplierOrigin(route.policy);
      if (candidate?.id !== successorEndpointId || approval.origin !== (candidate?.origin ?? route.policy.reviewedApproval?.origin) ||
          (candidate && !sameBinding(candidate, route.review))) return false;
      const candidateToken = candidate && this.getPendingSupplierToken(routeId, expectedVersion, candidate);
      if (candidate && !candidateToken) return false;
      const policy = { ...route.policy, reviewedApproval: approval };
      this.database.prepare(`
        UPDATE ops_routes SET policy = ?, named_approval = ?, supplier_token = COALESCE(?, supplier_token),
          pending_endpoint = NULL, pending_endpoint_token = NULL, version = version + 1, updated_at = ? WHERE id = ?
      `).run(JSON.stringify(policy), namedApproval ? JSON.stringify(namedApproval) : null,
        candidate && candidateToken ? this.crypto.seal(candidateToken, aad('active-supplier-token', routeId, candidate.origin)) : null,
        this.now(), routeId);
      this.audit('successor_approved', actor, routeId, undefined, {
        note, approval, evidenceId: route.review?.id, intakeContractDigest: route.intakeContractDigest,
        ...(candidate && { supplierEndpoint: { fromOrigin, toOrigin: candidate.origin } }),
      });
      return true;
    });
  }

  setPaused(routeId: string, expectedVersion: number, paused: boolean, actor: string, note: string): boolean {
    return this.transaction(() => {
      const route = this.getRoute(routeId);
      if (!route || route.lifecycle === 'retired' || route.version !== expectedVersion) return false;
      if (route.paused === paused) return true;
      this.database.prepare('UPDATE ops_routes SET paused = ?, version = version + 1, updated_at = ? WHERE id = ?')
        .run(paused ? 1 : 0, this.now(), routeId);
      this.audit(paused ? 'route_paused' : 'route_resumed', actor, routeId, undefined, { note });
      return true;
    });
  }

  setRouteLifecycle(routeId: string, expectedVersion: number, next: Exclude<OpsRouteLifecycle, 'active'>, actor: string, note: string): boolean {
    if (next !== 'draining' && next !== 'retired') throw new OperationsStoreError('INVALID_ROUTE_LIFECYCLE');
    return this.transaction(() => {
      const route = this.getRoute(routeId);
      if (!route) throw new OperationsStoreError('ROUTE_NOT_FOUND');
      if (route.lifecycle === next) return true;
      if (route.version !== expectedVersion) return false;
      if (route.lifecycle === 'retired') throw new OperationsStoreError('ROUTE_RETIRED');

      if (next === 'retired') {
        if (route.lifecycle !== 'draining') throw new OperationsStoreError('ROUTE_NOT_DRAINING');
        const changed = this.database.prepare(`
          UPDATE ops_routes SET lifecycle = 'retired', paused = 1, supplier_token = x'', pending_endpoint = NULL,
            pending_endpoint_token = NULL, version = version + 1, updated_at = ?
          WHERE id = ? AND NOT EXISTS (
            SELECT 1 FROM ops_jobs WHERE route_id = ops_routes.id AND status NOT IN ('delivered', 'closed')
          )
        `).run(this.now(), routeId);
        if (Number(changed.changes) !== 1) throw new OperationsStoreError('ROUTE_HAS_OPEN_JOBS');
      } else {
        this.database.prepare(`
          UPDATE ops_routes SET lifecycle = 'draining', version = version + 1, updated_at = ? WHERE id = ?
        `).run(this.now(), routeId);
      }
      this.audit(next === 'draining' ? 'route_draining' : 'route_retired', actor, routeId, undefined, { note });
      return true;
    });
  }

  enqueue(input: EnqueueJob, actor: string): EnqueueResult {
    return this.transaction(() => this.insertJob(input, actor, false));
  }

  enqueueWithRouteHold(input: EnqueueJob, actor: string): EnqueueResult {
    return this.transaction(() => this.insertJob(input, actor, true));
  }

  enqueueIntakeBatch(entries: readonly { input: EnqueueJob; actor: string }[]): (EnqueueResult | OperationsStoreError)[] {
    return this.transaction(() => entries.map(({ input, actor }) => {
      try { return this.insertJob(input, actor, true); }
      catch (error) {
        // These request errors occur before the first write for that job.
        if (error instanceof OperationsStoreError && enqueueRejections.has(error.code)) return error;
        throw error;
      }
    }));
  }

  private insertJob({ routeId, requestId, subject, payload }: EnqueueJob, actor: string, respectRouteHold: boolean): EnqueueResult {
    let raw: string | undefined;
    try {
      raw = JSON.stringify(payload);
    } catch {
      throw new OperationsStoreError('INVALID_PAYLOAD');
    }
    if (raw === undefined || Buffer.byteLength(raw, 'utf8') > MAX_JOB_BYTES) throw new OperationsStoreError('INVALID_PAYLOAD');
    if (typeof subject !== 'string' || !subject.trim() || Buffer.byteLength(subject, 'utf8') > MAX_SUBJECT_BYTES) {
      throw new OperationsStoreError('INVALID_SUBJECT');
    }
    const fingerprint = this.crypto.fingerprint(routeId, requestId, subject, raw);
    const previous = this.database.prepare(`SELECT ${jobColumns}, fingerprint FROM ops_jobs WHERE route_id = ? AND request_id = ?`)
      .get(routeId, requestId);
    if (previous) {
      const stored = blob(previous.fingerprint);
      if (stored.length !== fingerprint.length || !timingSafeEqual(stored, fingerprint)) throw new OperationsStoreError('REQUEST_CONFLICT');
      return { job: this.normalizeJob(previous), duplicate: true };
    }
    const route = this.database.prepare(`
      SELECT lifecycle, intake_contract, version, paused, review, observation_failure FROM ops_routes WHERE id = ?
    `).get(routeId);
    if (!route) throw new OperationsStoreError('ROUTE_NOT_FOUND');
    if (route.lifecycle !== 'active') {
      throw new OperationsStoreError(route.lifecycle === 'draining' ? 'ROUTE_DRAINING' : 'ROUTE_RETIRED');
    }
    const scope = storedIntakeContract(route.intake_contract);
    if (scope && !matchesIntakeContract(scope.intakeContract, parseJson<unknown>(raw))) {
      throw new OperationsStoreError('INTAKE_CONTRACT_MISMATCH');
    }
    const id = randomUUID();
    const timestamp = this.now();
    const result = respectRouteHold ? queueHoldResult(readHoldGuard(route)) : undefined;
    const status = result?.status ?? 'queued';
    this.database.prepare(`
      INSERT INTO ops_jobs (id, route_id, request_id, subject, payload, fingerprint, status, attempts, evidence, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
    `).run(id, routeId, requestId, this.crypto.seal(subject, aad('subject', routeId, id)),
      this.crypto.seal(raw, aad('body', routeId, id)), fingerprint, status, result ? JSON.stringify(result) : null, timestamp, timestamp);
    this.audit('job_queued', actor, routeId, id);
    if (result) this.audit('job_held', actor, routeId, id, { evidenceId: result.evidenceId });
    return { job: { id, routeId, requestId, subject, status, createdAt: timestamp, updatedAt: timestamp, attempts: 0,
      ...(result && { result }) }, duplicate: false };
  }

  private normalizeJob(row: Row): OpsJob {
    const id = String(row.id);
    const routeId = String(row.route_id);
    return {
      id, routeId, requestId: String(row.request_id),
      subject: this.crypto.open(blob(row.subject), aad('subject', routeId, id)), status: row.status as OpsJob['status'],
      createdAt: Number(row.created_at), updatedAt: Number(row.updated_at), attempts: Number(row.attempts),
      ...(row.evidence === null ? {} : { result: parseJson<DispatchResult>(String(row.evidence)) }),
      ...(row.resolution === null ? {} : {
        resolution: parseJson<NonNullable<OpsJob['resolution']>>(this.crypto.open(blob(row.resolution), aad('resolution', routeId, id))),
      }),
    };
  }

  getJob(id: string, routeId?: string): OpsJob | undefined {
    const row = routeId === undefined
      ? this.database.prepare(`SELECT ${jobColumns} FROM ops_jobs WHERE id = ?`).get(id)
      : this.database.prepare(`SELECT ${jobColumns} FROM ops_jobs WHERE id = ? AND route_id = ?`).get(id.toLowerCase(), routeId);
    return row && this.normalizeJob(row);
  }

  getJobByRequestId(routeId: string, requestId: string): OpsJob | undefined {
    const row = this.database.prepare(`SELECT ${jobColumns} FROM ops_jobs WHERE route_id = ? AND request_id = ?`).get(routeId, requestId);
    return row && this.normalizeJob(row);
  }

  intakeStatus(routeId: string, jobId: string): OpsIntakeJobStatus | undefined {
    const row = this.database.prepare(`
      SELECT id, status, updated_at
      FROM ops_jobs INDEXED BY ops_jobs_by_route_id
      WHERE route_id = ? AND id = ?
    `).get(routeId, jobId.toLowerCase());
    return row && { id: String(row.id), status: row.status as JobStatus, updatedAt: Number(row.updated_at) };
  }

  intakeStatusByRequestId(routeId: string, requestId: string): OpsIntakeRequestStatus | undefined {
    const row = this.database.prepare(`
      SELECT id, request_id, status, updated_at FROM ops_jobs WHERE route_id = ? AND request_id = ?
    `).get(routeId, requestId);
    return row && { id: String(row.id), requestId: String(row.request_id), status: row.status as JobStatus, updatedAt: Number(row.updated_at) };
  }

  listJobs(limit = SUMMARY_LIMIT): OpsJob[] {
    return this.database.prepare(`SELECT ${jobColumns} FROM ops_jobs ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(boundedLimit(limit)).map((row) => this.normalizeJob(row));
  }

  fleet(): OpsFleetSummary {
    const capturedAt = this.now();
    const rows = this.database.prepare(fleetJobCountsSql).all();
    const routes = new Map<string, OpsFleetRoute>();
    for (const row of rows) {
      const routeId = String(row.route_id);
      let route = routes.get(routeId);
      if (!route) {
        route = { routeId, counts: emptyJobCounts(), oldestOpenAt: null };
        routes.set(routeId, route);
      }
      if (row.status === null) continue;
      const status = row.status as JobStatus;
      route.counts[status] = Number(row.count);
      if (typeof row.oldest_at === 'number') {
        route.oldestOpenAt = Math.min(route.oldestOpenAt ?? row.oldest_at, row.oldest_at);
      }
    }
    return { capturedAt, routes: [...routes.values()] };
  }

  queue({ routeId, status, limit = 30, cursor }: OpsQueueQuery = {}): OpsQueuePage {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new OperationsStoreError('INVALID_LIMIT');
    if (status !== undefined && !jobStatuses.includes(status)) throw new OperationsStoreError('INVALID_QUEUE_STATUS');
    const conditions: string[] = [];
    const values: Array<number | string> = [];
    if (routeId !== undefined) {
      conditions.push('route_id = ?');
      values.push(routeId);
    }
    if (status !== undefined) {
      conditions.push('status = ?');
      values.push(status);
    }
    if (cursor !== undefined) {
      conditions.push('(created_at, id) < (?, ?)');
      values.push(...queuePosition(cursor, routeId, status));
    }
    const filter = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    return this.transaction(() => {
      const rows = this.database.prepare(`
        SELECT ${jobColumns} FROM ops_jobs ${filter} ORDER BY created_at DESC, id DESC LIMIT ?
      `).all(...values, limit + 1);
      const grouped = routeId === undefined
        ? this.database.prepare(allJobCountsSql).all()
        : this.database.prepare(routeJobCountsSql).all(routeId);
      const counts = emptyJobCounts();
      for (const { status, count } of grouped) counts[status as JobStatus] = Number(count);
      const jobs = rows.slice(0, limit).map((row) => this.normalizeJob(row));
      const last = jobs.at(-1);
      const nextCursor = rows.length > limit && last
        ? Buffer.from(JSON.stringify([routeId ?? null, status ?? null, last.createdAt, last.id])).toString('base64url')
        : null;
      return { jobs, counts, nextCursor };
    }, true);
  }

  holdQueued(routeId: string, result: DispatchResult, actor: string): number {
    if (result.status !== 'held') throw new OperationsStoreError('INVALID_HOLD');
    return this.transaction(() => {
      const held = this.database.prepare(`
        UPDATE ops_jobs SET status = 'held', evidence = ?, updated_at = ?
        WHERE route_id = ? AND status = 'queued' RETURNING id
      `).all(JSON.stringify(result), this.now(), routeId);
      return this.auditHeldJobs(held, routeId, result, actor);
    });
  }

  getQueueHoldGuard(routeId: string): QueueHoldGuard | undefined {
    const route = this.database.prepare(`
      SELECT version, paused, review, observation_failure FROM ops_routes WHERE id = ? AND lifecycle != 'retired'
    `).get(routeId);
    return route && readHoldGuard(route);
  }

  holdQueuedChunk(routeId: string, guard: QueueHoldGuard, result: QueueHoldResult, actor: string, limit: number): number | undefined {
    return this.transaction(() => {
      const current = this.getQueueHoldGuard(routeId);
      if (!current || !sameQueueHoldGuard(current, guard)) return;
      const held = this.database.prepare(`
        UPDATE ops_jobs SET status = 'held', evidence = ?, updated_at = ?
        WHERE id IN (
          SELECT id FROM ops_jobs WHERE route_id = ? AND status = 'queued' ORDER BY created_at, id LIMIT ?
        ) RETURNING id
      `).all(JSON.stringify(result), this.now(), routeId, boundedLimit(limit));
      return this.auditHeldJobs(held, routeId, result, actor);
    });
  }

  private auditHeldJobs(jobs: Row[], routeId: string, result: Pick<DispatchResult, 'evidenceId'>, actor: string): number {
    for (const row of jobs) this.audit('job_held', actor, routeId, String(row.id), { evidenceId: result.evidenceId });
    return jobs.length;
  }

  getCanarySelection(routeId: string): CanarySelection | undefined {
    const row = this.database.prepare(`
      SELECT approval.id AS approval_event_id, job.id AS job_id, job.request_id, job.status,
        job.resolution IS NOT NULL AS has_manual_resolution
      FROM ops_audit AS approval LEFT JOIN ops_handover_canary AS canary ON canary.approval_event_id = approval.id
      LEFT JOIN ops_jobs AS job ON job.id = canary.job_id AND job.route_id = approval.route_id
      WHERE approval.route_id = ? AND approval.kind = 'successor_approved' ORDER BY approval.id DESC LIMIT 1
    `).get(routeId);
    if (!row) return;
    return {
      approvalEventId: Number(row.approval_event_id),
      ...(typeof row.job_id === 'string' && { job: {
        id: row.job_id, requestId: String(row.request_id), status: row.status as JobStatus,
        hasManualResolution: row.has_manual_resolution === 1,
      } }),
    };
  }

  private claimJob(id: string, actor: string, routeId?: string): JobClaim | undefined {
    const claimId = randomUUID();
    const timestamp = this.now();
    const row = this.database.prepare(`
      UPDATE ops_jobs SET status = 'dispatching', attempts = attempts + 1, updated_at = ?, claim_id = ?, claim_expires_at = ?
      WHERE id = ? AND (? IS NULL OR route_id = ?) AND status IN ('queued', 'held') AND EXISTS (
        SELECT 1 FROM ops_routes AS route WHERE route.id = ops_jobs.route_id AND route.paused = 0 AND route.lifecycle != 'retired'
      )
      RETURNING route_id
    `).get(timestamp, claimId, timestamp + CLAIM_LIFETIME_MS, id, routeId ?? null, routeId ?? null);
    if (!row) return undefined;
    this.audit('release_started', actor, String(row.route_id), id);
    return { id, claimId };
  }

  private claimCanaryJob(routeId: string, expectedVersion: number, approvalEventId: number, id: string, actor: string): JobClaim | undefined {
    const available = this.database.prepare(`
      SELECT 1 FROM ops_jobs AS job JOIN ops_routes AS route ON route.id = job.route_id
      WHERE job.id = ? AND route.id = ? AND route.version = ?
        AND NOT EXISTS (
          SELECT 1 FROM ops_handover_canary AS canary JOIN ops_jobs AS active ON active.id = canary.job_id
          WHERE active.route_id = route.id AND active.status = 'dispatching'
        )
    `).get(id, routeId, expectedVersion);
    if (!available) return;
    const selection = this.getCanarySelection(routeId);
    if (!selection || selection.approvalEventId !== approvalEventId || (selection.job &&
        (selection.job.id !== id || selection.job.status !== 'held'))) return;
    const claim = this.claimJob(id, actor, routeId);
    if (claim && !selection.job) {
      this.database.prepare('INSERT INTO ops_handover_canary (approval_event_id, job_id) VALUES (?, ?)').run(approvalEventId, id);
    }
    return claim;
  }

  claimCanary(routeId: string, expectedVersion: number, approvalEventId: number, id: string, actor: string): JobClaim | undefined {
    return this.transaction(() => this.claimCanaryJob(routeId, expectedVersion, approvalEventId, id, actor));
  }

  claimForRelease(id: string, actor: string, fence: ReleaseClaimFence): ReleaseClaim {
    return this.transaction(() => {
      const { routeId, version, reviewId, canaryApprovalEventId } = fence;
      const current = this.getQueueHoldGuard(routeId);
      if (!current || current.version !== version || current.paused || current.observationFailure !== null || current.review === null) {
        return { status: 'route_changed' };
      }
      const review = parseJson<OpsReview>(current.review);
      if (review.status !== 'ready' || review.id !== reviewId) return { status: 'route_changed' };
      const claim = canaryApprovalEventId === undefined ? this.claimJob(id, actor, routeId)
        : this.claimCanaryJob(routeId, version, canaryApprovalEventId, id, actor);
      return claim ? { ...claim, status: 'claimed' } : { status: 'unavailable' };
    });
  }

  claim(id: string, actor: string): JobClaim | undefined {
    return this.transaction(() => this.claimJob(id, actor));
  }

  loadClaimPayload(id: string, claimId: string): unknown {
    const row = this.database.prepare(`
      SELECT route_id, payload FROM ops_jobs WHERE id = ? AND claim_id = ? AND status = 'dispatching' AND claim_expires_at > ?
        AND EXISTS (
          SELECT 1 FROM ops_routes AS route WHERE route.id = ops_jobs.route_id AND route.paused = 0 AND route.lifecycle != 'retired'
        )
    `).get(id, claimId, this.now());
    if (!row) throw new OperationsStoreError('CLAIM_UNAVAILABLE');
    return parseJson<unknown>(this.crypto.open(blob(row.payload), aad('body', String(row.route_id), id)));
  }

  settle(id: string, claimId: string, result: DispatchResult, actor: string): OpsJob | undefined {
    const terminal = result.status === 'delivered';
    const status = result.status === 'denied' ? 'held' : result.status;
    return this.transaction(() => {
      const row = this.database.prepare(`
        UPDATE ops_jobs SET status = ?, evidence = ?, updated_at = ?, claim_id = NULL, claim_expires_at = NULL,
          payload = CASE WHEN ? = 1 THEN NULL ELSE payload END
        WHERE id = ? AND claim_id = ? AND (status = 'dispatching' OR (status = 'uncertain' AND resolution IS NULL))
        RETURNING ${jobColumns}
      `).get(status, JSON.stringify(result), this.now(), terminal ? 1 : 0, id, claimId);
      if (!row) return undefined;
      this.audit(`job_${status}`, actor, String(row.route_id), id, { evidenceId: result.evidenceId });
      return this.normalizeJob(row);
    });
  }

  resolve(id: string, resolution: JobResolution, actor: string, note: string, receiptId?: string): OpsJob | undefined {
    if ((resolution !== 'completed' && resolution !== 'closed') || !note.trim() || (resolution === 'completed' && !receiptId?.trim())) {
      throw new OperationsStoreError('INVALID_RESOLUTION');
    }
    return this.transaction(() => {
      const job = this.getJob(id);
      const canCloseWithoutSending = resolution === 'closed' && (job?.status === 'queued' || job?.status === 'held');
      if (!job || (job.status !== 'uncertain' && !canCloseWithoutSending)) return undefined;
      const resolvedAt = this.now();
      const details = { outcome: resolution, note, ...(resolution === 'completed' && receiptId ? { receiptId } : {}), resolvedAt };
      const protectedResolution = this.crypto.seal(JSON.stringify(details), aad('resolution', job.routeId, id));
      const row = this.database.prepare(`
        UPDATE ops_jobs SET status = ?, resolution = ?, updated_at = ?, claim_id = NULL, claim_expires_at = NULL, payload = NULL
        WHERE id = ? RETURNING ${jobColumns}
      `).get(resolution === 'completed' ? 'delivered' : 'closed', protectedResolution, resolvedAt, id);
      if (!row) return undefined;
      this.audit(canCloseWithoutSending ? 'job_closed' : 'job_resolved', actor, job.routeId, id, {
        note, evidenceId: job.result?.evidenceId,
      });
      return this.normalizeJob(row);
    });
  }

  recoverExpiredClaims(actor = 'system', lookup?: (routeId: string, requestId: string) => DispatchResult | undefined): number {
    return this.transaction(() => {
      const timestamp = this.now();
      const expired = this.database.prepare(`
        SELECT id, route_id, request_id FROM ops_jobs WHERE status = 'dispatching' AND claim_expires_at <= ?
      `).all(timestamp);
      const update = this.database.prepare(`
        UPDATE ops_jobs SET status = 'uncertain', evidence = ?, updated_at = ?, claim_expires_at = NULL WHERE id = ?
      `);
      for (const row of expired) {
        const id = String(row.id);
        const routeId = String(row.route_id);
        const known = lookup?.(routeId, String(row.request_id));
        if (known?.status === 'delivered') {
          this.confirmRecordedDelivery(id, known, actor, 'dispatching');
          continue;
        }
        const evidenceId = known?.evidenceId ?? randomUUID();
        const uncertain: DispatchResult = { status: 'uncertain', evidenceId, reason: 'RELEASE_INTERRUPTED', checkpoint: known?.checkpoint };
        update.run(JSON.stringify(uncertain), timestamp, id);
        this.audit('job_uncertain', actor, routeId, id, { evidenceId });
      }
      return expired.length;
    });
  }

  private confirmRecordedDelivery(id: string, result: Extract<DispatchResult, { status: 'delivered' }>, actor: string, from: 'dispatching' | 'uncertain'): OpsJob | undefined {
    const row = this.database.prepare(`
      UPDATE ops_jobs SET status = 'delivered', evidence = ?, updated_at = ?, claim_id = NULL, claim_expires_at = NULL, payload = NULL
      WHERE id = ? AND status = ? AND resolution IS NULL RETURNING ${jobColumns}
    `).get(JSON.stringify(result), this.now(), id, from);
    if (!row) return undefined;
    this.audit('job_delivered', actor, String(row.route_id), id, { evidenceId: result.evidenceId });
    return this.normalizeJob(row);
  }

  reconcileDelivery(id: string, result: Extract<DispatchResult, { status: 'delivered' }>, actor: string): OpsJob | undefined {
    return this.transaction(() => this.confirmRecordedDelivery(id, result, actor, 'uncertain'));
  }

  private normalizeAudit(row: Row): OpsAuditEvent {
    const id = Number(row.id);
    const routeId = String(row.route_id);
    const details = parseJson<AuditDetails>(this.crypto.open(blob(row.details), aad('audit', routeId, String(id))));
    return {
      id, type: String(row.kind), at: Number(row.at), actor: String(row.actor), routeId,
      ...(row.job_id === null ? {} : { jobId: String(row.job_id) }), ...details,
    };
  }

  listAudit(limit = SUMMARY_LIMIT): OpsAuditEvent[] {
    return this.database.prepare('SELECT * FROM ops_audit ORDER BY id DESC LIMIT ?')
      .all(boundedLimit(limit)).map((row) => this.normalizeAudit(row));
  }

  auditPage({ routeId, jobId, limit = 30, cursor }: OpsAuditQuery = {}): OpsAuditPage {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new OperationsStoreError('INVALID_LIMIT');
    const conditions: string[] = [];
    const values: Array<number | string> = [];
    if (routeId !== undefined) {
      if (!this.database.prepare('SELECT 1 FROM ops_routes WHERE id = ?').get(routeId)) throw new OperationsStoreError('ROUTE_NOT_FOUND');
      conditions.push('route_id = ?');
      values.push(routeId);
    }
    if (jobId !== undefined) {
      const job = this.database.prepare('SELECT route_id FROM ops_jobs WHERE id = ?').get(jobId);
      if (!job || (routeId !== undefined && job.route_id !== routeId)) throw new OperationsStoreError('JOB_NOT_FOUND');
      conditions.push('job_id = ?');
      values.push(jobId);
    }
    if (cursor !== undefined) {
      conditions.push('id < ?');
      values.push(auditPosition(cursor, routeId, jobId));
    }
    const filter = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.database.prepare(`SELECT * FROM ops_audit ${filter} ORDER BY id DESC LIMIT ?`).all(...values, limit + 1);
    const events = rows.slice(0, limit).map((row) => this.normalizeAudit(row));
    const last = events.at(-1);
    const nextCursor = rows.length > limit && last
      ? Buffer.from(JSON.stringify([routeId ?? null, jobId ?? null, last.id])).toString('base64url')
      : null;
    return { events, nextCursor };
  }

  private evidenceJobs(routeId: string, events: readonly OpsAuditEvent[]): HandoverEvidenceJob[] {
    const ids = [...new Set(events.flatMap((event) => event.jobId ? [event.jobId] : []))];
    const read = this.database.prepare('SELECT status, evidence, resolution FROM ops_jobs WHERE route_id = ? AND id = ?');
    const jobs: HandoverEvidenceJob[] = [];
    for (const id of ids) {
      const row = read.get(routeId, id);
      if (!row) throw new OperationsStoreError('STORE_RECORD_UNREADABLE');
      const result = row.evidence === null ? undefined : parseJson<DispatchResult>(String(row.evidence));
      const resolution = row.resolution === null ? undefined : parseJson<NonNullable<OpsJob['resolution']>>(
        this.crypto.open(blob(row.resolution), aad('resolution', routeId, id)),
      );
      jobs.push({ id, routeId, status: row.status as JobStatus, result, resolution: resolution && { outcome: resolution.outcome } });
    }
    return jobs;
  }

  handoverEvidence(routeId: string, mode: OpsMode, approvalEventId?: number): SignedHandoverEvidence {
    if (approvalEventId !== undefined && (!Number.isSafeInteger(approvalEventId) || approvalEventId < 1)) {
      throw new OperationsStoreError('HANDOVER_APPROVAL_NOT_FOUND');
    }
    return this.transaction(() => {
      const route = this.getRoute(routeId);
      if (!route) throw new OperationsStoreError('ROUTE_NOT_FOUND');
      const approvals = this.database.prepare(`
        SELECT * FROM ops_audit WHERE route_id = ? AND kind = 'successor_approved' AND id <= ? ORDER BY id DESC LIMIT 2
      `).all(routeId, approvalEventId ?? Number.MAX_SAFE_INTEGER);
      if (approvalEventId !== undefined && approvals[0]?.id !== approvalEventId) {
        throw new OperationsStoreError('HANDOVER_APPROVAL_NOT_FOUND');
      }
      const [approvalEvent, priorEvent] = approvals.map((row) => this.normalizeAudit(row));
      if (!approvalEvent) throw new OperationsStoreError('NO_HANDOVER_EVIDENCE');
      const approval = approvalEvent.approval;
      if (!approval || (priorEvent && !priorEvent.approval)) throw new OperationsStoreError('STORE_RECORD_UNREADABLE');
      const { owner, keyHex, checkpoint } = priorEvent?.approval ?? route.policy.enrollment;
      const rows = this.database.prepare(`
        SELECT * FROM ops_audit WHERE route_id = ? AND id > ? AND kind IN (
          'successor_approved', 'authority_observed', 'route_paused', 'route_resumed', 'release_started', 'job_held',
          'job_delivered', 'job_uncertain', 'job_resolved', 'job_closed'
        ) ORDER BY id LIMIT ?
      `).all(routeId, approvalEvent.id, EVIDENCE_TIMELINE_LIMIT + 1);
      const candidates = rows.map((row) => this.normalizeAudit(row));
      const boundary = candidates.findIndex((event) => event.type === 'successor_approved' || event.at >= approval.expiresAt ||
        (event.type === 'authority_observed' && !sameBinding(approval, event.observation)));
      const events = candidates.slice(0, boundary === -1 ? EVIDENCE_TIMELINE_LIMIT : boundary);
      const capped = boundary === -1 && rows.length > EVIDENCE_TIMELINE_LIMIT;
      const legacyBoundary = candidates[boundary]?.type === 'authority_observed' && !candidates[boundary]?.observation;
      const throughEventId = events.at(-1)?.id ?? approvalEvent.id;
      return this.evidenceSigner.sign({
        route, mode, approvalEvent, events, jobs: this.evidenceJobs(routeId, events), exportedAt: this.now(),
        previousBinding: { owner, keyHex, checkpoint, source: priorEvent ? 'prior_approval' : 'enrollment' },
        throughEventId, timelineTruncated: capped || legacyBoundary,
      });
    }, true);
  }

  close(): void {
    this.database.close();
    this.crypto.close();
  }
}
