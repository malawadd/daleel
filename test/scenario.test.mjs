import assert from 'node:assert/strict';
import test from 'node:test';
import { createFixtureScenario } from '../examples/demo/scenario.mjs';

test('the runnable two-customer scenario verifies receipts and stops enqueuing private payloads after transfer', async () => {
  const demo = await createFixtureScenario();
  const statuses = (snapshot) => snapshot.customers.map(({ result }) => result.status);
  try {
    assert.equal(demo.snapshot().mode, 'fixture');
    const before = await demo.dispatch();
    assert.deepEqual(statuses(before), ['delivered', 'delivered']);
    assert.equal(before.supplierReceipts.length, 2);

    demo.move('transferred');
    const held = await demo.dispatch();
    assert.deepEqual(statuses(held), ['held', 'held']);
    assert.deepEqual(held.jobsLoaded, { 'customer-a': 1, 'customer-b': 1 });
    assert.equal(held.supplierReceipts.length, 2);

    demo.move('rebound');
    const resumed = await demo.dispatch();
    assert.deepEqual(statuses(resumed), ['delivered', 'held']);
    assert.equal(resumed.supplierReceipts.length, 3);
    assert.equal(resumed.supplierReceipts[2].tenantId, 'customer-a');
    assert.deepEqual((await demo.dispatch()).jobsLoaded, { 'customer-a': 2, 'customer-b': 1 });
    assert.equal(demo.reset().supplierReceipts.length, 0);
    assert.deepEqual(statuses(await demo.dispatch()), ['delivered', 'delivered']);
  } finally {
    await demo.close();
  }
});
