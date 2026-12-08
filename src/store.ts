import { DatabaseSync } from 'node:sqlite';
import type { AuthorityState } from './policy.js';
import { prepareSqliteGeneration } from './sqlite-generation.js';
import type { Checkpoint, DispatchRequest, DispatchResult, ProofChallenge, SupplierSendAttempt } from './types.js';

export function dispatchStorageKey(tenantId: string, { routeId, action, requestId }: DispatchRequest): string {
  return JSON.stringify([tenantId, routeId, action, requestId]);
}

export class SqliteGateStore {
  private readonly database: DatabaseSync;
  private readonly readGeneration: () => string;

  constructor(path: string) {
    this.database = new DatabaseSync(path);
    this.database.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS daleel_authority (
        policy TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS daleel_delivery (
        request TEXT PRIMARY KEY, evidence_id TEXT NOT NULL, checkpoint TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'delivered')), receipt_id TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS daleel_send_attempt (
        request TEXT PRIMARY KEY REFERENCES daleel_delivery(request) ON DELETE CASCADE,
        challenge TEXT NOT NULL, key_hex TEXT NOT NULL, envelope_sha256 TEXT NOT NULL, verified_receipt TEXT,
        canary_approval_event_id INTEGER CHECK (canary_approval_event_id > 0)
      ) STRICT;
    `);
    try {
      this.write(() => {
        const columns = this.database.prepare('PRAGMA table_info(daleel_send_attempt)').all();
        if (!columns.some(({ name }) => name === 'canary_approval_event_id')) {
          this.database.exec('ALTER TABLE daleel_send_attempt ADD COLUMN canary_approval_event_id INTEGER CHECK (canary_approval_event_id > 0)');
        }
      });
      this.readGeneration = prepareSqliteGeneration(this.database);
    } catch (error) {
      this.database.close();
      throw error;
    }
  }

  databaseGeneration(): string { return this.readGeneration(); }

  private write<T>(operation: () => T): T {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.database.exec('COMMIT');
      return result;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  getAuthority(policy: string): { revision: number; state: AuthorityState } | undefined {
    const row = this.database.prepare('SELECT revision, state FROM daleel_authority WHERE policy = ?').get(policy);
    return row ? { revision: Number(row.revision), state: JSON.parse(String(row.state)) as AuthorityState } : undefined;
  }

  saveAuthority(policy: string, expectedRevision: number | undefined, state: AuthorityState): boolean {
    const serialized = JSON.stringify(state);
    if (expectedRevision === undefined) {
      return Number(this.database.prepare(`
        INSERT INTO daleel_authority VALUES (?, 0, ?) ON CONFLICT (policy) DO NOTHING
      `).run(policy, serialized).changes) === 1;
    }
    const current = this.database.prepare('SELECT state FROM daleel_authority WHERE policy = ? AND revision = ?')
      .get(policy, expectedRevision);
    if (!current) return false;
    if (current.state === serialized) return true;
    return Number(this.database.prepare(`
      UPDATE daleel_authority SET revision = revision + 1, state = ? WHERE policy = ? AND revision = ?
    `).run(serialized, policy, expectedRevision).changes) === 1;
  }

  getDelivery(request: string): DispatchResult | undefined {
    const row = this.database.prepare(`
      SELECT delivery.evidence_id, delivery.checkpoint, delivery.status, delivery.receipt_id,
        attempt.verified_receipt IS NOT NULL AS verified
      FROM daleel_delivery AS delivery LEFT JOIN daleel_send_attempt AS attempt ON attempt.request = delivery.request
      WHERE delivery.request = ?
    `).get(request);
    if (!row) return undefined;
    const evidence = { evidenceId: String(row.evidence_id), checkpoint: JSON.parse(String(row.checkpoint)) as Checkpoint };
    return row.status === 'delivered'
      ? { ...evidence, status: 'delivered', receiptId: String(row.receipt_id), ...(row.verified === 1 && { receiptSource: 'supplier_signature' }) }
      : { ...evidence, status: 'uncertain', reason: 'DELIVERY_RECONCILIATION_REQUIRED' };
  }

  getSendAttempt(request: string): (SupplierSendAttempt & { evidenceId: string }) | undefined {
    const row = this.database.prepare(`
      SELECT delivery.evidence_id, attempt.challenge, attempt.key_hex, attempt.envelope_sha256, attempt.canary_approval_event_id
      FROM daleel_send_attempt AS attempt JOIN daleel_delivery AS delivery ON delivery.request = attempt.request
      WHERE attempt.request = ?
    `).get(request);
    return row && {
      evidenceId: String(row.evidence_id), challenge: JSON.parse(String(row.challenge)) as ProofChallenge,
      keyHex: String(row.key_hex), envelopeSha256: String(row.envelope_sha256),
      ...(typeof row.canary_approval_event_id === 'number' && { canaryApprovalEventId: row.canary_approval_event_id }),
    };
  }

  beginDelivery(request: string, evidenceId: string, checkpoint: Checkpoint): boolean {
    return Number(this.database.prepare(`
      INSERT INTO daleel_delivery VALUES (?, ?, ?, 'pending', NULL) ON CONFLICT (request) DO NOTHING
    `).run(request, evidenceId, JSON.stringify(checkpoint)).changes) === 1;
  }

  abandonBeforeSend(request: string, evidenceId: string): void {
    this.database.prepare("DELETE FROM daleel_delivery WHERE request = ? AND evidence_id = ? AND status = 'pending'")
      .run(request, evidenceId);
  }

  recordSendAttempt(request: string, evidenceId: string, checkpoint: Checkpoint, attempt?: SupplierSendAttempt): boolean {
    return this.write(() => {
      const updated = this.database.prepare(`
        UPDATE daleel_delivery SET checkpoint = ?
        WHERE request = ? AND evidence_id = ? AND status = 'pending'
          AND NOT EXISTS (SELECT 1 FROM daleel_send_attempt WHERE request = ?)
      `).run(JSON.stringify(checkpoint), request, evidenceId, request);
      if (Number(updated.changes) !== 1) return false;
      if (attempt) {
        this.database.prepare(`
          INSERT INTO daleel_send_attempt (request, challenge, key_hex, envelope_sha256, canary_approval_event_id) VALUES (?, ?, ?, ?, ?)
        `).run(request, JSON.stringify(attempt.challenge), attempt.keyHex, attempt.envelopeSha256, attempt.canaryApprovalEventId ?? null);
      }
      return true;
    });
  }

  recordDelivery(request: string, evidenceId: string, receiptId: string, verifiedReceipt?: string): boolean {
    return this.write(() => {
      const result = this.database.prepare(`
        UPDATE daleel_delivery SET status = 'delivered', receipt_id = ?
        WHERE request = ? AND evidence_id = ? AND status = 'pending'
      `).run(receiptId, request, evidenceId);
      if (Number(result.changes) !== 1) return false;
      if (verifiedReceipt !== undefined) {
        const proof = this.database.prepare('UPDATE daleel_send_attempt SET verified_receipt = ? WHERE request = ?')
          .run(verifiedReceipt, request);
        if (Number(proof.changes) !== 1) throw new Error('A signed receipt requires an original send attempt');
      }
      return true;
    });
  }

  close(): void {
    this.database.close();
  }
}
