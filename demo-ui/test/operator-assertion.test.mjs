import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { loadOperatorAssertionVerifier, OperatorAssertionDenied } from '../src/lib/server/operator-assertion.ts';

const origin = 'https://operations.example:9443';
const host = new URL(origin).host;
const issuer = 'https://issuer.example/organizations/demo';
const audience = 'daleel-operations-client';
const adminToken = 'fixture-named-admin-bearer-0123456789';
const observerToken = 'fixture-named-observer-bearer-0123456789';
const adminSubject = 'Operator-0123456789';
const observerSubject = 'operator-0123456789';
const mappings = [{ subject: adminSubject, token: adminToken }, { subject: observerSubject, token: observerToken }];
const current = await generateKeyPair('RS256', { extractable: true });
const next = await generateKeyPair('RS256', { extractable: true });
const currentKey = { ...await exportJWK(current.publicKey), kid: 'fixture-2026', alg: 'RS256', use: 'sig' };
const nextKey = { ...await exportJWK(next.publicKey), kid: 'fixture-rotated', key_ops: ['verify'] };
const now = () => Math.floor(Date.now() / 1000);

async function withConfiguration(work) {
	const root = resolve(tmpdir());
	const directory = await mkdtemp(join(root, 'daleel operator assertion '));
	const env = {
		DALEEL_CONSOLE_AUTH_MODE: 'oidc-proxy', ORIGIN: origin,
		DALEEL_CONSOLE_OIDC_ISSUER: issuer, DALEEL_CONSOLE_OIDC_AUDIENCE: audience,
		DALEEL_CONSOLE_OIDC_JWKS_FILE: join(directory, 'public jwks.json'),
		DALEEL_CONSOLE_OIDC_OPERATORS_FILE: join(directory, 'private identities.json'),
	};
	try {
		await Promise.all([
			writeFile(env.DALEEL_CONSOLE_OIDC_JWKS_FILE, JSON.stringify({ keys: [currentKey] })),
			writeFile(env.DALEEL_CONSOLE_OIDC_OPERATORS_FILE, JSON.stringify(mappings)),
		]);
		await work(env);
	} finally {
		assert.equal(dirname(resolve(directory)), root);
		await rm(directory, { recursive: true, force: true });
	}
}

function sign(overrides = {}, header = {}, signingKey = current.privateKey) {
	const time = now();
	return new SignJWT({ iss: issuer, aud: audience, sub: adminSubject, iat: time, exp: time + 600, ...overrides })
		.setProtectedHeader({ alg: 'RS256', kid: currentKey.kid, typ: 'JWT', ...header })
		.sign(signingKey);
}

function proxy(token, { peer = '127.0.0.1', assertedHost = host, headers = [] } = {}) {
	return { socket: { remoteAddress: peer }, rawHeaders: [
		'Host', assertedHost, ...(token === undefined ? [] : ['Authorization', `Bearer ${token}`]), ...headers,
	] };
}

function denied(error) {
	assert(error instanceof OperatorAssertionDenied);
	assert.equal(error.message, 'Operator sign-in required.');
	return true;
}

test('local mode has no OIDC file dependency and an unknown mode fails startup', async () => {
	assert.equal(await loadOperatorAssertionVerifier({}), null);
	assert.equal(await loadOperatorAssertionVerifier({ DALEEL_CONSOLE_AUTH_MODE: 'local', DALEEL_CONSOLE_OIDC_JWKS_FILE: 'unavailable.json' }), null);
	await assert.rejects(loadOperatorAssertionVerifier({ DALEEL_CONSOLE_AUTH_MODE: 'unknown' }), /local or oidc-proxy/);
});

test('two authenticated subjects resolve only to their separately provisioned backend operators', async () => {
	await withConfiguration(async (env) => {
		const verifier = await loadOperatorAssertionVerifier(env);
		assert.equal(verifier.origin, origin);
		const request = new Request(`${origin}/operations`);
		const [admin, observer] = await Promise.all([
			sign({ azp: audience, token_use: 'id' }),
			sign({ sub: observerSubject, role: 'admin', aud: [audience] }, { typ: undefined }),
		]);
		assert.deepEqual(await Promise.all([
			verifier.verify(request, proxy(admin)),
			verifier.verify(request, proxy(observer, { peer: '::ffff:127.0.0.1', headers: ['X-Auth-Request-User', adminSubject] })),
		]), [adminToken, observerToken]);
		assert.equal(await verifier.verify(request, proxy(admin, { peer: '::1' })), adminToken);
		const unlisted = await sign({ sub: 'OPERATOR-0123456789', email: 'matched-profile@example.test' });
		await assert.rejects(verifier.verify(request, proxy(unlisted)), denied);
	});
});

test('only the raw loopback proxy socket and an unambiguous canonical Host/Authorization pair are accepted', async () => {
	await withConfiguration(async (env) => {
		const verifier = await loadOperatorAssertionVerifier(env);
		const request = new Request(`${origin}/api/operations`);
		const jwt = await sign();
		for (const incoming of [
			undefined,
			proxy(jwt, { peer: '192.0.2.1', headers: ['X-Forwarded-For', '127.0.0.1'] }),
			proxy(jwt, { assertedHost: 'other.example', headers: ['X-Forwarded-Host', host] }),
			proxy(jwt, { assertedHost: 'operations.example' }),
			proxy(jwt, { headers: ['hOsT', host] }),
			proxy(jwt, { headers: ['aUtHoRiZaTiOn', `Bearer ${jwt}`] }),
			proxy(undefined, { headers: ['X-Auth-Request-User', adminSubject, 'X-Forwarded-User', adminSubject] }),
			proxy(`${jwt},Bearer ${jwt}`),
			proxy('a'.repeat(9000)),
		]) await assert.rejects(verifier.verify(request, incoming), denied);
		await assert.rejects(verifier.verify(new Request('https://other.example/operations'), proxy(jwt)), denied);
	});
});

