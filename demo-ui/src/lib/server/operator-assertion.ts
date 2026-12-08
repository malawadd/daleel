import { createPublicKey } from 'node:crypto';
import { open } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify } from 'jose';
import type { JSONWebKeySet } from 'jose';

const maxConfigBytes = 64 * 1024;
const maxAuthorizationBytes = 8 * 1024;
const maxTokenAgeSeconds = 60 * 60;
const clockToleranceSeconds = 10;
const loopbackPeers = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const privateJwkFields = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'];
const keyId = /^[\x21-\x7e]{1,128}$/;
const base64url = /^[A-Za-z0-9_-]+$/;

type PlatformRequest = Pick<IncomingMessage, 'socket' | 'rawHeaders'>;

export interface OperatorAssertionVerifier {
	readonly origin: string;
	/** Returns the server-side bearer of the backend operator mapped to this signed identity. */
	verify(request: Request, platformRequest: PlatformRequest | undefined): Promise<string>;
}

export class OperatorAssertionDenied extends Error {
	constructor() { super('Operator sign-in required.'); }
}

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function subject(value: unknown): value is string {
	return typeof value === 'string' && /^[\x20-\x7e]{1,255}$/.test(value) && value.trim().length > 0;
}

function httpsUrl(value: string | undefined): URL | undefined {
	if (!value || !value.startsWith('https://') || /[\s?#\\]/u.test(value)) return undefined;
	const authority = value.slice('https://'.length).split('/', 1)[0];
	if (!authority || authority.includes('@')) return undefined;
	try {
		const url = new URL(value);
		return url.protocol === 'https:' && !url.username && !url.password ? url : undefined;
	} catch { return undefined; }
}

async function readJson(path: string | undefined, setting: string): Promise<unknown> {
	try {
		if (!path) throw new Error('Missing configuration path');
		const input = await open(path, 'r');
		try {
			const stat = await input.stat();
			if (!stat.isFile() || stat.size === 0 || stat.size > maxConfigBytes) throw new Error('Invalid configuration size');
			const bytes = Buffer.alloc(maxConfigBytes + 1);
			let length = 0;
			while (length < bytes.length) {
				const read = await input.read(bytes, length, bytes.length - length, null);
				if (read.bytesRead === 0) break;
				length += read.bytesRead;
			}
			if (length > maxConfigBytes) throw new Error('Invalid configuration size');
			return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)));
		} finally { await input.close(); }
	} catch {
		throw new Error(`Set ${setting} to a readable UTF-8 JSON file of at most 64 KiB.`);
	}
}

function parseOperators(value: unknown): ReadonlyMap<string, string> {
	if (!Array.isArray(value) || value.length < 1 || value.length > 100) throw new Error('Configure 1–100 OIDC operator mappings.');
	const operators = new Map<string, string>();
	const knownTokens = new Set<string>();
	for (const entry of value) {
		if (!record(entry) || Object.keys(entry).length !== 2 || !subject(entry.subject) ||
			typeof entry.token !== 'string' || !/^[A-Za-z0-9._~-]{32,256}$/.test(entry.token)) {
			throw new Error('Each OIDC operator mapping requires an exact subject and a named Operations bearer.');
		}
		if (operators.has(entry.subject) || knownTokens.has(entry.token)) {
			throw new Error('OIDC operator subjects and Operations bearers must be unique.');
		}
		operators.set(entry.subject, entry.token);
		knownTokens.add(entry.token);
	}
	return operators;
}

function parsePublicKeys(value: unknown): JSONWebKeySet {
	try {
		if (!record(value) || Object.keys(value).length !== 1 || !Array.isArray(value.keys) ||
			value.keys.length < 1 || value.keys.length > 16) throw new Error('Invalid key set');
		const ids = new Set<string>();
		const keys = value.keys.map((entry: unknown) => {
			if (!record(entry) || entry.kty !== 'RSA' || typeof entry.kid !== 'string' || !keyId.test(entry.kid) || ids.has(entry.kid) ||
				typeof entry.n !== 'string' || entry.n.length > 1366 || !base64url.test(entry.n) ||
				typeof entry.e !== 'string' || entry.e.length > 6 || !base64url.test(entry.e) ||
				(entry.alg !== undefined && entry.alg !== 'RS256') || (entry.use !== undefined && entry.use !== 'sig') ||
				(entry.key_ops !== undefined && (!Array.isArray(entry.key_ops) || entry.key_ops.length !== 1 || entry.key_ops[0] !== 'verify')) ||
				privateJwkFields.some((name) => Object.hasOwn(entry, name))) throw new Error('Invalid public key');
			const { kid, n, e } = entry;
			const key = createPublicKey({ key: { kty: 'RSA', n, e }, format: 'jwk' });
			const { modulusLength = 0, publicExponent = 0n } = key.asymmetricKeyDetails ?? {};
			if (modulusLength < 2048 || modulusLength > 8192 || publicExponent < 3n || publicExponent % 2n === 0n) {
				throw new Error('Invalid public RSA key');
			}
			const canonical = key.export({ format: 'jwk' });
			if (canonical.n !== n || canonical.e !== e) throw new Error('Invalid public key encoding');
			ids.add(kid);
			return { kty: 'RSA', kid, n, e, use: 'sig', alg: 'RS256' };
		});
		return { keys };
	} catch {
		throw new Error('The OIDC key file must contain 1–16 public RSA signing keys with unique key IDs.');
	}
}

