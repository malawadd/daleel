import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { DaleelGate, MemorySupplierStore, SqliteGateStore, createRegistrySupplierAuthority, createSupplierHandler, createSupplierTransport } from '@malawadd/daleel';
import { signingPublicKeyHex } from '../../dist/protocol.js';

export const routeId = 'support-triage';
export const action = 'classify-ticket';
export const buyerAccessToken = 'daleel-fixture-local-buyer';
export const stages = ['before', 'transferred', 'rebound'];
const customers = [
  { id: 'customer-a', name: 'Customer A', policy: 'Successor preapproved' },
  { id: 'customer-b', name: 'Customer B', policy: 'Manual review required' },
];

export async function createScenario({ mode, chain, tokenId, chainId, point, keys, advance, reset }) {
  const supplier = createServer();
  supplier.listen(0, '127.0.0.1');
  await once(supplier, 'listening');
  const origin = `http://127.0.0.1:${supplier.address().port}`;
  const operatorKeys = new Map(Object.values(keys).map((entry) => [entry.owner, entry.privateKey]));
  const secrets = new Map(['customer-a', 'customer-b', 'node-example', 'http-example'].map((tenant) => [tenant, randomBytes(24).toString('base64url')]));
  const supplierStore = new MemorySupplierStore();
  const observed = [];
  const loadCounts = { 'customer-a': 0, 'customer-b': 0 };
  const expiresAt = Date.now() + 24 * 60 * 60 * 1000;
  const policy = {
    origin, chainId, tokenId, routeId, action, expiresAt,
    enrollment: { checkpoint: point('before').checkpoint, owner: keys.outgoing.owner, keyHex: keys.outgoing.keyHex },
  };
  let stores = new Map();
  let gates = new Map();
  let authorityStore;
  let authority;
  const results = new Map();
  let stage = 'before';
  let heldRequestId;

  function configureGates() {
    for (const store of stores.values()) store.close();
    authorityStore?.close();
    authorityStore = new SqliteGateStore(':memory:');
    const maxCheckpointAgeMs = mode === 'testnet-live' ? 90_000 : Number.MAX_SAFE_INTEGER;
    authority = createRegistrySupplierAuthority({ chain, store: authorityStore, tenantIds: [...secrets.keys()], route: policy, maxCheckpointAgeMs });
    stores = new Map(['customer-a', 'customer-b', 'http-example'].map((tenant) => [tenant, new SqliteGateStore(':memory:')]));
    gates = new Map([...stores.entries()].map(([tenantId, store]) => [tenantId, new DaleelGate({
      tenantId, chain, store,
      maxCheckpointAgeMs,
      routes: [{
        policy: tenantId === 'customer-a' ? {
          ...policy, successor: { owner: keys.successor.owner, keyHex: keys.successor.keyHex, expiresAt },
        } : policy,
        transport: createSupplierTransport({ origin, accessToken: secrets.get(tenantId), allowLoopbackHttp: true }),
      }],
    })]));
  }

  supplier.on('request', createSupplierHandler({
    origin, allowLoopbackHttp: true, accessToken: (tenant) => secrets.get(tenant), store: supplierStore,
    getSigningKey: ({ owner }) => operatorKeys.get(owner),
    authorize: (context, keyHex) => authority.authorize(context, keyHex),
    executeJob(context, job) {
      if (job === null || typeof job !== 'object') throw new Error('Expected a synthetic job object');
      observed.push({ tenantId: context.tenantId, requestId: context.requestId, routeId, action });
    },
  }));
  configureGates();

  function snapshot() {
    const head = point(stage);
    return {
      mode, stage, tokenId, owner: head.owner, keyHex: head.keyHex,
      checkpoints: stages.flatMap((phase) => {
        const item = point(phase);
        return item ? [{ stage: phase, title: item.title, blockHash: item.checkpoint.hash, blockHeight: item.checkpoint.height,
          owner: item.owner, keyHex: item.keyHex, transactionUrl: item.transactionUrl }] : [];
      }),
      customers: customers.map((customer) => ({ ...customer, result: results.get(customer.id) })),
      supplierReceipts: observed.flatMap(({ tenantId, requestId, ...request }) => {
        const value = supplierStore.status({ tenantId, requestId, ...request });
        return value.status === 'completed' ? [{ tenantId, requestId, receiptId: value.receiptId }] : [];
      }),
      jobsLoaded: { ...loadCounts },
    };
  }

  async function dispatch() {
    // A retry after a hold uses the original id; a completed request still returns its existing receipt.
    const requestId = stage === 'before' ? randomUUID() : (heldRequestId ??= randomUUID());
    await Promise.all(customers.map(async ({ id }) => {
      const result = await gates.get(id).dispatch({ routeId, action, requestId }, () => {
        loadCounts[id]++;
        return { reference: `fictional-${id}`, title: 'A demo agent changed service ownership' };
      });
      results.set(id, result);
    }));
    return snapshot();
  }

  return {
    snapshot,
    chain,
    dispatch,
    move(next) {
      if (stages.indexOf(next) !== stages.indexOf(stage) + 1 || !point(next)) throw new Error('Unknown or unexpected next checkpoint');
      advance?.(next);
      stage = next;
      results.clear();
      return snapshot();
    },
    reset() {
      if (!reset) throw new Error('Live sessions cannot be reset');
      reset();
      stage = 'before';
      observed.length = 0;
      results.clear();
      loadCounts['customer-a'] = 0;
      loadCounts['customer-b'] = 0;
      heldRequestId = undefined;
      configureGates();
      return snapshot();
    },
    exampleConfig(buyerUrl) {
      if (mode !== 'fixture') throw new Error('Integration sample runs against the synthetic profile');
      return { tenantId: 'node-example', supplierAccessToken: secrets.get('node-example'), buyerAccessToken, buyerUrl, policy };
    },
    httpExampleGate: { dispatch: (...args) => gates.get('http-example').dispatch(...args) },
    close() {
      for (const store of stores.values()) store.close();
      authorityStore.close();
      supplier.closeAllConnections();
      return new Promise((resolve) => supplier.close(resolve));
    },
  };
}

