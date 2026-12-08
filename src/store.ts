import { DatabaseSync } from 'node:sqlite';
import type { AuthorityState } from './policy.js';
import type { Checkpoint, DispatchResult } from './types.js';

export class SqliteGateStore {
  private readonly database: DatabaseSync;

  constructor(path: string) {
    this.database = new DatabaseSync(path);
    this.database.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS daleel_authority (
        policy TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS daleel_delivery (
        request TEXT PRIMARY KEY, evidence_id TEXT NOT NULL, checkpoint TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'delivered')), receipt_id TEXT
      ) STRICT;
    `);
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
    return Number(this.database.prepare(`
      UPDATE daleel_authority SET revision = revision + 1, state = ? WHERE policy = ? AND revision = ?
    `).run(serialized, policy, expectedRevision).changes) === 1;
  }

  getDelivery(request: string): DispatchResult | undefined {
    const row = this.database.prepare('SELECT * FROM daleel_delivery WHERE request = ?').get(request);
    if (!row) return undefined;
    const evidence = { evidenceId: String(row.evidence_id), checkpoint: JSON.parse(String(row.checkpoint)) as Checkpoint };
    return row.status === 'delivered'
      ? { ...evidence, status: 'delivered', receiptId: String(row.receipt_id) }
      : { ...evidence, status: 'uncertain', reason: 'DELIVERY_RECONCILIATION_REQUIRED' };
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

  recordSendAttempt(request: string, evidenceId: string, checkpoint: Checkpoint): boolean {
    return Number(this.database.prepare(`
      UPDATE daleel_delivery SET checkpoint = ?
      WHERE request = ? AND evidence_id = ? AND status = 'pending'
    `).run(JSON.stringify(checkpoint), request, evidenceId).changes) === 1;
  }

  recordDelivery(request: string, evidenceId: string, receiptId: string): boolean {
    return Number(this.database.prepare(`
      UPDATE daleel_delivery SET status = 'delivered', receipt_id = ?
      WHERE request = ? AND evidence_id = ? AND status = 'pending'
    `).run(receiptId, request, evidenceId).changes) === 1;
  }

  close(): void {
    this.database.close();
  }
}
