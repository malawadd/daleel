import assert from 'node:assert/strict';
import test from 'node:test';
import { AccountTransactionType, ContractName, EntrypointName, Parameter } from '@concordium/web-sdk';
import { serializeUpdateContractParameters } from '@concordium/web-sdk/schema';
import registrySchema from '../src/lib/registry-schema.json' with { type: 'json' };
import { sendWalletUpdate, WalletTransactionUnconfirmedError } from '../src/lib/wallet-transaction.ts';

const sender = '4MyVHYbRkAU6fqQsoSDzni6mrVz1KEvhDJoMVmDmrCgPBD8b7S';
const hash = 'a'.repeat(64);
const registerParameters = {
	agent_uri: { None: [] }, metadata_hash: { None: [] }, external_reference: { None: [] }, initial_metadata: []
};

function mint(sendTransaction, wait) {
	return sendWalletUpdate({ sendTransaction }, sender, 'CIS-8004', 'register', registerParameters, registrySchema, wait);
}

test('passes a typed contract update and the register parameters Concordium Wallet encodes before asking for a signature', async () => {
	const result = await mint(async (account, type, payload, parameters, schema, schemaVersion = 0) => {
		assert.equal(account, sender);
		assert.equal(type, AccountTransactionType.Update);
		assert.equal(payload.amount.microCcdAmount, 0n);
		assert.equal(payload.address.index, 12802n);
		assert.equal(payload.address.subindex, 0n);
		assert.equal(payload.receiveName.value, 'CIS-8004.register');
		assert.equal(payload.maxContractExecutionEnergy.value, 12_000n);
		assert.equal('message' in payload, false);
		assert.equal(schema.type, 'module');
		const [contract, method] = payload.receiveName.value.split('.');
		const encoded = serializeUpdateContractParameters(
			ContractName.fromString(contract), EntrypointName.fromString(method),
			JSON.parse(JSON.stringify(parameters)), Buffer.from(schema.value, 'base64'), schemaVersion,
		);
		assert.equal(Parameter.toHexString(encoded), '00000000000000');
		return hash.toUpperCase();
	});
	assert.equal(result, hash);
});

test('bounds a missing wallet reply and recovers a late hash from the same request', async () => {
	let sendCalls = 0;
	const reply = Promise.withResolvers();
	let lateHash;
	await assert.rejects(mint(() => {
		sendCalls++;
		return reply.promise;
	}, 5), (error) => {
		assert.ok(error instanceof WalletTransactionUnconfirmedError);
		assert.match(error.message, /wallet activity/);
		lateHash = error.lateHash;
		return true;
	});
	reply.resolve(hash);
	assert.equal(await lateHash, hash);
	assert.equal(sendCalls, 1);
});

test('distinguishes an explicit rejection from a lost popup reply or invalid hash', async () => {
	await assert.rejects(mint(async () => { throw new Error('Signing was rejected'); }), (error) => {
		assert.ok(!(error instanceof WalletTransactionUnconfirmedError));
		assert.match(error.message, /Signing was canceled/);
		return true;
	});
	await assert.rejects(mint(async () => { throw new Error('The message port closed before a response was received.'); }), WalletTransactionUnconfirmedError);
	await assert.rejects(mint(async () => 'pending'), WalletTransactionUnconfirmedError);
});

test('reports wallet lock or allowlist failure and an existing prompt as actionable errors', async () => {
	await assert.rejects(mint(async () => { throw new Error('Site is not whitelisted'); }), /Unlock .* reconnect/);
	await assert.rejects(mint(async () => { throw new Error('Another prompt is already open'); }), /Finish or close/);
});
