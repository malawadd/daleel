import assert from 'node:assert/strict';
import test from 'node:test';
import { AccountAddress, ContractAddress } from '@concordium/web-sdk';
import { TESTNET_KEYS, TESTNET_REGISTRY, accountAliasEqual, authorityEvent, committedLogs, tokenToHex } from '../dist/concordium/abi.js';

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