export function createFixtureScenario() {
  const tokenId = '42';
  const keys = Object.fromEntries(['outgoing', 'successor'].map((role) => {
    const { privateKey } = generateKeyPairSync('ed25519');
    return [role, { owner: `demo-${role}`, privateKey, keyHex: signingPublicKeyHex(privateKey) }];
  }));
  const { outgoing, successor } = keys;
  const now = Date.now() - 3000;
  const checkpoint = (i) => ({ height: String(i), hash: i.toString(16).padStart(64, '0'), timeMs: now + 1000 * i });
  const timeline = [
    { title: 'Original operator', checkpoint: checkpoint(1), owner: outgoing.owner, active: true, keyHex: outgoing.keyHex, events: [] },
    { title: 'Transfer finalized', checkpoint: checkpoint(2), owner: successor.owner, active: true, keyHex: null,
      events: [{ kind: 'transfer', id: 'demo-transfer:0', from: outgoing.owner, to: successor.owner }] },
    { title: 'Successor key attached', checkpoint: checkpoint(3), owner: successor.owner, active: true, keyHex: successor.keyHex,
      events: [{ kind: 'reference', id: 'demo-rebind:0', keyHex: successor.keyHex }] },
  ];
  let selected = 0;
  const chain = {
    chainId: 'ccd:fixture',
    async read(id, after, until) {
      if (id !== tokenId) throw new Error('Unknown fixture token');
      const to = until ? timeline.findIndex(({ checkpoint }) => checkpoint.hash === until.hash) : selected;
      const from = after ? timeline.findIndex(({ checkpoint }) => checkpoint.hash === after.hash) : to;
      if (from === -1 || to === -1 || from > to || to > selected) throw new Error('Unknown fixture checkpoint');
      return { ...timeline[to], events: timeline.slice(from + 1, to + 1).flatMap(({ events }) => events) };
    },
  };
  return createScenario({
    mode: 'fixture', chain, tokenId, keys, chainId: 'ccd:fixture',
    point: (phase) => timeline[stages.indexOf(phase)], advance: (phase) => { selected = stages.indexOf(phase); },
    reset: () => { selected = 0; },
  });
}
