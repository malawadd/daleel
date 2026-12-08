import { json } from '@sveltejs/kit';
import { isCompactSupplierReceipt, isOpsAction } from '../../../lib/operations.js';
import { isLocalOperationsConsole, isOperationsReadAllowed, OperationsBridgeError, readOperations, writeOperations } from '../../../lib/server/operations-bridge.js';
import type { RequestHandler } from './$types';

const noCache = { 'cache-control': 'no-store' };

function failure(status: number, message: string) {
	return json({ error: message }, { status, headers: noCache });
}

function bridgeFailure(cause: unknown) {
	return cause instanceof OperationsBridgeError
		? failure(cause.status, cause.message)
		: failure(503, 'The Daleel operations service is unavailable.');
}

export const GET: RequestHandler = async ({ url, request, getClientAddress, locals }) => {
	if (!locals.operationsProxy && !isOperationsReadAllowed(url, request.headers, getClientAddress)) return failure(403, 'Open the Daleel operations console on this computer.');
	try {
		return json(await readOperations(locals.operationsProxy?.bearer), { headers: noCache });
	} catch (cause) {
		return bridgeFailure(cause);
	}
};

export const POST: RequestHandler = async ({ request, url, getClientAddress, locals }) => {
	if ((!locals.operationsProxy && !isLocalOperationsConsole(url, request.headers, getClientAddress)) || request.headers.get('origin') !== url.origin) {
		return failure(403, 'Use the Daleel operations console to make changes.');
	}
	if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) {
		return failure(415, 'Send the action as JSON.');
	}
	let action: unknown;
	try {
		const maximum = 96 * 1024;
		if (Number(request.headers.get('content-length')) > maximum) return failure(413, 'This request is too large.');
		const body = await request.text();
		if (Buffer.byteLength(body) > maximum) return failure(413, 'This request is too large.');
		action = JSON.parse(body);
	} catch {
		return failure(400, 'The operations action is invalid.');
	}
	if (!isOpsAction(action)) return failure(400, 'Unknown operations action.');
	if (action.type === 'reconcile' && !isCompactSupplierReceipt(action.signedReceipt)) return failure(400, 'Choose a signed supplier receipt file up to 8 KiB.');
	try {
		return json(await writeOperations(action, locals.operationsProxy?.bearer), { headers: noCache });
	} catch (cause) {
		return bridgeFailure(cause);
	}
};
