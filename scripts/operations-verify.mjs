import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { ConcordiumTestnetReader, TESTNET_CHAIN_ID } from '@malawadd/daleel';

const path = process.argv[2] ?? new URL('../docs/operations-testnet-evidence.json', import.meta.url);
const evidence = JSON.parse(await readFile(path, 'utf8'));
assert.equal(evidence.chainId, TESTNET_CHAIN_ID);
const reader = new ConcordiumTestnetReader();
const point = evidence.chainCheckpoints;
const initial = await reader.read(evidence.tokenId, undefined, point.initial);
const transfer = await reader.read(evidence.tokenId, point.initial, point.transfer);
const successor = await reader.read(evidence.tokenId, point.transfer, point.successor);
const approval = await reader.read(evidence.tokenId, point.successor, evidence.successorApproval.checkpoint);
assert.equal(initial.owner, evidence.supplierExecutions[0].owner);
assert.ok(initial.active && initial.keyHex);
assert.equal(transfer.owner, approval.owner);
assert.equal(transfer.keyHex, null);
assert.ok(transfer.events.some(({ kind, id }) => kind === 'transfer' && id === evidence.successorApproval.custodyEpoch));
assert.ok(successor.events.some(({ kind, id }) => kind === 'reference' && id === evidence.successorApproval.bindingRevision));
assert.equal(approval.owner, evidence.successorApproval.owner);
assert.equal(successor.keyHex, evidence.successorApproval.keyHex);
assert.equal(approval.keyHex, successor.keyHex);

for (const entry of evidence.delivered) {
  const supplier = evidence.supplierExecutions.find(({ requestId }) => requestId === entry.requestId);
  assert.ok(supplier);
  const authority = await reader.read(evidence.tokenId, undefined, entry.result.checkpoint);
  assert.equal(authority.owner, supplier.owner);
  assert.ok(authority.active && authority.keyHex);
  assert.equal(entry.result.receiptId, supplier.receiptId);
}

if (evidence.historicalReconciliation) {
  const recovered = evidence.delivered.find(({ requestId }) => requestId === 'original-lost-reply');
  const execution = evidence.supplierExecutions.filter(({ requestId }) => requestId === recovered?.requestId);
  assert.equal(recovered?.result.receiptSource, 'supplier_signature');
  assert.equal(execution.length, 1);
  assert.equal(execution[0].owner, initial.owner);
  assert(BigInt(recovered.result.checkpoint.height) < BigInt(point.transfer.height));
  assert.deepEqual(evidence.historicalReconciliation, { statusBeforeImport: 'uncertain', verifiedAfterSuccessorBinding: true, sentAgain: false });
}

if (evidence.endpointHandover) {
  const { distinctHttpsRecipients, originalEndpointStoppedBeforeApproval, approvalSentJobs, approvingOperatorDeniedRelease,
    originalExecutionCount, successorExecutionCount } = evidence.endpointHandover;
  assert.equal(distinctHttpsRecipients, true);
  assert.equal(originalEndpointStoppedBeforeApproval, true);
  assert.equal(approvalSentJobs, false);
  assert.equal(approvingOperatorDeniedRelease, true);
  assert.equal(originalExecutionCount, evidence.supplierExecutions.filter(({ owner }) => owner === initial.owner).length);
  assert.equal(successorExecutionCount, 1);
  assert.equal(evidence.supplierExecutions.filter(({ owner }) => owner === approval.owner).length, successorExecutionCount);
  assert.equal(evidence.deferredStatus, 'held');
  assert.equal(evidence.supplierExecutions.at(-1).requestId, 'held-priority');
}

console.log(`Agent ${evidence.tokenId}: confirmed transfer, cleared binding, successor key and the finalized authority at each recorded receipt.`);
