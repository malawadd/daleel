import { open } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { Held } from '../dist/authority.js';
import { ConcordiumTestnetReader, TESTNET_CHAIN_ID } from '../dist/concordium.js';
import { DaleelGate } from '../dist/gate.js';
import { SupplierRuntimeProbeError, verifySupplierRuntime } from '../dist/operations/probe.js';
import { createSupplierTransport, hasExactKeys, isAccessToken, isRecord, normalizeSupplierOrigin } from '../dist/protocol.js';
import { SqliteGateStore } from '../dist/store.js';

const usage = 'Usage: node scripts/operations-probe.mjs --offer FILE --tenant TENANT --trusted-origin HTTPS_ORIGIN';
const maxOfferBytes = 16 * 1024;
const identifier = /^[A-Za-z0-9._:-]{1,128}$/;

class ProbeInputError extends Error {}

async function readOffer(path) {
  try {
    const file = await open(path, 'r');
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size < 1 || stat.size > maxOfferBytes) throw new Error('Invalid offer size');
      const bytes = Buffer.alloc(maxOfferBytes + 1);
      let total = 0;
      while (total < bytes.length) {
        const { bytesRead } = await file.read(bytes, total, bytes.length - total, null);
        if (!bytesRead) break;
        total += bytesRead;
      }
      if (total > maxOfferBytes) throw new Error('Invalid offer size');
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, total)));
    } finally { await file.close(); }
  } catch {
    throw new ProbeInputError('Provide a readable UTF-8 offer JSON file of at most 16 KiB.');
  }
}

function literalHttpsOrigin(value) {
  try {
    if (typeof value === 'string' && normalizeSupplierOrigin(value) === value) return value;
  } catch {
    // Configuration errors should not echo private offer input.
  }
  throw new ProbeInputError('Use a literal HTTPS supplier origin with no path, query, fragment, or credentials.');
}

function validateOffer(offer, trustedOrigin) {
  if (!isRecord(offer) || !hasExactKeys(offer, ['name', 'policy', 'supplierToken']) ||
      typeof offer.name !== 'string' || !offer.name.trim() || offer.name.length > 100 || !isAccessToken(offer.supplierToken)) {
    throw new ProbeInputError('Use a private supplier connection offer generated for Daleel Operations.');
  }
  const { policy } = offer;
  if (!isRecord(policy) || !hasExactKeys(policy, ['routeId', 'action', 'origin', 'chainId', 'tokenId', 'enrollment', 'expiresAt']) ||
      policy.chainId !== TESTNET_CHAIN_ID || !['routeId', 'action', 'origin', 'tokenId'].every((key) => typeof policy[key] === 'string') ||
      !Number.isSafeInteger(policy.expiresAt) || !isRecord(policy.enrollment) ||
      !hasExactKeys(policy.enrollment, ['checkpoint', 'owner', 'keyHex']) ||
      !['owner', 'keyHex'].every((key) => typeof policy.enrollment[key] === 'string') ||
      !isRecord(policy.enrollment.checkpoint) || !hasExactKeys(policy.enrollment.checkpoint, ['height', 'hash', 'timeMs']) ||
      typeof policy.enrollment.checkpoint.height !== 'string' || typeof policy.enrollment.checkpoint.hash !== 'string') {
    throw new ProbeInputError('The offer must contain a pinned Concordium Testnet route and enrollment.');
  }
  if (literalHttpsOrigin(policy.origin) !== trustedOrigin) {
    throw new ProbeInputError('The supplier origin in the private offer differs from the trusted origin.');
  }
}

export async function runSupplierProbe({ offer: path, tenantId, trustedOrigin }, { chain, makeTransport = createSupplierTransport } = {}) {
  if (typeof tenantId !== 'string' || !identifier.test(tenantId)) throw new ProbeInputError('Provide the agreed Daleel tenant identifier.');
  if (typeof path !== 'string' || !path.trim()) throw new ProbeInputError(usage);
  const origin = literalHttpsOrigin(trustedOrigin);
  const offer = await readOffer(path);
  validateOffer(offer, origin);
  const { policy, supplierToken } = offer;
  const scope = {
    purpose: 'supplier-runtime', tenantId, routeId: policy.routeId, action: policy.action, origin,
    chainId: policy.chainId, tokenId: policy.tokenId,
  };
  const store = new SqliteGateStore(':memory:');
  try {
    let gate;
    let transport;
    try {
      transport = makeTransport({ origin, accessToken: supplierToken });
      gate = new DaleelGate({
        tenantId, chain: chain ?? new ConcordiumTestnetReader({ replayBatchBlocks: 32 }), store,
        requireReviewedSuccessor: true, routes: [{ policy, transport }],
      });
    } catch {
      throw new ProbeInputError('The offer contains an invalid route policy or enrollment checkpoint.');
    }

    let latest;
    try {
      const { confirmed, proofExpiresAt } = await verifySupplierRuntime({
        tenantId, policy, transport,
        async authority() {
          latest = await gate.inspect(policy.routeId);
          if (latest.status !== 'ready') throw new Held(latest.reason ?? 'OFFER_NOT_READY', latest.checkpoint);
          return latest;
        },
      });
      return { ...scope, status: 'ready', proof: 'verified', owner: confirmed.owner, keyHex: confirmed.keyHex,
        checkpoint: confirmed.checkpoint, proofExpiresAt };
    } catch (error) {
      if (error instanceof Held || error instanceof SupplierRuntimeProbeError) {
        const checkpoint = (error instanceof Held && error.checkpoint) || latest?.checkpoint;
        return { ...scope, status: 'held', proof: 'unverified', reason: error instanceof Held ? error.reason : error.code,
          ...(checkpoint && { checkpoint }), ...(error instanceof Held && error.target && { historyTarget: error.target }) };
      }
      throw error;
    }
  } finally { store.close(); }
}

if (import.meta.main) {
  try {
    let options;
    try {
      ({ values: options } = parseArgs({ options: {
        offer: { type: 'string' }, tenant: { type: 'string' }, 'trusted-origin': { type: 'string' }, help: { type: 'boolean' },
      } }));
    } catch { throw new ProbeInputError(usage); }
    if (options.help) console.log(usage);
    else {
      const report = await runSupplierProbe({ offer: options.offer, tenantId: options.tenant, trustedOrigin: options['trusted-origin'] });
      console.log(JSON.stringify(report, null, 2));
      if (report.status !== 'ready') process.exitCode = 1;
    }
  } catch (error) {
    console.error(error instanceof ProbeInputError ? error.message : 'Supplier readiness probe could not finish.');
    process.exitCode = 1;
  }
}
