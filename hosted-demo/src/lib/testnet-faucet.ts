import * as AccountAddress from '@concordium/web-sdk/types/AccountAddress';

const faucetOrigin = 'https://wallet-proxy.testnet.concordium.com';

export async function requestTestnetCcd(address: string, request: typeof fetch = fetch) {
	let account: string;
	try {
		account = AccountAddress.toBase58(AccountAddress.fromBase58(address));
	} catch {
		throw new Error('Connect a valid Concordium Testnet account.');
	}

	let response: Response;
	try {
		const endpoint = new URL(`/v0/testnetGTUDrop/${encodeURIComponent(account)}`, faucetOrigin);
		response = await request(endpoint, {
			method: 'PUT', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(15_000),
		});
	} catch {
		throw new Error('Daleel could not reach the Testnet faucet. Check your wallet balance or use Activity → Request CCD.');
	}

	if (response.status === 404) throw new Error('The faucet could not find this account on Testnet. Wait for account creation to finalize and try again.');
	if (response.status === 429) throw new Error('The Testnet faucet is busy. Wait a moment and try again.');
	if ([400, 403, 409].includes(response.status)) {
		throw new Error('The faucet could not fund this account. It funds each eligible Testnet account once, before its first incoming transaction.');
	}
	if (!response.ok) throw new Error('The Testnet faucet is temporarily unavailable. Try again or use Activity → Request CCD in your wallet.');

	const data = await response.json().catch(() => null);
	const transactionHash: unknown = data?.submissionId;
	if (typeof transactionHash !== 'string' || !/^[0-9a-f]{64}$/i.test(transactionHash)) {
		throw new Error('The faucet response did not include a valid transaction ID. Check your Testnet wallet balance before retrying.');
	}
	return { address: account, transactionHash };
}
