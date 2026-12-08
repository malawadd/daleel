# Back up and recover Daleel Operations

Daleel keeps queue records, reviews, and the evidence signing salt in `operations.sqlite`. Finalized authority cursors and delivery fences live in `authorization.sqlite`. Back up and restore the two ledgers together. This procedure applies to the Testnet Operations deployment. The local practice fixture uses a separate supplier identity and state.

Use a current patched Node.js 24 LTS release for deployed Operations. Node.js 24.15.0 includes the SQLite 3.51.3 fix for a rare write-ahead log corruption bug. Run the recovery commands from a built Daleel checkout. [Node.js 24.15.0 release](https://nodejs.org/en/blog/release/v24.15.0/) · [SQLite write-ahead logging](https://sqlite.org/wal.html)

## Create an offline backup

1. Stop the Operations service and let in-flight requests finish. The backup command and service take the same exclusive local SQLite lock. A second process fails while another process holds it. The OS releases that lock when the process exits. Keep the deployment on a local filesystem with SQLite locking support.
2. Provide the original storage key through `DALEEL_OPERATIONS_STORAGE_KEY_FILE` or `DALEEL_OPERATIONS_STORAGE_KEY`. The file contains the same 64 hexadecimal characters accepted by the inline setting. Provide one source. Keep the key and the backup bundle under separate recovery access controls.
3. Create the bundle in a new directory whose parent already exists.

```powershell
npm run build
node --env-file=.daleel-private/operations.env scripts/operations-state.mjs backup --directory .daleel-private/operations-testnet --out .daleel-private/recovery-2026-12-08
```

The bundle contains two SQLite snapshots and a manifest with the Testnet profile, tenant, deployment identity, creation time, and a digest for each database. Daleel authenticates the manifest with a separate key derived from the original storage key. The bundle carries encrypted supplier credentials and queue fields from SQLite, alongside unencrypted operational metadata. The bundle excludes the storage key, operator token, intake credential file, and environment configuration. Protect the bundle as customer data. The SQLite backup API reads committed WAL changes. Copying only the live database filenames can lose those changes. [SQLite backup API](https://sqlite.org/backup.html) · [Node.js SQLite backup](https://nodejs.org/api/sqlite.html#sqlitebackupsource-db-path-options)

## Restore and reconcile

1. Keep the failed deployment offline. Restore to a new directory to preserve the source and any recovery evidence. Provide the same storage key used for the backup.

```powershell
node --env-file=.daleel-private/operations.env scripts/operations-state.mjs restore --bundle .daleel-private/recovery-2026-12-08 --directory .daleel-private/operations-restored
```

2. Start the restored directory with the matching profile and tenant and the deployment's operator and intake configuration. Restored routes are paused and the existing evidence-signing fingerprint stays the same. The original and restored deployment share an identity. Run only the restored copy after failover.

```powershell
node --env-file=.daleel-private/operations.env scripts/operations.mjs --profile testnet --directory .daleel-private/operations-restored
```

3. Reconcile source events and supplier receipts for the interval after the backup was created. Intake accepted after that point may need to be replayed with its original stable request ID. Confirm the receiver’s records before resolving a dispatch whose outcome is uncertain. Refresh finalized authority and review each route before resuming it. A local pause blocks delivery while still allowing route intake.

Daleel verifies the manifest authentication, individual file digests, pair identity, expected database schema, SQLite integrity, and original storage key before publishing the restored directory. A corrupted, incomplete, or mismatched bundle fails the restore. A backup captures local state at its creation time. Effects already executed by an external supplier remain in the supplier's system.

## Upgrade an existing Operations directory

The first start with this version writes a shared deployment identity into both legacy SQLite files. Stop earlier service processes before this upgrade. A legacy version has no shared identity marker, so use the original pair of files from the same deployment. Daleel checks the schema, SQLite integrity, profile, tenant, and storage key before adopting a legacy pair. An initialized directory that is missing a ledger or has a mismatched pair fails startup before the listener opens.

For a recovery rehearsal, use a snapshot from a separate Testnet deployment. Check that the restored console shows every route paused, existing receipts stay visible, and a known request retains its deduplication record.
