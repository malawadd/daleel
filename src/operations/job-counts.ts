import type { DatabaseSync } from 'node:sqlite';

const insertCount = `
  INSERT INTO ops_job_status_counts (route_id, status, job_count)
  VALUES (NEW.route_id, NEW.status, 1)
  ON CONFLICT (route_id, status) DO UPDATE SET job_count = job_count + 1;
`;

const removeCount = `
  UPDATE ops_job_status_counts SET job_count = job_count - 1
  WHERE route_id = OLD.route_id AND status = OLD.status AND job_count > 0;
  SELECT RAISE(ABORT, 'Operations job count is missing') WHERE changes() != 1;
`;

/** Call inside the store's startup write transaction before accepting requests. */
export function initializeJobCounts(database: DatabaseSync): void {
  const ready = database.prepare(`
    SELECT COUNT(*) AS count FROM sqlite_schema
    WHERE (type = 'table' AND name = 'ops_job_status_counts') OR
      (type = 'trigger' AND name IN ('ops_job_counts_insert', 'ops_job_counts_delete', 'ops_job_counts_update'))
  `).get();
  if (ready?.count === 4) return;

  database.exec(`
    CREATE TABLE IF NOT EXISTS ops_job_status_counts (
      route_id TEXT NOT NULL REFERENCES ops_routes(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK (status IN ('queued', 'held', 'dispatching', 'delivered', 'uncertain', 'closed')),
      job_count INTEGER NOT NULL CHECK (job_count >= 0),
      PRIMARY KEY (route_id, status)
    ) STRICT, WITHOUT ROWID;
    DELETE FROM ops_job_status_counts;
    INSERT INTO ops_job_status_counts (route_id, status, job_count)
      SELECT route_id, status, COUNT(*) FROM ops_jobs GROUP BY route_id, status;

    DROP TRIGGER IF EXISTS ops_job_counts_insert;
    DROP TRIGGER IF EXISTS ops_job_counts_delete;
    DROP TRIGGER IF EXISTS ops_job_counts_update;
    CREATE TRIGGER ops_job_counts_insert AFTER INSERT ON ops_jobs
      BEGIN ${insertCount} END;
    CREATE TRIGGER ops_job_counts_delete AFTER DELETE ON ops_jobs
      BEGIN ${removeCount} END;
    CREATE TRIGGER ops_job_counts_update AFTER UPDATE OF route_id, status ON ops_jobs
      WHEN OLD.route_id != NEW.route_id OR OLD.status != NEW.status
      BEGIN ${removeCount} ${insertCount} END;
  `);
}

export const allJobCountsSql = 'SELECT status, SUM(job_count) AS count FROM ops_job_status_counts GROUP BY status';
export const routeJobCountsSql = 'SELECT status, job_count AS count FROM ops_job_status_counts WHERE route_id = ?';

export const fleetJobCountsSql = `
  SELECT route.id AS route_id, counts.status, counts.job_count AS count,
    CASE WHEN counts.status IN ('queued', 'held', 'dispatching', 'uncertain') THEN (
      SELECT created_at FROM ops_jobs INDEXED BY ops_jobs_by_route_status_creation
      WHERE route_id = counts.route_id AND status = counts.status
      ORDER BY created_at ASC LIMIT 1
    ) END AS oldest_at
  FROM ops_routes AS route
  LEFT JOIN ops_job_status_counts AS counts ON counts.route_id = route.id AND counts.job_count > 0
  ORDER BY route.created_at, route.id
`;
