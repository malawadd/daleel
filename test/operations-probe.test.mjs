import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { TESTNET_CHAIN_ID } from '../dist/concordium.js';
import { verifySupplierRuntime } from '../dist/operations/probe.js';
import { createSupplierTransport, issueSupplierProof, PROOF_PATH, signingPublicKeyHex } from '../dist/protocol.js';
import { createSupplierHandler } from '../dist/supplier.js';
import { runSupplierProbe } from '../scripts/operations-probe.mjs';

const run = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/operations-probe.mjs', import.meta.url));
const tenantId = 'pilot-customer';
const supplierToken = 'supplier-fixture-token-keep-private';
const trustedOrigin = 'https://supplier.example';
const owner = 'fixture-outgoing';
const key = generateKeyPairSync('ed25519').privateKey;
const keyHex = signingPublicKeyHex(key);

function point(height, timeMs = Date.now() - 500) {
  return { height: `${height}`, hash: height.toString(16).padStart(64, '0'), timeMs };
}

function policyAt(initial, origin = trustedOrigin) {
  return {
    routeId: 'triage', action: 'classify-ticket', origin, tokenId: '42', chainId: TESTNET_CHAIN_ID,
    enrollment: { checkpoint: initial, owner, keyHex }, expiresAt: Date.now() + 90_000,
  };
}

function observation(policy, checkpoint = policy.enrollment.checkpoint, overrides = {}) {
  return {
    routeId: policy.routeId, status: 'ready', checkpoint, owner, keyHex,
    custodyEpoch: `enrollment:${policy.enrollment.checkpoint.hash}`, bindingRevision: `enrollment:${policy.enrollment.checkpoint.hash}`,
    ...overrides,
  };
}

function chainState(checkpoint, overrides = {}) {
  return { checkpoint, owner, active: true, keyHex, events: [], ...overrides };
}

async function withOffer(work) {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, 'daleel-offer-test-'));
  const offer = join(directory, 'private supplier offer.json');
  const policy = policyAt(point(100, Date.now() - 5_000));
  await writeFile(offer, JSON.stringify({ name: 'Private supplier label', policy, supplierToken }));
  try { await work({ offer, tenantId, trustedOrigin }, policy); }
  finally {
    assert.equal(dirname(resolve(directory)), root);
    await rm(directory, { recursive: true, force: true });
  }
}

