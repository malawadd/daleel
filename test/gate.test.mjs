import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DaleelGate } from '../dist/gate.js';
import { SqliteGateStore } from '../dist/store.js';
import { issueSupplierProof, openJob, signingPublicKeyHex } from '../dist/protocol.js';

const outgoing = generateKeyPairSync('ed25519').privateKey;
const successor = generateKeyPairSync('ed25519').privateKey;
const oldHex = signingPublicKeyHex(outgoing);
const newHex = signingPublicKeyHex(successor);
const oldOwner = 'operator-original';
const newOwner = 'operator-successor';
const timeMs = Date.now();
const checkpoint = (height) => ({ height: String(height), hash: height.toString(16).padStart(64, '0'), timeMs });
const initial = { checkpoint: checkpoint(10), owner: oldOwner, active: true, keyHex: oldHex, events: [] };
const firstTransfer = { kind: 'transfer', id: 'tx:1', from: oldOwner, to: newOwner };
const rebind = { kind: 'reference', id: 'tx:3', keyHex: newHex };
const turns = [
  initial,
  { checkpoint: checkpoint(11), owner: newOwner, active: true, keyHex: null,
    events: [firstTransfer, { kind: 'reference', id: 'tx:2', keyHex: null }] },
  { checkpoint: checkpoint(12), owner: newOwner, active: true, keyHex: newHex, events: [rebind] },
];

function harness({ steps = turns, store = new SqliteGateStore(':memory:'), policyChanges = {}, deliver, chainId } = {}) {
  let position = 0;
  let out = false;
  const receipts = [];
  const proofs = new Map();
  const chain = {
    chainId,
    async read(tokenId, after, until) {
      assert.equal(tokenId, '99');
      if (out && !until) throw new Error('Chain unavailable');
      const at = until ? steps.findIndex((step) => step.checkpoint.hash === until.hash) : position;
      if (at < 0) throw new Error('Unknown checkpoint');
      const prior = after ? steps.findIndex((step) => step.checkpoint.hash === after.hash) : at;
      if (prior < 0 || prior > at) throw new Error('Unknown or backwards checkpoint');
      return { ...steps[at], events: steps.slice(prior + 1, at + 1).flatMap((step) => step.events) };
    },
  };
  const transport = {
    async requestProof(challenge) {
      const { proof, recipientKey } = await issueSupplierProof(challenge, challenge.owner === oldOwner ? outgoing : successor);
      proofs.set(challenge.challengeId, recipientKey);
      return proof;
    },
    async deliver(challenge, sealed) {
      if (deliver) return deliver(challenge, sealed);
      const job = await openJob(sealed, challenge, proofs.get(challenge.challengeId));
      proofs.delete(challenge.challengeId);
      receipts.push({ tenant: challenge.tenantId, job });
      return { receiptId: `receipt-${receipts.length}` };
    },
  };
  const policy = {
    routeId: 'support', action: 'triage', origin: 'https://supplier.example', chainId: 'ccd:testnet', tokenId: '99',
    enrollment: { checkpoint: initial.checkpoint, owner: oldOwner, keyHex: oldHex },
    expiresAt: timeMs + 60_000, ...policyChanges,
  };
  const makeGate = (tenantId, approval) => new DaleelGate({ tenantId, chain, store, routes: [{
    policy: { ...policy, ...(approval === true ? { successor: { owner: newOwner, keyHex: newHex, expiresAt: timeMs + 60_000 } } : approval ? { successor: approval } : {}) },
    transport,
  }] });
  return { store, receipts, makeGate, move(next) { position = next; }, setOut(next) { out = next; } };
}

const request = (requestId) => ({ routeId: 'support', action: 'triage', requestId });

test('a route configured for a different blockchain than its reader is rejected', () => {
  const h = harness({ chainId: 'ccd:other-chain' });
  try {
    assert.throws(() => h.makeGate('customer-a', true), /same network/);
  } finally {
    h.store.close();
  }
});

test('two customer policies differ after finalized transfer and reattachment', async () => {
  const h = harness();
  const a = h.makeGate('customer-a', true);
  const b = h.makeGate('customer-b', false);
  let loaded = 0;
  const payload = () => { loaded++; return { testCase: 'fictional ticket' }; };
  assert.equal((await a.dispatch(request('initial'), payload)).status, 'delivered');
  assert.equal((await b.dispatch(request('initial'), payload)).status, 'delivered');
  h.move(1);
  assert.equal((await a.dispatch(request('after'), payload)).reason, 'REBIND_REQUIRED');
  assert.equal((await b.dispatch(request('after'), payload)).reason, 'OWNER_CHANGED');
  assert.equal(loaded, 2);
  h.move(2);
  assert.equal((await a.dispatch(request('after'), payload)).status, 'delivered');
  assert.equal((await b.dispatch(request('after'), payload)).reason, 'OWNER_CHANGED');
  assert.equal((await a.dispatch(request('next'), payload)).status, 'delivered');
  assert.deepEqual(h.receipts.map((row) => row.tenant), ['customer-a', 'customer-b', 'customer-a', 'customer-a']);
  assert.equal(loaded, 4);
  h.store.close();
});

test('a missed checkpoint replays the transfer while an A to B to A round-trip never revives approval', async () => {
  const h = harness({ steps: [...turns, {
    checkpoint: checkpoint(13), owner: oldOwner, active: true, keyHex: oldHex,
    events: [{ kind: 'transfer', id: 'tx:4', from: newOwner, to: oldOwner }, { kind: 'reference', id: 'tx:5', keyHex: oldHex }],
  }] });
  const gate = h.makeGate('customer-a', true);
  h.move(3);
  const result = await gate.dispatch(request('returned'), () => assert.fail('Held job body was loaded'));
  assert.equal(result.status, 'held');
  assert.equal(h.receipts.length, 0);
  h.store.close();
});

