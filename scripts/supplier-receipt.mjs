import { open, realpath, stat } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { hasExactKeys, isContextValue, isRecord } from '../dist/protocol.js';
import { MAX_SIGNED_SUPPLIER_RECEIPT_BYTES } from '../dist/types.js';

const usage = 'Usage: node scripts/supplier-receipt.mjs --database PATH --tenant TENANT --route ROUTE --action ACTION --request REQUEST --out FILE';
const receiptType = 'daleel-supplier-receipt+jws';
const envelopeHash = /^[a-f0-9]{64}$/;
const decoder = new TextDecoder('utf-8', { fatal: true });

class ExportError extends Error {}

function parse() {
  try {
    const { tokens, values } = parseArgs({ tokens: true, options: {
      database: { type: 'string' }, tenant: { type: 'string' }, route: { type: 'string' },
      action: { type: 'string' }, request: { type: 'string' }, out: { type: 'string' }, help: { type: 'boolean' },
    } });
    if (new Set(tokens.map((item) => item.name)).size !== tokens.length) throw new Error('Repeated option');
    if (values.help) return values;
    if (![values.database, values.out].every((value) => value?.trim() && !/[\u0000-\u001f\u007f]/.test(value)) ||
        ![values.tenant, values.route, values.action, values.request].every(isContextValue)) {
      throw new Error('Invalid option');
    }
    return values;
  } catch {
    throw new ExportError(usage);
  }
}

async function fileExists(path) {
  try { return (await stat(path)).isFile(); }
  catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function readRow(database, { tenant, route, action, request }) {
  const hasArchive = database.prepare("SELECT 1 FROM pragma_table_info('supplier_requests') WHERE name = 'signed_receipt'").get();
  if (!hasArchive) return undefined;
  return database.prepare(`
    SELECT receipt_id AS receiptId, challenge_id AS challengeId, envelope_sha256 AS envelopeSha256,
      CASE WHEN length(CAST(signed_receipt AS BLOB)) <= ? THEN signed_receipt END AS signedReceipt
    FROM supplier_requests
    WHERE tenant_id = ? AND route_id = ? AND action = ? AND request_id = ?
      AND receipt_id IS NOT NULL AND signed_receipt IS NOT NULL
  `).get(MAX_SIGNED_SUPPLIER_RECEIPT_BYTES, tenant, route, action, request);
}

async function readArchive(options) {
  try {
    const path = await realpath(options.database);
    if (!await fileExists(path)) throw new ExportError('Use an existing supplier database file.');
    const wal = `${path}-wal`;
    const hasWal = await fileExists(wal);
    if (hasWal && !await fileExists(`${path}-shm`)) {
      throw new ExportError('The supplier database has a WAL without its shared state. Use a consistent backup or close the supplier cleanly first.');
    }

    // Immutable access keeps SQLite from creating journal sidecars for a closed WAL database.
    const snapshot = pathToFileURL(path);
    snapshot.searchParams.set('immutable', '1');
    const database = new DatabaseSync(hasWal ? path : snapshot, { readOnly: true, timeout: 3000 });
    let found;
    try { found = readRow(database, options); }
    finally { database.close(); }
    if (!hasWal && await fileExists(wal)) throw new ExportError('The supplier database changed while opening it. Retry the export.');
    return found;
  } catch (error) {
    if (error instanceof ExportError) throw error;
    if (error.code === 'ENOENT') throw new ExportError('Use an existing supplier database file.');
    throw new ExportError('Could not read the supplier database.');
  }
}

function portableReceipt(row, { tenant, route, action, request }) {
  if (!row) throw new ExportError('No signed supplier receipt is archived for that request.');
  try {
    const { signedReceipt } = row;
    if (typeof signedReceipt !== 'string' || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{86}$/.test(signedReceipt)) {
      throw new Error('Invalid compact receipt');
    }
    const [header, payload] = signedReceipt.split('.').map((part) => {
      const bytes = Buffer.from(part, 'base64url');
      if (bytes.toString('base64url') !== part) throw new Error('Invalid receipt encoding');
      return bytes;
    });
    const protectedHeader = JSON.parse(decoder.decode(header));
    const receipt = JSON.parse(decoder.decode(payload));
    if (!isRecord(protectedHeader) || !hasExactKeys(protectedHeader, ['alg', 'typ']) ||
        protectedHeader.alg !== 'Ed25519' || protectedHeader.typ !== receiptType ||
        !isRecord(receipt) || !hasExactKeys(receipt, ['version', 'challenge', 'envelopeSha256', 'receiptId']) ||
        receipt.version !== 1 || !isContextValue(receipt.receiptId) || receipt.receiptId !== row.receiptId ||
        typeof receipt.envelopeSha256 !== 'string' || !envelopeHash.test(receipt.envelopeSha256) || receipt.envelopeSha256 !== row.envelopeSha256 ||
        !isRecord(receipt.challenge) || !isContextValue(receipt.challenge.challengeId) || receipt.challenge.challengeId !== row.challengeId ||
        receipt.challenge.tenantId !== tenant || receipt.challenge.routeId !== route ||
        receipt.challenge.action !== action || receipt.challenge.requestId !== request) {
      throw new Error('Invalid receipt scope');
    }
    return signedReceipt;
  } catch {
    throw new ExportError('The archived supplier receipt is malformed.');
  }
}

async function saveReceipt(path, receipt) {
  try {
    const file = await open(path, 'wx', 0o600);
    try {
      await file.writeFile(`${receipt}\n`, 'ascii');
      await file.sync();
    } finally { await file.close(); }
  } catch (error) {
    if (error.code === 'EEXIST') throw new ExportError('The output file already exists. Choose a new file.');
    throw new ExportError('Could not save the supplier receipt to the output file.');
  }
}

try {
  const options = parse();
  if (options.help) console.log(usage);
  else {
    const receipt = portableReceipt(await readArchive(options), options);
    await saveReceipt(options.out, receipt);
    console.log('Archived supplier receipt saved.');
  }
} catch (error) {
  console.error(error instanceof ExportError ? error.message : 'Supplier receipt export failed.');
  process.exitCode = 1;
}
