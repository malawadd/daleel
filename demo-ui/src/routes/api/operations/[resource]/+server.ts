import { json } from '@sveltejs/kit';
import { evidenceFilename } from '../../../../lib/operations.js';
import {
	isOperationsReadAllowed, OperationsBridgeError, readAuditQuery, readEvidenceRoute, readOperationsAudit,
	readOperationsEvidence, readOperationsQueue, readQueueQuery
} from '../../../../lib/server/operations-bridge.js';
import type { RequestHandler } from './$types';

const noCache = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };

function failure(status: number, message: string) {
	return json({ error: message }, { status, headers: noCache });
}

export const GET: RequestHandler = async ({ params, url, request, getClientAddress }) => {
	if (!isOperationsReadAllowed(url, request.headers, getClientAddress)) return failure(403, 'Open the Daleel operations console on this computer.');
	try {
		if (params.resource === 'queue') {
			return json(await readOperationsQueue(readQueueQuery(url.searchParams)), { headers: noCache });
		}
		if (params.resource === 'audit') {
			return json(await readOperationsAudit(readAuditQuery(url.searchParams)), { headers: noCache });
		}
		if (params.resource === 'evidence') {
			const routeId = readEvidenceRoute(url.searchParams);
			const filename = evidenceFilename(routeId);
			return json(await readOperationsEvidence(routeId), { headers: { ...noCache, 'content-disposition': `attachment; filename="${filename}"` } });
		}
		return failure(404, 'Operations resource unavailable.');
	} catch (cause) {
		return cause instanceof OperationsBridgeError
			? failure(cause.status, cause.message)
			: failure(503, 'The Daleel operations service is unavailable.');
	}
};
