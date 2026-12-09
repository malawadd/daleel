import { ConvexClient } from 'convex/browser';
import { ConvexError } from 'convex/values';
import type { WalletApi } from '@concordium/browser-wallet-api-helpers';
import * as CcdAmount from '@concordium/web-sdk/types/CcdAmount';
import * as ContractAddress from '@concordium/web-sdk/types/ContractAddress';
import * as Energy from '@concordium/web-sdk/types/Energy';
import * as ReceiveName from '@concordium/web-sdk/types/ReceiveName';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';

export interface Authority {
	owner: string;
	key?: string;
	active?: boolean;
	blockHeight: string;
	blockHash: string;
	custodyEpoch: string;
	bindingRevision: string;
	transactionHash?: string;
}

export interface JudgeTicket {
	_id: string;
	subject: string;
	status: 'queued' | 'dispatching' | 'released' | 'ambiguous' | 'failed';
	receipt?: string;
	receiptId?: string;
	error?: string;
}

export interface JudgeState {
	sessionId: string;
	tokenId?: string;
	authority?: Authority;
	checkpoint: number;
	approvedCheckpoint?: number;
	approvedOrigin?: string;
	defaultOrigin?: string;
	watchStartedAt?: number;
	watchUntil?: number;
	status: 'idle' | 'watching' | 'ready' | 'held' | 'error';
	error?: string;
	queue: JudgeTicket[];
}

interface SessionCredentials {
	sessionId: Id<'sessions'>;
	secret: string;
	reviewerSecret: string;
	dispatcherSecret: string;
}

const sessionKey = 'daleel-staging-session-v1';
const testnetGenesis = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const supplierOrigin = import.meta.env.PUBLIC_DALEEL_SUPPLIER_ORIGIN;

