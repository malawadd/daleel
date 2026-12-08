import type { DatabaseSync } from 'node:sqlite';

/** A local hint that either this connection or another connection wrote to the database. */
export function prepareSqliteGeneration(database: DatabaseSync): () => string {
  const read = database.prepare('SELECT total_changes() AS local_changes, data_version FROM pragma_data_version');
  read.setReadBigInts(true);
  return () => {
    const row = read.get();
    if (typeof row?.local_changes !== 'bigint' || typeof row.data_version !== 'bigint') {
      throw new Error('SQLite change counters are unavailable.');
    }
    return `${row.local_changes}:${row.data_version}`;
  };
}