test('JWT verification requires the original static signer, issuer, audience, subject and validity window', async () => {
	await withConfiguration(async (env) => {
		const verifier = await loadOperatorAssertionVerifier(env);
		const request = new Request(`${origin}/operations`);
		const time = now();
		const wrongClaims = [
			{ iss: `${issuer}/` }, { aud: 'other-client' }, { aud: [audience, 'other-client'] }, { azp: 'other-client' },
			{ sub: '' }, { sub: 1 }, { iat: undefined }, { exp: undefined },
			{ iat: time - 3660 }, { iat: time + 60 }, { iat: time + 0.5 },
			{ iat: time - 100, exp: time - 60 }, { exp: time - 1 }, { nbf: time + 60 },
			{ token_use: 'access' }, { scope: 'read' }, { scp: 'read' },
		];
		for (const claims of wrongClaims) await assert.rejects(verifier.verify(request, proxy(await sign(claims))), denied);
		for (const header of [
			{ kid: 'unknown' }, { kid: undefined }, { typ: 'at+jwt' }, { typ: 'application/at+jwt' },
			{ jku: 'https://unconfigured.example/keys' }, { jwk: nextKey },
		]) await assert.rejects(verifier.verify(request, proxy(await sign({}, header))), denied);
		await assert.rejects(verifier.verify(request, proxy(await sign({}, {}, next.privateKey))), denied);
	});
});

test('public key rotation takes effect only after an explicit reload and permits planned overlap', async () => {
	await withConfiguration(async (env) => {
		const oldVerifier = await loadOperatorAssertionVerifier(env);
		const request = new Request(`${origin}/operations`);
		const oldToken = await sign();
		const rotatedToken = await sign({}, { kid: nextKey.kid }, next.privateKey);
		await assert.rejects(oldVerifier.verify(request, proxy(rotatedToken)), denied);
		await writeFile(env.DALEEL_CONSOLE_OIDC_JWKS_FILE, JSON.stringify({ keys: [currentKey, nextKey] }));
		const overlapVerifier = await loadOperatorAssertionVerifier(env);
		assert.equal(await overlapVerifier.verify(request, proxy(oldToken)), adminToken);
		assert.equal(await overlapVerifier.verify(request, proxy(rotatedToken)), adminToken);
		await writeFile(env.DALEEL_CONSOLE_OIDC_JWKS_FILE, JSON.stringify({ keys: [nextKey] }));
		const rotatedVerifier = await loadOperatorAssertionVerifier(env);
		assert.equal(await rotatedVerifier.verify(request, proxy(rotatedToken)), adminToken);
		await assert.rejects(rotatedVerifier.verify(request, proxy(oldToken)), denied);
	});
});

test('startup rejects unsafe or ambiguous configuration without exposing private values', async () => {
	await withConfiguration(async (env) => {
		await assert.rejects(loadOperatorAssertionVerifier({ ...env, ORIGIN: 'http://127.0.0.1:3000' }), /exact public HTTPS origin/);
		await assert.rejects(loadOperatorAssertionVerifier({ ...env, ORIGIN: `${origin}/` }), /exact public HTTPS origin/);
		await assert.rejects(loadOperatorAssertionVerifier({ ...env, DALEEL_CONSOLE_OIDC_ISSUER: 'https://user:private@issuer.example' }), /exact HTTPS issuer/);
		await assert.rejects(loadOperatorAssertionVerifier({ ...env, DALEEL_CONSOLE_OIDC_AUDIENCE: undefined }), /dedicated proxy client ID/);

		for (const keys of [[currentKey, currentKey], [{ ...await exportJWK(current.privateKey), kid: currentKey.kid }]]) {
			await writeFile(env.DALEEL_CONSOLE_OIDC_JWKS_FILE, JSON.stringify({ keys }));
			await assert.rejects(loadOperatorAssertionVerifier(env), /public RSA signing keys with unique key IDs/);
		}
		await writeFile(env.DALEEL_CONSOLE_OIDC_JWKS_FILE, JSON.stringify({ keys: [currentKey] }));
		await writeFile(env.DALEEL_CONSOLE_OIDC_OPERATORS_FILE, JSON.stringify([mappings[0], { ...mappings[1], token: adminToken }]));
		await assert.rejects(loadOperatorAssertionVerifier(env), (error) => {
			assert.match(error.message, /subjects and Operations bearers must be unique/);
			assert(!error.message.includes(adminToken));
			return true;
		});
		await writeFile(env.DALEEL_CONSOLE_OIDC_OPERATORS_FILE, adminToken.repeat(2000));
		await assert.rejects(loadOperatorAssertionVerifier(env), (error) => {
			assert.match(error.message, /JSON file of at most 64 KiB/);
			assert(!error.message.includes(adminToken));
			return true;
		});
	});
});
