import assert from 'node:assert/strict';
import test from 'node:test';
import { AccountAddress, ContractAddress } from '@concordium/web-sdk';
import { TESTNET_KEYS, TESTNET_REGISTRY, accountAliasEqual, authorityEvent, committedLogs, tokenToHex } from '../dist/concordium/abi.js';
import { FinalizedCache, nodeBudget } from '../dist/concordium/requests.js';
import { ConcordiumTestnetReader, TESTNET_CHAIN_ID } from '../dist/concordium.js';

const outgoing = '32tf3ReY5zjdtcXXeaqGGwJfzscGpw2oycgoAMkTTS9oeeoY4x';
const successor = '44vKSDmyEGa67TSYieUhRr79wrLxtDNPA4F4ZqZZb35bHBpKAY';
const token = '1997';
const tokenHex = tokenToHex(token);
const transfer = Buffer.concat([
  Buffer.from(`ff08${tokenHex}0100`, 'hex'),
  Buffer.from(AccountAddress.fromBase58(outgoing).decodedAddress),
  Buffer.of(0),
  Buffer.from(AccountAddress.fromBase58(successor).decodedAddress),
]);
const cleared = Buffer.from(`f208${tokenHex}00`, 'hex');
const outer = ContractAddress.create(18000n, 0n);
const eventsOf = (...items) => items.map((buffer) => ({ buffer }));

function contractBytes(index) {
  const bytes = Buffer.alloc(16);
  bytes.writeBigUInt64LE(index);
  return bytes;
}

function vector(value) {
  const content = Buffer.from(value);
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32LE(content.length);
  return Buffer.concat([prefix, content]);
}

test('encodes u64 registry tokens without JavaScript numeric rounding', () => {
  assert.equal(tokenToHex('18446744073709551615'), 'ffffffffffffffff');
  assert.throws(() => tokenToHex('18446744073709551616'));
  assert.throws(() => tokenToHex('001'));
  assert.throws(() => tokenToHex('1e4'));
});

test('does not treat aliases as unrelated accounts', () => {
  const alias = AccountAddress.getAlias(AccountAddress.fromBase58(outgoing), 13);
  assert.equal(accountAliasEqual(outgoing, AccountAddress.toBase58(alias)), true);
  assert.equal(accountAliasEqual(outgoing, successor), false);
});

test('decodes a committed transfer followed by its automatic reference clear in ledger order', () => {
  const trace = [
    { tag: 'Interrupted', address: outer, events: [] },
    { tag: 'Updated', address: TESTNET_REGISTRY, events: eventsOf(transfer, cleared) },
    { tag: 'Resumed', address: outer, success: true },
    { tag: 'Updated', address: outer, events: [] },
  ];
  assert.deepEqual(committedLogs(trace).map((log) => authorityEvent(log, tokenHex, log.position)), [
    { id: '1:0', kind: 'transfer', from: outgoing, to: successor },
    { id: '1:1', kind: 'reference', keyHex: null },
  ]);
  assert.deepEqual(committedLogs(trace).map((log) => authorityEvent(log, tokenToHex('1'), log.position)), [undefined, undefined]);
});

test('discards nested effects on a failed invocation, preserving parent events', () => {
  const trace = [
    { tag: 'Interrupted', address: TESTNET_REGISTRY, events: eventsOf(cleared) },
    { tag: 'Interrupted', address: outer, events: [] },
    { tag: 'Updated', address: TESTNET_REGISTRY, events: eventsOf(transfer) },
    { tag: 'Resumed', address: outer, success: true },
    { tag: 'Updated', address: outer, events: [] },
    { tag: 'Resumed', address: TESTNET_REGISTRY, success: false },
    { tag: 'Updated', address: TESTNET_REGISTRY, events: [] },
  ];
  assert.deepEqual(committedLogs(trace).map((log) => authorityEvent(log, tokenHex, log.position)), [
    { id: '0:0', kind: 'reference', keyHex: null },
  ]);
  assert.throws(() => committedLogs(trace.slice(0, -2)), /Incomplete contract call/);
  assert.throws(() => committedLogs([null]), /Unknown contract trace/);
});

