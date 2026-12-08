import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { ConcordiumTestnetReader, TESTNET_CHAIN_ID } from '../dist/concordium.js';

const evidencePath = process.argv[2] ?? new URL('../docs/testnet-evidence.json', import.meta.url);
const captured = JSON.parse(await readFile(evidencePath, 'utf8'));
const source = captured.testnet ?? captured;
assert.equal(source.chainId, TESTNET_CHAIN_ID);
const reader = new ConcordiumTestnetReader();

const before = await reader.read(source.tokenId, undefined, source.before);
assert.equal(before.owner, source.operators.outgoing.owner);
assert.equal(before.keyHex, source.operators.outgoing.keyHex);
assert.equal(before.active, true);

const transfer = await reader.read(source.tokenId, source.before, source.transferred);
assert.equal(transfer.owner, source.operators.successor.owner);
assert.equal(transfer.keyHex, null);
assert.deepEqual(transfer.events.filter(({ kind }) => kind === 'transfer' || kind === 'reference').map(({ id: _, ...event }) => event), [
  { kind: 'transfer', from: source.operators.outgoing.owner, to: source.operators.successor.owner },
  { kind: 'reference', keyHex: null },
]);

const rebound = await reader.read(source.tokenId, source.transferred, source.rebound);
assert.equal(rebound.owner, source.operators.successor.owner);
assert.equal(rebound.keyHex, source.operators.successor.keyHex);
assert.deepEqual(rebound.events.filter(({ kind }) => kind === 'reference').map(({ id: _, ...event }) => event), [
  { kind: 'reference', keyHex: source.operators.successor.keyHex },
]);

await assert.rejects(reader.read(source.tokenId, source.before, { ...source.transferred, timeMs: source.transferred.timeMs + 1 }), /differs from the node/);
await assert.rejects(new ConcordiumTestnetReader({ maxHistoryBlocks: 1 }).read(source.tokenId, source.before, source.transferred), /outside the replay window/);
console.log(`Verified agent ${source.tokenId} in real finalized Testnet blocks ${before.checkpoint.height}, ${transfer.checkpoint.height} and ${rebound.checkpoint.height}.`);