function newSecret() {
	return Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function savedSession(url: string): SessionCredentials | undefined {
	try {
		const value = JSON.parse(sessionStorage.getItem(`${sessionKey}:${url}`) ?? 'null');
		return value && typeof value.sessionId === 'string' && [value.secret, value.reviewerSecret, value.dispatcherSecret]
			.every((entry) => typeof entry === 'string' && /^[a-f0-9]{64}$/.test(entry)) ? value : undefined;
	} catch { return undefined; }
}

function toState(session: Omit<Doc<'sessions'>, 'secret' | 'reviewerSecret' | 'dispatcherSecret'> & { status: JudgeState['status'] },
	queue: Omit<Doc<'queue'>, 'encryptedBody' | 'sendAttempt'>[]): JudgeState {
	const authority = session.authorityOwner && session.blockHeight && session.blockHash && session.custodyEpoch && session.bindingRevision
		? { owner: session.authorityOwner, key: session.authorityKey || undefined, active: session.active, blockHeight: session.blockHeight,
			blockHash: session.blockHash, custodyEpoch: session.custodyEpoch, bindingRevision: session.bindingRevision, transactionHash: session.transactionHash }
		: undefined;
	return {
		sessionId: session._id, tokenId: session.tokenId, authority, checkpoint: session.checkpoint,
		approvedCheckpoint: session.approvedCheckpoint, approvedOrigin: session.approvedOrigin, defaultOrigin: supplierOrigin,
		watchUntil: session.watchExpiresAt, watchStartedAt: session.watchExpiresAt ? session.watchExpiresAt - 5 * 60_000 : undefined,
		status: session.watchError && !authority ? 'error' : session.status,
		error: session.watchError,
		queue: queue.map(({ _id, subject, status, receipt, receiptId, error }) => ({
			_id, subject, status: status === 'releasing' ? 'dispatching' : status, receipt, receiptId, error
		})),
	};
}

function tokenHex(tokenId: string) {
	if (!/^(0|[1-9]\d{0,19})$/.test(tokenId) || BigInt(tokenId) > 0xffffffffffffffffn) throw new Error('Enter a valid Testnet agent ID.');
	const bytes = new Uint8Array(8);
	new DataView(bytes.buffer).setBigUint64(0, BigInt(tokenId), true);
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function cleanError(error: unknown): never {
	if (error instanceof ConvexError && typeof error.data === 'string') throw new Error(error.data);
	if (error instanceof Error && !error.message.includes('[CONVEX')) throw error;
	throw new Error('The staging service could not complete this request. Try again shortly.');
}

export function createJudgeClient() {
	const url = import.meta.env.PUBLIC_CONVEX_URL || (import.meta.env.DEV ? 'http://127.0.0.1:3210' : '');
	const convex = url ? new ConvexClient(url) : undefined;
	let credentials = url ? savedSession(url) : undefined;
	let wallet: WalletApi | undefined;
	let current: JudgeState | null = null;
	let unwatch: (() => void) | undefined;
	const subscribers = new Set<(state: JudgeState | null) => void>();

	function client() {
		if (!convex) throw new Error('The staging deployment URL is missing.');
		return convex;
	}

	function session() {
		if (!credentials) throw new Error('Start a Daleel workspace first.');
		return { sessionId: credentials.sessionId, secret: credentials.secret };
	}

	function notify(state: JudgeState | null) {
		current = state;
		for (const receive of subscribers) receive(current);
	}

	function listen() {
		unwatch?.();
		if (!credentials) return;
		unwatch = client().onUpdate(api.sessions.getSession, session(), (view) => notify(view ? toState(view.session, view.queue) : null));
	}

	async function run<T>(operation: () => Promise<T>): Promise<T> {
		try { return await operation(); }
		catch (error) { return cleanError(error); }
	}

	async function connectedOwner(tokenId: string) {
		const connected = await connectedAccount();
		const { sender } = connected;
		if (!sender || current?.tokenId !== tokenId || current.authority?.owner !== sender) {
			throw new Error('Select the finalized owner account in your Testnet wallet.');
		}
		return connected;
	}

	async function connectedAccount() {
		if (!wallet || await wallet.getSelectedChain() !== testnetGenesis) throw new Error('Connect Concordium Wallet for Web on Testnet.');
		const sender = await wallet.getMostRecentlySelectedAccount();
		if (!sender) throw new Error('Select a Concordium Testnet wallet account.');
		return { wallet, sender };
	}

	type Parameters = import('@concordium/browser-wallet-api-helpers').SmartContractParameters;
	async function updateWallet(provider: WalletApi, sender: string, contract: 'CIS-8004' | 'CIS-8', method: string, parameters: Parameters) {
		const { default: schema } = await (contract === 'CIS-8004' ? import('./registry-schema.json') : import('./key-registry-schema.json'));
		const updateContract = 2;
		return provider.sendTransaction(sender, updateContract, {
			amount: CcdAmount.zero(), address: ContractAddress.create(contract === 'CIS-8004' ? 12802n : 12801n, 0n),
			receiveName: ReceiveName.fromString(`${contract}.${method}`), maxContractExecutionEnergy: Energy.create(12_000n),
		}, parameters, schema);
	}

	async function updateRegistry(tokenId: string, method: 'transfer' | 'setExternalReference', parameters: Parameters) {
		const { wallet: provider, sender } = await connectedOwner(tokenId);
		return updateWallet(provider, sender, 'CIS-8004', method, parameters);
	}

	function publicKeyBytes(hex: string) {
		return Array.from({ length: hex.length / 2 }, (_, index) => Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16));
	}

	async function createSession() {
		const keys = { secret: newSecret(), reviewerSecret: newSecret(), dispatcherSecret: newSecret() };
		const { sessionId } = await run(() => client().mutation(api.sessions.createSession, keys));
		credentials = { sessionId, ...keys };
		sessionStorage.setItem(`${sessionKey}:${url}`, JSON.stringify(credentials));
		notify({ sessionId, checkpoint: 0, status: 'idle', defaultOrigin: supplierOrigin, queue: [] });
		listen();
	}

	return {
		subscribe(receive: (state: JudgeState | null) => void) {
			subscribers.add(receive);
			receive(current);
			if (subscribers.size === 1) listen();
			return () => {
				subscribers.delete(receive);
				if (!subscribers.size) { unwatch?.(); unwatch = undefined; }
			};
		},
		createSession,
		async connectWallet() {
			const { detectConcordiumProvider } = await import('@concordium/browser-wallet-api-helpers');
			try { wallet = await detectConcordiumProvider(2000); }
			catch { throw new Error('Install and open Concordium Wallet for Web to connect a Testnet account.'); }
			if (await wallet.getSelectedChain() !== testnetGenesis) throw new Error('Select Testnet in Concordium Wallet for Web, then connect again.');
			const accounts = await wallet.requestAccounts();
			const selected = await wallet.getMostRecentlySelectedAccount() ?? accounts[0];
			if (!selected) throw new Error('Choose a Testnet account in your wallet.');
			return selected;
		},
		async startWatch(tokenId: string) {
			await run(() => client().action(api.monitor.startWatch, { ...session(), tokenId }));
		},
		async enqueue(subject: string, body: string) {
			await run(() => client().action(api.monitor.enqueue, { ...session(), subject, body }));
		},
		async approve(checkpoint: number, origin: string) {
			await run(() => client().action(api.monitor.approve, { ...session(), roleSecret: credentials!.reviewerSecret, checkpoint, origin }));
		},
		async dispatch(ticketId: string, checkpoint: number, origin: string) {
			await run(() => client().action(api.monitor.dispatch, { ...session(), roleSecret: credentials!.dispatcherSecret, queueId: ticketId as Id<'queue'>, checkpoint, origin }));
		},
		async mintAgent() {
			const { wallet: provider, sender } = await connectedAccount();
			return updateWallet(provider, sender, 'CIS-8004', 'register', {
				agent_uri: { None: [] }, metadata_hash: { None: [] }, external_reference: { None: [] }, initial_metadata: []
			});
		},
		async resolveAgent(transactionHash: string) {
			if (!credentials) await createSession();
			return run(() => client().action(api.walletChain.resolveMint, { ...session(), transactionHash }));
		},
		async registerHostedKey() {
			if (!current?.tokenId) throw new Error('Start watching your Testnet agent first.');
			const { wallet: provider, sender } = await connectedOwner(current.tokenId);
			const { keyHex, proofHex } = await run(() => client().action(api.runtimeNode.provision, { ...session(), owner: sender }));
			const transactionHash = await updateWallet(provider, sender, 'CIS-8', 'registerExternalKey', {
				external_key: { namespace: 'solana:mainnet', key_type: 'ed25519', public_key: publicKeyBytes(keyHex) },
				metadata: [], proof: { scheme: 'solana-ed25519', signature: publicKeyBytes(proofHex) }
			});
			return { keyHex, transactionHash };
		},
		async transfer(tokenId: string, recipient: string) {
			const { sender } = await connectedOwner(tokenId);
			if (!/^[1-9A-HJ-NP-Za-km-z]{45,64}$/.test(recipient) || sender === recipient) throw new Error('Enter a different Concordium Testnet account address.');
			return updateRegistry(tokenId, 'transfer', [{ amount: '1', data: '', from: { Account: [sender] }, to: { Account: [recipient] }, token_id: tokenHex(tokenId) }]);
		},
		async attachKey(tokenId: string, publicKeyHex: string) {
			if (!/^[a-f0-9]{64}$/i.test(publicKeyHex)) throw new Error('Enter a registered 32-byte Ed25519 public key in hex.');
			const publicKey = publicKeyBytes(publicKeyHex);
			const reference = { contract_address: { index: 12801, subindex: 0 }, kind: { Cis8: [{ namespace: 'solana:mainnet', key_type: 'ed25519', public_key: publicKey }] } };
			return updateRegistry(tokenId, 'setExternalReference', { token_id: tokenHex(tokenId), external_reference: { Some: [reference] } });
		},
	};
}