test('runtime probe uses the real proof endpoint, sends metadata only, and accepts a separately reviewed candidate', async (t) => {
  let handler;
  const paths = [];
  const challenges = [];
  let executed = 0;
  const server = createServer((request, response) => {
    paths.push(request.url);
    handler(request, response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((done, reject) => server.close((error) => error ? reject(error) : done())));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const policy = policyAt(point(100), origin);
  handler = createSupplierHandler({
    origin, accessToken: supplierToken, allowLoopbackHttp: true, getSigningKey: () => key,
    authorize(challenge, provedKey) {
      challenges.push(challenge);
      return provedKey === keyHex && challenge.tenantId === tenantId && challenge.action === policy.action;
    },
    executeJob() { executed++; },
  });
  const observed = observation(policy, undefined, { status: 'held', reason: 'OWNER_CHANGED' });
  const confirmed = { ...observed, checkpoint: point(101, observed.checkpoint.timeMs + 1) };
  const snapshots = [observed, confirmed];
  const result = await verifySupplierRuntime({
    tenantId, policy, authority: async () => snapshots.shift(),
    transport: createSupplierTransport({ origin, accessToken: supplierToken, allowLoopbackHttp: true }),
  });
  assert.deepEqual(result.observed, observed);
  assert.deepEqual(result.confirmed, confirmed);
  assert.deepEqual(paths, [PROOF_PATH]);
  assert.equal(executed, 0);
  const [challenge] = challenges;
  assert.match(challenge.requestId, /^probe-[a-f0-9-]{36}$/);
  assert.equal(challenge.routeId, policy.routeId);
  assert.equal(challenge.expiresAt, result.proofExpiresAt);
  assert(!('payload' in challenge));
  assert(!('envelope' in challenge));
  assert(!JSON.stringify(result).includes(supplierToken));
});

test('runtime probe rejects the wrong signing key, a custody round trip, and a regressed checkpoint', async () => {
  const policy = policyAt(point(100));
  const observed = observation(policy);
  const foreign = generateKeyPairSync('ed25519').privateKey;
  await assert.rejects(verifySupplierRuntime({
    tenantId, policy, authority: async () => observed,
    transport: { async requestProof(challenge) { return (await issueSupplierProof(challenge, foreign)).proof; } },
  }), { code: 'SUPPLIER_PROOF_UNVERIFIED' });

  for (const later of [
    { ...observed, custodyEpoch: 'round-trip', bindingRevision: 'round-trip-rebind', checkpoint: point(101) },
    { ...observed, checkpoint: point(99) },
    { ...observed, checkpoint: { ...observed.checkpoint, hash: 'a'.repeat(64) } },
  ]) {
    let inspections = 0;
    await assert.rejects(verifySupplierRuntime({
      tenantId, policy, authority: async () => inspections++ === 0 ? observed : later,
      transport: { async requestProof(challenge) { return (await issueSupplierProof(challenge, key)).proof; } },
    }), { code: 'AUTHORITY_CHANGED' });
  }
});

test('runtime probe refuses expired policies, missing attached keys, and proofs past their short lifetime', async (t) => {
  const policy = policyAt(point(100));
  const observed = observation(policy);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await assert.rejects(verifySupplierRuntime({
    tenantId, policy: { ...policy, expiresAt: now }, authority: async () => assert.fail('must not inspect an expired route'),
    transport: { requestProof() { assert.fail('must not request a proof'); } },
  }), { code: 'POLICY_EXPIRED' });
  await assert.rejects(verifySupplierRuntime({
    tenantId, policy, authority: async () => ({ ...observed, keyHex: null }),
    transport: { requestProof() { assert.fail('must not request a proof'); } },
  }), { code: 'SUPPLIER_KEY_MISSING' });
  await assert.rejects(verifySupplierRuntime({
    tenantId, policy, authority: async () => observed,
    transport: { async requestProof(challenge) {
      const { proof } = await issueSupplierProof(challenge, key);
      now = challenge.expiresAt;
      return proof;
    } },
  }), { code: 'SUPPLIER_PROOF_UNVERIFIED' });
});

test('pre-enrollment CLI verifies the offer with historical and latest chain results while returning only the proof outcome', async () => {
  await withOffer(async (input, policy) => {
    const start = policy.enrollment.checkpoint;
    const current = point(102);
    const final = point(103, current.timeMs + 1);
    const reads = [];
    const chain = {
      chainId: TESTNET_CHAIN_ID,
      async read(tokenId, after, until) {
        assert.equal(tokenId, policy.tokenId);
        reads.push({ after, until });
        return chainState(until ?? (after.height === start.height ? current : final));
      },
    };
    let proof;
    const output = await runSupplierProbe(input, {
      chain,
      makeTransport(options) {
        assert.deepEqual(options, { origin: trustedOrigin, accessToken: supplierToken });
        return { async requestProof(challenge) {
          proof = (await issueSupplierProof(challenge, key)).proof;
          return proof;
        }, deliver() { assert.fail('must not deliver'); } };
      },
    });
    assert.deepEqual(reads, [{ after: undefined, until: start }, { after: start, until: undefined }, { after: current, until: undefined }]);
    assert.equal(output.status, 'ready');
    assert.equal(output.proof, 'verified');
    assert.deepEqual(output.checkpoint, final);
    assert.equal(output.tenantId, tenantId);
    assert.equal(output.routeId, policy.routeId);
    assert.equal(output.action, policy.action);
    for (const value of [supplierToken, proof, 'Private supplier label']) assert(!JSON.stringify(output).includes(value));
  });
});

test('pre-enrollment probe exposes catch-up without sending an old offer to a changed binding', async () => {
  await withOffer(async (input, policy) => {
    const start = policy.enrollment.checkpoint;
    const head = point(165);
    const stopped = point(132, head.timeMs - 1_000);
    const checked = [];
    const chain = {
      chainId: TESTNET_CHAIN_ID,
      async read(_token, after, until) {
        assert.equal(after, undefined);
        assert.deepEqual(until, start);
        return chainState(start);
      },
      async readIncremental(_token, after) {
        assert.deepEqual(after, start);
        return { snapshot: chainState(stopped), head };
      },
    };
    const makeTransport = () => ({ requestProof() { checked.push('proof'); assert.fail('must not contact supplier'); } });
    const catchingUp = await runSupplierProbe(input, { chain, makeTransport });
    assert.equal(catchingUp.status, 'held');
    assert.equal(catchingUp.reason, 'CHAIN_HISTORY_CATCHING_UP');
    assert.deepEqual(catchingUp.checkpoint, stopped);
    assert.deepEqual(catchingUp.historyTarget, head);

    const successor = 'different-operator';
    const successorHex = signingPublicKeyHex(generateKeyPairSync('ed25519').privateKey);
    chain.readIncremental = async () => ({
      head, snapshot: chainState(head, {
        owner: successor, keyHex: successorHex, events: [
          { kind: 'transfer', id: 'event-1', from: owner, to: successor },
          { kind: 'reference', id: 'event-2', keyHex: successorHex },
        ],
      }),
    });
    const changed = await runSupplierProbe(input, { chain, makeTransport });
    assert.equal(changed.status, 'held');
    assert.equal(changed.reason, 'OWNER_CHANGED');
    assert.equal(checked.length, 0);
  });
});

test('CLI startup errors enforce an exact trusted HTTPS origin and protect private offer content', async () => {
  await withOffer(async ({ offer }) => {
    const call = (origin) => run(process.execPath, ['--disable-warning=ExperimentalWarning', script,
      '--offer', offer, '--tenant', tenantId, '--trusted-origin', origin], { timeout: 10_000, windowsHide: true });
    for (const [origin, message] of [
      ['http://127.0.0.1', /literal HTTPS supplier origin/],
      [`https://${supplierToken}@supplier.example`, /literal HTTPS supplier origin/],
      ['https://supplier.example/redirect', /literal HTTPS supplier origin/],
      ['https://elsewhere.example', /differs from the trusted origin/],
    ]) {
      await assert.rejects(call(origin), (error) => {
        assert.equal(error.code, 1);
        assert.equal(error.stdout, '');
        assert.match(error.stderr, message);
        assert(!error.stderr.includes(supplierToken));
        return true;
      });
    }
    await writeFile(offer, supplierToken.repeat(700));
    await assert.rejects(call(trustedOrigin), (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /at most 16 KiB/);
      assert(!error.stderr.includes(supplierToken));
      return true;
    });
  });
});
