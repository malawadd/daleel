import type { WalletApi } from '@concordium/browser-wallet-api-helpers';

const testnetGenesis = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const initializedEvent = 'concordium#initialized';
const providerWait = 5_000;
const promptWait = 60_000;
const readWait = 6_000;
const selectTestnet = 'Select Testnet in Concordium Wallet for Web, then connect again.';
const selectAccount = 'Connect a Testnet account in Concordium Wallet for Web, then try again.';
const noNetwork = 'Open Concordium Wallet for Web, unlock it, and finish setup with a Testnet account.';

function isTestnet(chain: string | undefined) {
	return typeof chain === 'string' && chain.toLowerCase() === testnetGenesis;
}

function injectedProvider() {
	return typeof window === 'undefined' ? undefined : (window as Window & { concordium?: WalletApi }).concordium;
}

export function hasWalletProvider() {
	return Boolean(injectedProvider());
}

async function detectProvider() {
	const active = injectedProvider();
	if (active) return active;
	if (typeof window === 'undefined') throw new Error('Wallet provider is unavailable.');

	return new Promise<WalletApi>((resolve, reject) => {
		const timeout = setTimeout(() => {
			window.removeEventListener(initializedEvent, onInitialized);
			const latest = injectedProvider();
			if (latest) resolve(latest);
			else reject(new Error('Wallet provider is unavailable.'));
		}, providerWait);
		function onInitialized() {
			const latest = injectedProvider();
			if (!latest) return;
			clearTimeout(timeout);
			window.removeEventListener(initializedEvent, onInitialized);
			resolve(latest);
		}
		window.addEventListener(initializedEvent, onInitialized);
	});
}

async function within<T>(promise: Promise<T>, milliseconds: number, message: string) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([promise, new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error(message)), milliseconds);
		})]);
	} finally {
		clearTimeout(timer);
	}
}

async function requestAccounts(provider: WalletApi) {
	return within(provider.requestAccounts().catch((error: unknown) => {
		const message = error instanceof Error ? error.message : String(error);
		if (/reject|declin|cancel|closed/i.test(message)) {
			throw new Error('The wallet connection was canceled. Choose Connect wallet to try again.');
		}
		throw new Error('The wallet could not open the connection request. Open Concordium Wallet for Web, unlock it, and try again.');
	}), promptWait, 'The wallet did not answer in time. Open Concordium Wallet for Web, finish or close its prompt, then try again.');
}

async function readWallet(provider: WalletApi) {
	return within(Promise.all([provider.getSelectedChain(), provider.getMostRecentlySelectedAccount()]), readWait,
		'The wallet did not return its network and account. Open or unlock Concordium Wallet for Web, then try again.');
}

export function createBrowserWallet(detect = detectProvider) {
	let provider: WalletApi | undefined;
	let account: string | undefined;
	let connection: Promise<string> | undefined;
	let revision = 0;
	let unlisten: (() => void) | undefined;
	const subscribers = new Set<(account: string | undefined) => void>();

	function publish(next: string | undefined) {
		if (account === next) return;
		account = next;
		for (const receive of subscribers) receive(account);
	}

	async function refresh() {
		const active = provider;
		if (!active) return;
		const latest = ++revision;
		const [chain, selected] = await readWallet(active).catch(() => [undefined, undefined] as const);
		if (latest === revision) publish(isTestnet(chain) ? selected : undefined);
	}

	function walletChanged() {
		void refresh();
	}

	function listen(active: WalletApi) {
		active.on('accountChanged', walletChanged);
		active.on('accountDisconnected', walletChanged);
		active.on('chainChanged', walletChanged);
		return () => {
			active.removeListener('accountChanged', walletChanged);
			active.removeListener('accountDisconnected', walletChanged);
			active.removeListener('chainChanged', walletChanged);
		};
	}

	function setProvider(next: WalletApi | undefined) {
		unlisten?.();
		provider = next;
		unlisten = next && subscribers.size ? listen(next) : undefined;
		revision++;
	}

	async function connect() {
		setProvider(undefined);
		try {
			const detected = await detect().catch(() => {
				throw new Error('Install or enable Concordium Wallet for Web in this browser, then reload the page and try again.');
			});
			if (typeof detected.requestAccounts !== 'function' || typeof detected.getSelectedChain !== 'function' ||
				typeof detected.getMostRecentlySelectedAccount !== 'function' || typeof detected.on !== 'function' ||
				typeof detected.removeListener !== 'function' || typeof detected.sendTransaction !== 'function') {
				throw new Error('Update Concordium Wallet for Web, reload this page, and try again.');
			}
			// The network getter returns undefined until the connection request unlocks the extension.
			const approved = await requestAccounts(detected);
			const [chain, selected] = await readWallet(detected);
			if (!chain) throw new Error(noNetwork);
			if (!isTestnet(chain)) throw new Error(selectTestnet);
			if (!Array.isArray(approved) || !approved.length) throw new Error(selectAccount);
			const sender = selected && approved.includes(selected) ? selected : approved[0];
			if (!sender) throw new Error(selectAccount);
			setProvider(detected);
			publish(sender);
			return sender;
		} catch (error) {
			publish(undefined);
			throw error;
		}
	}

	return {
		connect() {
			return connection ??= connect().finally(() => { connection = undefined; });
		},
		subscribe(receive: (account: string | undefined) => void) {
			subscribers.add(receive);
			receive(account);
			if (subscribers.size === 1 && provider) {
				unlisten = listen(provider);
				walletChanged();
			}
			return () => {
				subscribers.delete(receive);
				if (!subscribers.size) {
					unlisten?.();
					unlisten = undefined;
					revision++;
				}
			};
		},
		async signingAccount() {
			const active = provider;
			const expected = account;
			const latest = revision;
			if (!active || !expected) throw new Error(selectAccount);
			const [chain, sender] = await readWallet(active);
			if (latest !== revision) throw new Error('The wallet account or network changed. Review the connected wallet and try again.');
			publish(isTestnet(chain) ? sender : undefined);
			if (!chain) throw new Error(noNetwork);
			if (!isTestnet(chain)) throw new Error(selectTestnet);
			if (!sender) throw new Error(selectAccount);
			if (sender !== expected) throw new Error('The wallet account changed. Review the connected account and try again.');
			return { wallet: active, sender };
		}
	};
}
