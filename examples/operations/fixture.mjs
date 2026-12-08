import { createPrivateKey, generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRegistrySupplierAuthority, createSupplierHandler, SqliteGateStore, SqliteSupplierStore } from '@malawadd/daleel';
import { signingPublicKeyHex } from '../../dist/protocol.js';

const chainId = 'ccd:fixture';
const tokenId = '42';
const action = 'classify-ticket';
const stages = ['original', 'transferred', 'rebound'];

function initialize(database) {
  database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS fixture_state (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      stage INTEGER NOT NULL CHECK(stage IN (0, 1, 2)),
      supplier_port INTEGER,
      opened_at INTEGER NOT NULL,
      keys TEXT NOT NULL,
      supplier_token TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS fixture_executions (
      tenant_id TEXT NOT NULL, route_id TEXT NOT NULL, request_id TEXT NOT NULL,
      action TEXT NOT NULL, operator TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY(tenant_id, route_id, request_id)
    ) STRICT;
  `);
  const read = database.prepare('SELECT * FROM fixture_state WHERE id = 1');
  const existing = read.get();
  if (existing) return existing;
  const signingKeys = ['original', 'successor'].map((role) => ({
    owner: `fixture-${role}-operator`, privateJwk: generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' }),
  }));
  database.prepare(`
    INSERT INTO fixture_state(id,stage,opened_at,keys,supplier_token) VALUES (1,0,?,?,?)
    ON CONFLICT(id) DO NOTHING
  `).run(Date.now() - 3_000, JSON.stringify(signingKeys), randomBytes(24).toString('base64url'));
  return read.get();
}

function sameCheckpoint(first, second) {
  return first.hash === second.hash && first.height === second.height && first.timeMs === second.timeMs;
}

/** Local fictional ledger and supplier. They exercise the real proof and encrypted job transports. */
export async function startOperationsFixture({ directory, supplierPort = 0, tenantId }) {
  const dbPath = join(directory, 'fixture.sqlite');
  appendFileSync(dbPath, '', { mode: 0o600 });
  const database = new DatabaseSync(dbPath);
  let server;
  let supplierStore;
  let authorityStore;
  const close = async () => {
    try {
      if (server?.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    } finally {
      supplierStore?.close();
      authorityStore?.close();
      database.close();
    }
  };

  try {
    const row = initialize(database);
    const [original, successor] = JSON.parse(row.keys).map(({ owner, privateJwk }) => {
      const key = createPrivateKey({ key: privateJwk, format: 'jwk' });
      return { owner, key, keyHex: signingPublicKeyHex(key) };
    });
    const checkpoint = (height) => ({
      height: String(height), hash: height.toString(16).padStart(64, '0'), timeMs: row.opened_at + height * 1_000,
    });
    const timeline = [
      { checkpoint: checkpoint(1), owner: original.owner, active: true, keyHex: original.keyHex, events: [] },
      { checkpoint: checkpoint(2), owner: successor.owner, active: true, keyHex: null,
        events: [{ kind: 'transfer', id: 'fixture:2:transfer', from: original.owner, to: successor.owner }] },
      { checkpoint: checkpoint(3), owner: successor.owner, active: true, keyHex: successor.keyHex,
        events: [{ kind: 'reference', id: 'fixture:3:reference', keyHex: successor.keyHex }] },
    ];
    const readStage = database.prepare('SELECT stage FROM fixture_state WHERE id = 1');
    const currentStage = () => readStage.get().stage;
    const chain = {
      chainId,
      async read(id, after, until) {
        if (id !== tokenId) throw new Error('Unknown local fixture token');
        const current = currentStage();
        const end = until ? timeline.findIndex(({ checkpoint }) => sameCheckpoint(until, checkpoint)) : current;
        const start = after ? timeline.findIndex(({ checkpoint }) => sameCheckpoint(after, checkpoint)) : end;
        if (start < 0 || end < start || end > current) throw new Error('Unknown local fixture checkpoint');
        return structuredClone({ ...timeline[end], events: timeline.slice(start + 1, end + 1).flatMap(({ events }) => events) });
      },
    };

    if (row.supplier_port !== null && supplierPort !== 0 && row.supplier_port !== supplierPort) {
      throw new Error('A persisted fixture must restart on its original supplier port. Use a fresh data directory for a different port.');
    }
    // With port zero a fresh fixture is isolated from other sessions. Reuse the selected port across restarts.
    let handle;
    server = createServer({ requestTimeout: 15_000, headersTimeout: 5_000 }, (request, response) => {
      if (handle) handle(request, response);
      else response.writeHead(503).end();
    });
    server.listen(row.supplier_port ?? supplierPort, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address();
    if (row.supplier_port === null && !database.prepare('UPDATE fixture_state SET supplier_port = ? WHERE id = 1 AND supplier_port IS NULL').run(port).changes) {
      throw new Error('This fixture workspace was opened by another process');
    }
    const origin = `http://127.0.0.1:${port}`;
    const policy = {
      origin, chainId, tokenId, routeId: 'support-triage', action,
      enrollment: { checkpoint: timeline[0].checkpoint, owner: original.owner, keyHex: original.keyHex },
      expiresAt: row.opened_at + 365 * 24 * 60 * 60 * 1_000,
    };
    const offer = { name: 'Support triage', policy, supplierToken: row.supplier_token };
    database.exec('PRAGMA wal_checkpoint(PASSIVE);');
    // Store evidence of actual job execution only. The fixture deliberately discards job bodies.
    supplierStore = new SqliteSupplierStore(join(directory, 'fixture-receipts.sqlite'));
    authorityStore = new SqliteGateStore(join(directory, 'fixture-authority.sqlite'));
    const execute = database.prepare('INSERT INTO fixture_executions VALUES (?,?,?,?,?,?)');
    const lookupExecutions = database.prepare(`
      SELECT tenant_id AS tenantId, route_id AS routeId, request_id AS requestId,
        action, operator, at FROM fixture_executions ORDER BY at, request_id LIMIT 500
    `);
    const authorities = new Map();
    handle = createSupplierHandler({
      origin, allowLoopbackHttp: true, accessToken: row.supplier_token, store: supplierStore,
      getSigningKey: ({ owner }) => owner === successor.owner ? successor.key : original.key,
      async authorize(context, keyHex) {
        if (context.tenantId !== tenantId || context.action !== action) return false;
        let authority = authorities.get(context.routeId);
        if (!authority) {
          if (authorities.size >= 100) return false;
          authority = createRegistrySupplierAuthority({
            chain, store: authorityStore, route: { ...policy, routeId: context.routeId },
            tenantIds: [tenantId], maxCheckpointAgeMs: Number.MAX_SAFE_INTEGER,
          });
          authorities.set(context.routeId, authority);
        }
        return authority.authorize(context, keyHex);
      },
      executeJob(context) {
        execute.run(context.tenantId, context.routeId, context.requestId, context.action, context.owner, Date.now());
      },
    });

    return {
      chain, origin, offer,
      stage: () => stages[currentStage()],
      async advance() {
        const at = currentStage();
        if (at === stages.length - 1) throw new Error('The fixture handover has already finished');
        const changed = database.prepare('UPDATE fixture_state SET stage = ? WHERE id = 1 AND stage = ?').run(at + 1, at).changes;
        if (!changed) throw new Error('The fixture stage changed. Refresh before advancing again.');
      },
      receipts: () => lookupExecutions.all().map((request) => ({
        ...request, result: supplierStore.status(request),
      })),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