test('an old key rebound to the same owner requires explicit reenrollment', async () => {
  const h = harness({ steps: [initial, {
    checkpoint: checkpoint(11), owner: oldOwner, active: true, keyHex: oldHex,
    events: [{ kind: 'reference', id: 'tx:1', keyHex: null }, { kind: 'reference', id: 'tx:2', keyHex: oldHex }],
  }] });
  const gate = h.makeGate('customer-a', true);
  h.move(1);
  assert.equal((await gate.dispatch(request('same-owner'), () => assert.fail())).reason, 'BINDING_CHANGED');
  h.store.close();
});

test('a preapproved successor key change and expired successor permit hold the route', async () => {
  const changed = { ...turns[1], events: [{ kind: 'key', id: 'tx:0', keyHex: newHex }, ...turns[1].events] };
  const h = harness({ steps: [initial, changed, turns[2]] });
  const a = h.makeGate('changed-key', true);
  const b = h.makeGate('expired', { owner: newOwner, keyHex: newHex, expiresAt: timeMs + 1 });
  h.move(2);
  assert.equal((await a.dispatch(request('changed'), () => assert.fail())).status, 'held');
  assert.equal((await b.dispatch(request('expired'), () => assert.fail())).status, 'held');
  h.store.close();
});

test('a missing event and unavailable live chain both prevent body handling', async () => {
  const h = harness({ steps: [initial, { ...turns[2], events: [] }] });
  const gate = h.makeGate('customer-a', true);
  h.move(1);
  assert.equal((await gate.dispatch(request('missing'), () => assert.fail())).reason, 'CHAIN_HISTORY_UNVERIFIED');
  h.setOut(true);
  assert.equal((await gate.dispatch(request('offline'), () => assert.fail())).reason, 'CHAIN_STATE_UNAVAILABLE');
  h.store.close();
});

test('a finalized transfer while the app is materializing a body prevents the network send', async () => {
  const h = harness();
  const gate = h.makeGate('customer-a', true);
  const result = await gate.dispatch(request('slow-load'), () => {
    h.move(1);
    return { synthetic: true };
  });
  assert.equal(result.reason, 'REBIND_REQUIRED');
  assert.equal(h.receipts.length, 0);
  h.move(2);
  assert.equal((await gate.dispatch(request('slow-load'), () => null)).status, 'delivered');
  h.store.close();
});

test('idle synchronization persists held checkpoints without asking the supplier to handle jobs', async () => {
  const h = harness();
  const gate = h.makeGate('background-sync', true);
  assert.equal((await gate.synchronize())[0].status, 'ready');
  h.move(1);
  const [held] = await gate.synchronize();
  assert.equal(held.reason, 'REBIND_REQUIRED');
  assert.equal(held.checkpoint.hash, turns[1].checkpoint.hash);
  assert.equal(h.receipts.length, 0);
  h.move(2);
  assert.equal((await gate.synchronize())[0].status, 'ready');
  assert.equal(h.receipts.length, 0);
  h.store.close();
});

test('a cached receipt preserves the final checkpoint used for its initial send', async () => {
  const h = harness({ steps: [initial, { ...initial, checkpoint: checkpoint(11) }] });
  try {
    const gate = h.makeGate('customer-a', true);
    const first = await gate.dispatch(request('one-send'), () => {
      h.move(1);
      return { synthetic: true };
    });
    assert.equal(first.status, 'delivered');
    assert.deepEqual(first.checkpoint, checkpoint(11));
    assert.deepEqual(await gate.dispatch(request('one-send'), () => assert.fail('Already delivered')), first);
    assert.equal(h.receipts.length, 1);
  } finally {
    h.store.close();
  }
});

test('a delivery timeout becomes a durable uncertain result across restart', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'daleel-gate-test-'));
  const path = join(folder, 'gate.sqlite');
  let activeStore = new SqliteGateStore(path);
  try {
    let calls = 0;
    const h = harness({ steps: [initial, { ...initial, checkpoint: checkpoint(11) }], store: activeStore,
      deliver() { calls++; throw new Error('Connection ended'); } });
    const first = await h.makeGate('customer-a', true).dispatch(request('lost'), () => {
      h.move(1);
      return { demo: true };
    });
    assert.equal(first.status, 'uncertain');
    assert.deepEqual(first.checkpoint, checkpoint(11));
    activeStore.close();
    activeStore = new SqliteGateStore(path);
    const recovered = harness({ store: activeStore });
    const second = await recovered.makeGate('customer-a', true).dispatch(request('lost'), () => assert.fail());
    assert.equal(second.status, 'uncertain');
    assert.equal(second.evidenceId, first.evidenceId);
    assert.deepEqual(second, first);
    assert.equal(calls, 1);
  } finally {
    activeStore.close();
    await rm(folder, { recursive: true, force: true });
  }
});

test('concurrent duplicate application calls materialize the protected body once', async () => {
  const h = harness();
  const gate = h.makeGate('customer-a', true);
  let loads = 0;
  const work = () => { loads++; return { queue: 1 }; };
  const results = await Promise.all([gate.dispatch(request('duplicate'), work), gate.dispatch(request('duplicate'), work)]);
  assert.ok(results.some((result) => result.status === 'delivered'));
  assert.equal(loads, 1);
  assert.equal(h.receipts.length, 1);
  assert.equal((await gate.dispatch(request('duplicate'), () => assert.fail())).status, 'delivered');
  h.store.close();
});
