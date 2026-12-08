import process from 'node:process';
import { isReplaySnapshot, type ReplayAction, type ReplaySnapshot } from '../replay.js';

function bridgeUrl(): URL {
	const url = new URL(process.env.DALEEL_DEMO_URL || 'http://127.0.0.1:4401');
	if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
		url.username || url.password) throw new Error('The replay bridge must use a loopback HTTP origin.');
	return new URL('/api/replay', url);
}

export async function readBridge(action?: ReplayAction): Promise<ReplaySnapshot> {
	const response = await globalThis.fetch(bridgeUrl(), {
		method: action ? 'POST' : 'GET',
		headers: action ? { 'content-type': 'application/json' } : undefined,
		body: action ? JSON.stringify({ action }) : undefined,
		redirect: 'error',
		signal: AbortSignal.timeout(25_000)
	});
	if (!response.ok) {
		if (response.status === 409) throw new ReplayConflict();
		throw new Error('The replay bridge returned an unsuccessful response.');
	}
	const data: unknown = await response.json();
	if (!isReplaySnapshot(data)) throw new Error('The replay bridge returned an invalid state.');
	return data;
}

export class ReplayConflict extends Error {}
