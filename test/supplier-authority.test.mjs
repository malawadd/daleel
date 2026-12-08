import assert from 'node:assert/strict';
import test from 'node:test';
import { SqliteGateStore, createRegistrySupplierAuthority } from '../dist/index.js';

test('supplier scope covers both ledger revisions and requires a verified current reference', async () => {
  const now = Date.now();
  const keyHex = 'ab'.repeat(32);
  const checkpoint = (height) => ({ height: String(height), hash: String(height).padStart(64, '0'), timeMs: now });
  const before = { checkpoint: checkpoint(1), owner: 'owner-a', active: true, keyHex, events: [] };
  const later = {
    ...before, checkpoint: checkpoint(2),
    events: [
      { id: 'to-b:0', kind: 'transfer', from: 'owner-a', to: 'owner-b' },
      { id: 'back-to-a:0', kind: 'transfer', from: 'owner-b', to: 'owner-a' },
      { id: 'new-rebind:0', kind: 'reference', keyHex },
    ],
  };
  let current = before;
  const chain = { async read(_tokenId, after, until) {
    if (until) return before;
    return { ...current, events: after.hash === current.checkpoint.hash ? [] : current.events };
  } };
  const store = new SqliteGateStore(':memory:');
  const route = { tokenId: '1', chainId: 'ccd:testnet', routeId: 'support', action: 'triage', origin: 'https://example.com',
    expiresAt: now + 30_000, enrollment: { checkpoint: before.checkpoint, owner: before.owner, keyHex } };
  const supplier = createRegistrySupplierAuthority({ chain, store, route, tenantIds: ['customer'] });
  const original = { tenantId: 'customer', requestId: 'request', tokenId: route.tokenId, chainId: route.chainId,
    routeId: route.routeId, action: route.action, origin: route.origin, owner: before.owner,
    custodyEpoch: `enrollment:${before.checkpoint.hash}`, bindingRevision: `enrollment:${before.checkpoint.hash}` };
  try {
    assert.equal(await supplier.authorize(original, keyHex), true);
    current = later;
    assert.equal(await supplier.authorize(original, keyHex), false);
    const after = { ...original, custodyEpoch: 'back-to-a:0', bindingRevision: 'new-rebind:0' };
    assert.equal(await supplier.authorize(after, keyHex), true);
    current = { ...later, checkpoint: checkpoint(3), keyHex: null, events: [] };
    assert.equal(await supplier.authorize(after, keyHex), false);
  } finally {
    store.close();
  }
});
