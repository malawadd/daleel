import assert from 'node:assert/strict';
import test from 'node:test';
import { requestTestnetCcd } from '../src/lib/testnet-faucet.ts';

const address = '32tf3ReY5zjdtcXXeaqGGwJfzscGpw2oycgoAMkTTS9oeeoY4x';
const submissionId = 'a'.repeat(64);

test('requests CCD only from the official Testnet faucet and returns its transaction ID', async () => {
	const response = await requestTestnetCcd(address, async (url, init) => {
		assert.equal(url.href, `https://wallet-proxy.testnet.concordium.com/v0/testnetGTUDrop/${address}`);
		assert.equal(init.method, 'PUT');
		assert.equal(init.credentials, 'omit');
		assert.equal(init.redirect, 'error');
		assert.equal(init.signal.aborted, false);
		return Response.json({ submissionId });
	});
	assert.deepEqual(response, { address, transactionHash: submissionId });
});

test('rejects invalid addresses without making a faucet request', async () => {
	await assert.rejects(requestTestnetCcd('invalid-address', async () => {
		assert.fail('Invalid accounts must never reach the faucet.');
	}), /valid Concordium Testnet account/);
});

test('distinguishes unavailable, unfinalized, limited and ineligible faucet responses', async () => {
	for (const [status, expected] of [[404, /account creation to finalize/], [409, /eligible Testnet account once/],
		[429, /faucet is busy/], [503, /temporarily unavailable/]]) {
		await assert.rejects(requestTestnetCcd(address, async () => new Response(null, { status })), expected);
	}
	await assert.rejects(requestTestnetCcd(address, async () => {
		throw new TypeError('Failed to fetch');
	}), /could not reach the Testnet faucet/);
});

test('requires a valid transaction ID before presenting a submission', async () => {
	await assert.rejects(requestTestnetCcd(address, async () => Response.json({ submissionId: 'unknown' })), /valid transaction ID/);
});
