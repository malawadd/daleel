import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createBrowserWallet, hasWalletProvider } from '../src/lib/browser-wallet.ts';

const testnet = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const mainnet = '9dd9ca4d19e9393877d2c44b70f89acbfc0883c2243e5eeaecc0d1cd0503f478';
const first = 'first-approved-account';
const second = 'second-approved-account';
const flush = () => new Promise((resolve) => setImmediate(resolve));

class FakeWallet extends EventEmitter {
	locked = true;
	chain = testnet;
	approved = [first, second];
	selected = second;
	calls = [];

	async requestAccounts() {
		this.calls.push('request');
		this.locked = false;
		return this.approved;
	}

	async getSelectedChain() {
		this.calls.push('chain');
		return this.locked ? undefined : this.chain;
	}

	async getMostRecentlySelectedAccount() {
		this.calls.push('account');
		return this.locked ? undefined : this.selected;
	}

	async sendTransaction() {
		throw new Error('This test never sends a transaction.');
	}
}

test('requests accounts before reading the locked wallet and prioritizes an approved selection', async () => {
	const provider = new FakeWallet();
	const wallet = createBrowserWallet(async () => provider);
	provider.chain = testnet.toUpperCase();
	assert.equal(await wallet.connect(), second);
	assert.deepEqual(provider.calls, ['request', 'chain', 'account']);
	assert.equal((await wallet.signingAccount()).sender, second);
});

test('falls back to an approved account and clears state on permission or network changes', async () => {
	const provider = new FakeWallet();
	const wallet = createBrowserWallet(async () => provider);
	const accounts = [];
	const unsubscribe = wallet.subscribe((account) => accounts.push(account));
	provider.selected = 'outside-the-approved-list';
	assert.equal(await wallet.connect(), first);

	provider.selected = second;
	provider.emit('accountChanged', second);
	await flush();
	provider.selected = undefined;
	provider.emit('accountDisconnected', second);
	await flush();
	provider.selected = first;
	provider.emit('accountChanged', first);
	await flush();
	provider.chain = mainnet;
	provider.emit('chainChanged', mainnet);
	await flush();
	assert.deepEqual(accounts, [undefined, first, second, undefined, first, undefined]);
	unsubscribe();
	assert.equal(provider.listenerCount('accountChanged'), 0);
	assert.equal(provider.listenerCount('accountDisconnected'), 0);
	assert.equal(provider.listenerCount('chainChanged'), 0);
});

test('revalidates network and selected account for signing even without a wallet event', async () => {
	const provider = new FakeWallet();
	const wallet = createBrowserWallet(async () => provider);
	await wallet.connect();
	provider.selected = first;
	await assert.rejects(wallet.signingAccount(), /account changed/);
	assert.equal((await wallet.signingAccount()).sender, first);
	provider.chain = mainnet;
	await assert.rejects(wallet.signingAccount(), /Select Testnet/);
	await assert.rejects(wallet.connect(), /Select Testnet/);
	provider.chain = undefined;
	await assert.rejects(wallet.connect(), /finish setup with a Testnet account/);
	provider.chain = testnet;
	provider.approved = [];
	await assert.rejects(wallet.connect(), /Connect a Testnet account/);
});

test('reports a canceled wallet prompt and lets the user retry', async () => {
	const provider = new FakeWallet();
	const wallet = createBrowserWallet(async () => provider);
	provider.requestAccounts = async () => { throw new Error('Connection rejected'); };
	await assert.rejects(wallet.connect(), /connection was canceled/);
	assert.deepEqual(provider.calls, []);
	provider.requestAccounts = FakeWallet.prototype.requestAccounts;
	assert.equal(await wallet.connect(), second);
});

test('recovers from a stalled connection prompt and a stalled wallet read', async (context) => {
	context.mock.timers.enable({ apis: ['setTimeout'] });
	const provider = new FakeWallet();
	const wallet = createBrowserWallet(async () => provider);
	provider.requestAccounts = () => new Promise(() => {});
	const pending = wallet.connect();
	assert.equal(wallet.connect(), pending);
	const timedOut = assert.rejects(pending, /did not answer in time/);
	await flush();
	context.mock.timers.tick(60_000);
	await timedOut;

	provider.requestAccounts = FakeWallet.prototype.requestAccounts;
	provider.getSelectedChain = () => new Promise(() => {});
	const unreadable = assert.rejects(wallet.connect(), /did not return its network and account/);
	await flush();
	context.mock.timers.tick(6_000);
	await unreadable;
	provider.getSelectedChain = FakeWallet.prototype.getSelectedChain;
	assert.equal(await wallet.connect(), second);
});

test('detects late extension injection and distinguishes a browser without a provider', async (context) => {
	context.mock.timers.enable({ apis: ['setTimeout'] });
	globalThis.window = new EventTarget();
	context.after(() => { delete globalThis.window; });
	const wallet = createBrowserWallet();
	assert.equal(hasWalletProvider(), false);
	const absent = assert.rejects(wallet.connect(), /Install or enable Concordium Wallet for Web/);
	context.mock.timers.tick(5_000);
	await absent;

	const pending = wallet.connect();
	window.concordium = new FakeWallet();
	window.dispatchEvent(new Event('concordium#initialized'));
	assert.equal(hasWalletProvider(), true);
	assert.equal(await pending, second);
});
