import type { SmartContractParameters, WalletApi } from '@concordium/browser-wallet-api-helpers';
import * as CcdAmount from '@concordium/web-sdk/types/CcdAmount';
import * as ContractAddress from '@concordium/web-sdk/types/ContractAddress';
import * as Energy from '@concordium/web-sdk/types/Energy';
import * as ReceiveName from '@concordium/web-sdk/types/ReceiveName';

const promptWait = 60_000;
const updateContract = 2;
const checkActivity = 'Check the Testnet account’s wallet activity and close any pending prompt before trying again.';

export class WalletTransactionUnconfirmedError extends Error {
	readonly lateHash: Promise<string | undefined>;
	keyHex?: string;

	constructor(message: string, lateHash: Promise<string | undefined> = Promise.resolve(undefined)) {
		super(`${message} ${checkActivity}`);
		this.name = 'WalletTransactionUnconfirmedError';
		this.lateHash = lateHash;
	}
}

function transactionError(error: unknown) {
	const message = error instanceof Error ? error.message : String(error);
	if (/^(signing was rejected|user (rejected|declined|cancel(?:l)?ed)( the (request|transaction))?)[.!]?$/i.test(message) ||
		(typeof error === 'object' && error !== null && 'code' in error && error.code === 4001)) {
		return new Error('Signing was canceled in Concordium Wallet for Web. Try again when you are ready to sign.');
	}
	if (message === 'Another prompt is already open') {
		return new Error('Concordium Wallet for Web already has a prompt open. Finish or close it before trying again.');
	}
	if (message === 'Site is not whitelisted') {
		return new Error('Unlock Concordium Wallet for Web and reconnect your Testnet account before trying again.');
	}
	if (message.startsWith('The given transaction is not valid due to:')) {
		return new Error(`Concordium Wallet for Web rejected the transaction before signing. ${message}`);
	}
	return new WalletTransactionUnconfirmedError('Concordium Wallet for Web could not confirm the transaction outcome.');
}

export async function sendWalletUpdate(
	provider: Pick<WalletApi, 'sendTransaction'>,
	sender: string,
	contract: 'CIS-8004' | 'CIS-8',
	method: string,
	parameters: SmartContractParameters,
	moduleSchema: string,
	wait = promptWait,
) {
	const payload = {
		amount: CcdAmount.zero(),
		address: ContractAddress.create(contract === 'CIS-8004' ? 12802n : 12801n),
		receiveName: ReceiveName.fromString(`${contract}.${method}`),
		maxContractExecutionEnergy: Energy.create(12_000n),
	};
	const submission = (async () => {
		let hash: string;
		try {
			hash = await provider.sendTransaction(sender, updateContract, payload, parameters, { type: 'module', value: moduleSchema });
		} catch (error) {
			throw transactionError(error);
		}
		if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/i.test(hash)) {
			throw new WalletTransactionUnconfirmedError('Concordium Wallet for Web returned no valid transaction hash.');
		}
		return hash.toLowerCase();
	})();

	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([submission, new Promise<never>((_, reject) => {
			// A popup can close without returning a response. Keep the original request available for a late hash.
			timer = setTimeout(() => reject(new WalletTransactionUnconfirmedError(
				'Concordium Wallet for Web did not return a transaction hash in time.', submission.catch(() => undefined),
			)), wait);
		})]);
	} finally {
		clearTimeout(timer);
	}
}
