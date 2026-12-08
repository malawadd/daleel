import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BlockHash, ModuleReference } from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';
import { preflightConcordiumSupplier } from '../dist/concordium.js';
import { TESTNET_GENESIS, TESTNET_REGISTRY_MODULE } from '../dist/concordium/abi.js';

const mainnetGenesis = '9dd9ca4d19e9393877d2c44b70f89acbfc0883c2243e5eeaecc0d1cd0503f478';
const sampleBlock = BlockHash.fromHexString('1'.repeat(64));
const endpoint = (host) => ({ host: `${host}.example`, port: 20000 });

test('preflight validates the network, token ID and TLS endpoint input', async () => {
  await assert.rejects(preflightConcordiumSupplier({ tokenId: '5', network: 'devnet' }), /requires Concordium Mainnet or Testnet/);
  await assert.rejects(preflightConcordiumSupplier({ tokenId: 5123 }), /Invalid registry token ID/);
  await assert.rejects(preflightConcordiumSupplier({ tokenId: '05' }), /Invalid registry token ID/);
  await assert.rejects(preflightConcordiumSupplier({ tokenId: '18446744073709551616' }), RangeError);
  await assert.rejects(preflightConcordiumSupplier({ tokenId: '5', endpoint: { host: 'https://wrong.example', port: 20000 } }), /Invalid Concordium gRPC endpoint host/);
});

test('a node on the wrong network cannot supply any preflight state', async (t) => {
  const prototype = ConcordiumGRPCNodeClient.prototype;
  t.mock.method(prototype, 'getConsensusStatus', async () => ({ genesisBlock: BlockHash.fromHexString(TESTNET_GENESIS), lastFinalizedBlock: sampleBlock }));
  const getBlock = t.mock.method(prototype, 'getBlockInfo', async () => assert.fail('must check genesis first'));
  await assert.rejects(preflightConcordiumSupplier({ tokenId: '5123', endpoint: endpoint('wrong-network') }), /Unexpected Concordium network/);
  assert.equal(getBlock.mock.callCount(), 0);
});

test('an unfinalized Mainnet block cannot supply any preflight state', async (t) => {
  const prototype = ConcordiumGRPCNodeClient.prototype;
  t.mock.method(prototype, 'getConsensusStatus', async () => ({ genesisBlock: BlockHash.fromHexString(mainnetGenesis), lastFinalizedBlock: sampleBlock }));
  t.mock.method(prototype, 'getBlockInfo', async () => ({ finalized: false, blockHash: sampleBlock }));
  const getInstance = t.mock.method(prototype, 'getInstanceInfo', async () => assert.fail('must check finality first'));
  await assert.rejects(preflightConcordiumSupplier({ tokenId: '5123', endpoint: endpoint('unfinalized') }), /Concordium block is not finalized/);
  assert.equal(getInstance.mock.callCount(), 0);
});

test('preflight pins both network-specific registry instances and rejects a stale module', async (t) => {
  const prototype = ConcordiumGRPCNodeClient.prototype;
  const consensus = t.mock.method(prototype, 'getConsensusStatus', async () => ({
    genesisBlock: BlockHash.fromHexString(mainnetGenesis), lastFinalizedBlock: sampleBlock,
  }));
  t.mock.method(prototype, 'getBlockInfo', async () => ({ finalized: true, blockHash: sampleBlock, blockHeight: 1n }));
  const checked = [];
  t.mock.method(prototype, 'getInstanceInfo', async ({ index, subindex }, blockHash) => {
    checked.push({ index, subindex });
    assert.equal(BlockHash.toHexString(blockHash), BlockHash.toHexString(sampleBlock));
    return { sourceModule: ModuleReference.fromHexString(index === 10082n || index === 12802n ? TESTNET_REGISTRY_MODULE : 'a'.repeat(64)) };
  });
  t.mock.method(prototype, 'getEmbeddedSchema', async () => ({ buffer: new ArrayBuffer(0) }));
  const invoke = t.mock.method(prototype, 'invokeContract', async () => assert.fail('must check module pins first'));
  await assert.rejects(preflightConcordiumSupplier({ tokenId: '5123', endpoint: endpoint('mainnet-modules') }), /Unsupported CIS-8 module/);
  assert.deepEqual(checked.splice(0).sort((a, b) => Number(a.index - b.index)), [{ index: 10081n, subindex: 0n }, { index: 10082n, subindex: 0n }]);
  consensus.mock.mockImplementation(async () => ({ genesisBlock: BlockHash.fromHexString(TESTNET_GENESIS), lastFinalizedBlock: sampleBlock }));
  await assert.rejects(preflightConcordiumSupplier({ tokenId: '2006', network: 'testnet', endpoint: endpoint('testnet-modules') }), /Unsupported CIS-8 module/);
  assert.deepEqual(checked.sort((a, b) => Number(a.index - b.index)), [{ index: 12801n, subindex: 0n }, { index: 12802n, subindex: 0n }]);
  assert.equal(invoke.mock.callCount(), 0);
});

test('public preflight distinguishes a Mainnet registration from a verified Testnet attachment', {
  skip: process.env.DALEEL_LIVE_PREFLIGHT !== '1',
}, async () => {
  const mainnet = await preflightConcordiumSupplier({ tokenId: '5123' });
  assert.equal(mainnet.chainId, 'ccd:9dd9ca4d19e9393877d2c44b70f89acb');
  assert.match(mainnet.checkpoint.hash, /^[0-9a-f]{64}$/);
  assert.equal(mainnet.trust, 'tls-rpc');
  assert.equal(mainnet.scope, 'registry-attachment');
  assert.equal(mainnet.status, 'missing-attachment');
  assert.equal(mainnet.keyHex, null);
  const testnet = await preflightConcordiumSupplier({ network: 'testnet', tokenId: '2006' });
  assert.equal(testnet.chainId, 'ccd:4221332d34e1694168c2a0c0b3fd0f27');
  assert.equal(testnet.status, 'eligible');
  assert.match(testnet.keyHex, /^[0-9a-f]{64}$/);
});
