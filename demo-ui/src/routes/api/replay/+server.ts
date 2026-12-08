import { json } from '@sveltejs/kit';
import { isReplayAction } from '../../../lib/replay.js';
import { readBridge, ReplayConflict } from '../../../lib/server/bridge.js';
import type { RequestHandler } from './$types';

const noCache = { 'cache-control': 'no-store' };
const unavailable = () => json({ error: 'The Daleel replay bridge is unavailable.' }, { status: 503, headers: noCache });

export const GET: RequestHandler = async () => {
	try {
		return json(await readBridge(), { headers: noCache });
	} catch {
		return unavailable();
	}
};

export const POST: RequestHandler = async ({ request, url }) => {
	if (request.headers.get('origin') !== url.origin) {
		return json({ error: 'Open the console on this origin to control the replay.' }, { status: 403, headers: noCache });
	}
	if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) {
		return json({ error: 'Send a JSON replay action.' }, { status: 415, headers: noCache });
	}

	let action: unknown;
	try {
		const body: unknown = await request.json();
		if (body && typeof body === 'object' && 'action' in body) action = body.action;
	} catch {
		return json({ error: 'The replay action is invalid.' }, { status: 400, headers: noCache });
	}
	if (!isReplayAction(action)) return json({ error: 'Unknown replay action.' }, { status: 400, headers: noCache });

	try {
		return json(await readBridge(action), { headers: noCache });
	} catch (error) {
		if (error instanceof ReplayConflict) {
			return json({ error: 'The replay state changed. Refresh the console and try again.' }, { status: 409, headers: noCache });
		}
		return unavailable();
	}
};
