import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { ConcordiumTestnetReader, TESTNET_CHAIN_ID, verifySupplierReceipt } from '@malawadd/daleel';

const path = process.argv[2] ?? new URL('../docs/operations-provider-worker-evidence.json', import.meta.url);
const evidence = JSON.parse(await readFile(path, 'utf8'));
const { tokenId, keyHex, challenge, enrollmentCheckpoint, deliveryCheckpoint } = evidence;
assert.equal(evidence.chainId, TESTNET_CHAIN_ID);
assert.equal(challenge.chainId, TESTNET_CHAIN_ID);
assert.equal(challenge.tokenId, tokenId);
assert.equal(challenge.owner, evidence.owner);
assert.equal(challenge.custodyEpoch, `enrollment:${enrollmentCheckpoint.hash}`);
assert.equal(challenge.bindingRevision, challenge.custodyEpoch);
assert(challenge.expiresAt > deliveryCheckpoint.timeMs);
const receipt = await verifySupplierReceipt(evidence.signedReceipt, challenge, evidence.envelopeSha256, keyHex);
assert.equal(receipt.receiptId, evidence.receiptId);

const reader = new ConcordiumTestnetReader();
const enrollment = await reader.read(tokenId, undefined, enrollmentCheckpoint);
const delivery = await reader.read(tokenId, enrollmentCheckpoint, deliveryCheckpoint);
for (const point of [enrollment, delivery]) {
  assert(point.active);
  assert.equal(point.owner, evidence.owner);
  assert.equal(point.keyHex, keyHex);
}
assert.deepEqual(delivery.events, []);
console.log(`Agent ${tokenId}: signed receipt verified with the finalized runtime key at block ${delivery.checkpoint.height}.`);