function assertionHeader(request: PlatformRequest | undefined, expectedHost: string): string {
	if (!request?.socket.remoteAddress || !loopbackPeers.has(request.socket.remoteAddress.toLowerCase())) {
		throw new OperatorAssertionDenied();
	}
	let host: string | undefined;
	let authorization: string | undefined;
	for (let cursor = 0; cursor + 1 < request.rawHeaders.length; cursor += 2) {
		const name = request.rawHeaders[cursor]?.toLowerCase();
		const value = request.rawHeaders[cursor + 1];
		if (name === 'host') {
			if (host !== undefined) throw new OperatorAssertionDenied();
			host = value;
		}
		if (name === 'authorization') {
			if (authorization !== undefined) throw new OperatorAssertionDenied();
			authorization = value;
		}
	}
	if (host !== expectedHost || !authorization || Buffer.byteLength(authorization, 'utf8') > maxAuthorizationBytes) {
		throw new OperatorAssertionDenied();
	}
	const token = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(authorization)?.[1];
	if (!token) throw new OperatorAssertionDenied();
	return token;
}

export async function loadOperatorAssertionVerifier(env: NodeJS.ProcessEnv = process.env): Promise<OperatorAssertionVerifier | null> {
	const mode = env.DALEEL_CONSOLE_AUTH_MODE ?? 'local';
	if (mode === 'local') return null;
	if (mode !== 'oidc-proxy') throw new Error('Set DALEEL_CONSOLE_AUTH_MODE to local or oidc-proxy.');
	const publicUrl = httpsUrl(env.ORIGIN);
	if (!publicUrl || publicUrl.origin !== env.ORIGIN) throw new Error('Set ORIGIN to the exact public HTTPS origin of the console.');
	const issuer = env.DALEEL_CONSOLE_OIDC_ISSUER;
	if (!issuer || issuer.length > 2048 || !httpsUrl(issuer)) throw new Error('Set DALEEL_CONSOLE_OIDC_ISSUER to the exact HTTPS issuer.');
	const audience = env.DALEEL_CONSOLE_OIDC_AUDIENCE;
	if (!audience || !/^[\x21-\x7e]{1,256}$/.test(audience)) throw new Error('Set DALEEL_CONSOLE_OIDC_AUDIENCE to the dedicated proxy client ID.');
	const [keyFile, mappingFile] = await Promise.all([
		readJson(env.DALEEL_CONSOLE_OIDC_JWKS_FILE, 'DALEEL_CONSOLE_OIDC_JWKS_FILE'),
		readJson(env.DALEEL_CONSOLE_OIDC_OPERATORS_FILE, 'DALEEL_CONSOLE_OIDC_OPERATORS_FILE')
	]);
	const publicKeys = parsePublicKeys(keyFile);
	const keys = createLocalJWKSet(publicKeys);
	const ids = new Set(publicKeys.keys.map((key) => key.kid));
	const operators = parseOperators(mappingFile);

	return {
		origin: publicUrl.origin,
		async verify(request, platformRequest) {
			try {
				if (new URL(request.url).origin !== publicUrl.origin) throw new OperatorAssertionDenied();
				const token = assertionHeader(platformRequest, publicUrl.host);
				const header = decodeProtectedHeader(token);
				if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !ids.has(header.kid) ||
					(header.typ !== undefined && !['jwt', 'application/jwt'].includes(header.typ.toLowerCase())) ||
					['jku', 'jwk', 'x5u', 'x5c'].some((field) => Object.hasOwn(header, field))) throw new OperatorAssertionDenied();
				const { payload } = await jwtVerify(token, keys, {
					algorithms: ['RS256'], issuer, audience, clockTolerance: clockToleranceSeconds, maxTokenAge: maxTokenAgeSeconds,
					requiredClaims: ['iss', 'aud', 'sub', 'iat', 'exp']
				});
				const { aud, azp, exp, iat, sub, token_use: tokenUse } = payload;
				if ((aud !== audience && !(Array.isArray(aud) && aud.length === 1 && aud[0] === audience)) ||
					(azp !== undefined && azp !== audience) || (tokenUse !== undefined && tokenUse !== 'id') ||
					Object.hasOwn(payload, 'scope') || Object.hasOwn(payload, 'scp') || !subject(sub) ||
					typeof iat !== 'number' || typeof exp !== 'number' || !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) ||
					iat < 0 || exp <= iat) throw new OperatorAssertionDenied();
				const operatorToken = operators.get(sub);
				if (!operatorToken) throw new OperatorAssertionDenied();
				return operatorToken;
			} catch {
				throw new OperatorAssertionDenied();
			}
		}
	};
}