test('fails closed on supported registry upgrades and malformed authority records', () => {
  for (const address of [TESTNET_REGISTRY, TESTNET_KEYS]) {
    assert.throws(() => authorityEvent({ address, upgraded: true, position: '0' }, tokenHex, '0'), /module changed/);
  }
  assert.throws(() => authorityEvent({ address: TESTNET_REGISTRY, bytes: transfer.subarray(0, -1), position: '0' }, tokenHex, '0'), /Truncated/);
});

test('detects each CIS-8 key lifecycle event and excludes unrelated key namespaces', () => {
  const signer = Buffer.alloc(32, 10);
  for (const tag of [231, 232]) {
    const make = (namespace) => ({ address: TESTNET_KEYS, position: '0', bytes: Buffer.concat([
      Buffer.of(tag), Buffer.from(AccountAddress.fromBase58(outgoing).decodedAddress), vector(namespace), vector('ed25519'), vector(signer),
    ]) });
    assert.deepEqual(authorityEvent(make('solana:mainnet'), tokenHex, '0'), { id: '0', kind: 'key', keyHex: signer.toString('hex') });
    assert.equal(authorityEvent(make('different:namespace'), tokenHex, '0'), undefined);
  }
});

test('fails closed for a CIS-8 dependency switch away from or back to the supported instance', () => {
  for (const [from, to] of [[12801n, 12855n], [12855n, 12801n]]) {
    const change = Buffer.concat([Buffer.of(248), contractBytes(from), contractBytes(to)]);
    assert.throws(() => authorityEvent({ address: TESTNET_REGISTRY, bytes: change, position: '0' }, tokenHex, '0'), /CIS-8 dependency changed/);
  }
});

test('shares a finalized lookup while in flight and retries a failed lookup on demand', async () => {
  const cache = new FinalizedCache(4);
  let calls = 0;
  const load = async () => ++calls;
  assert.deepEqual(await Promise.all([cache.load('final', load), cache.load('final', load)]), [1, 1]);
  await assert.rejects(cache.load('new', async () => { throw new Error('temporary failure'); }), /temporary/);
  assert.equal(await cache.load('new', load), 2);
});

test('retries a rate-limited read and preserves non-rate errors', async () => {
  let attempts = 0;
  const result = await nodeBudget.run(async () => {
    if (++attempts === 1) throw new Error('HTTP 429');
    return 'finalized';
  });
  assert.equal(result, 'finalized');
  assert.equal(attempts, 2);
  await assert.rejects(nodeBudget.run(async () => { throw new Error('unknown module'); }), /unknown module/);
});

test('accepts configured DNS and IP targets while rejecting URL, credentials, and invalid port inputs', () => {
  for (const host of ['grpc.testnet.concordium.com', 'testnet.internal.', '127.0.0.1', '[::1]', '::1']) {
    assert.equal(new ConcordiumTestnetReader({ endpoint: { host, port: 20000 } }).chainId, TESTNET_CHAIN_ID);
  }
  for (const host of ['https://host.example', 'user@host.example', '/rpc', 'example:20000', '999.999.999.999']) {
    assert.throws(() => new ConcordiumTestnetReader({ endpoint: { host, port: 20000 } }), /endpoint host/);
  }
  assert.throws(() => new ConcordiumTestnetReader({ endpoint: { host: 'grpc.example', port: 65536 } }), /host and port/);
});

test('validates the incremental replay budget against the explicit history limit', () => {
  assert.doesNotThrow(() => new ConcordiumTestnetReader({ maxHistoryBlocks: 8 }));
  for (const options of [{ replayBatchBlocks: 0 }, { replayBatchBlocks: 513, maxHistoryBlocks: 1000 },
    { replayBatchBlocks: 64, maxHistoryBlocks: 32 }]) {
    assert.throws(() => new ConcordiumTestnetReader(options), /replayBatchBlocks/);
  }
});
