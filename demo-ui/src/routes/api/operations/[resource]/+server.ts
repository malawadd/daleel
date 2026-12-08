import { json } from '@sveltejs/kit';
import { evidenceFilename } from '../../../../lib/operations.js';
import {
	isOperationsReadAllowed, OperationsBridgeError, readAuditQuery, readEvidenceQuery, readOperationsAudit,
	readOperationsEvidence, readOperationsFleet, readOperationsOperator, readOperationsQueue, readQueueQuery
} from '../../../../lib/server/operations-bridge.js';
import type { RequestHandler } from './$types';

const noCache = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };

function failure(status: number, message: string) {
	return json({ error: message }, { status, headers: noCache });
}

export const GET: RequestHandler = async ({ params, url, request, getClientAddress, locals }) => {
	if (!locals.operationsProxy && !isOperationsReadAllowed(url, request.headers, getClientAddress)) return failure(403, 'Open the Daleel operations console on this computer.');
	const bearer = locals.operationsProxy?.bearer;
	try {
		if (params.resource === 'queue') {
			return json(await readOperationsQueue(readQueueQuery(url.searchParams), bearer), { headers: noCache });
		}
		if (params.resource === 'audit') {
			return json(await readOperationsAudit(readAuditQuery(url.searchParams), bearer), { headers: noCache });
		}
		if (params.resource === 'fleet') {
			if (url.search) return failure(400, 'The supplier summary does not take filters.');
			return json(await readOperationsFleet(bearer), { headers: noCache });
		}
		if (params.resource === 'operator') {
			if (url.search) return failure(400, 'Operator identity does not take filters.');
			return json(locals.operationsProxy?.identity ?? await readOperationsOperator(), { headers: noCache });
		}
		if (params.resource === 'evidence') {
			const query = readEvidenceQuery(url.searchParams);
			const filename = evidenceFilename(query.routeId, query.approvalEventId);
			return json(await readOperationsEvidence(query, bearer), { headers: { ...noCache, 'content-disposition': `attachment; filename="${filename}"` } });
		}
		return failure(404, 'Operations resource unavailable.');
	} catch (cause) {
		return cause instanceof OperationsBridgeError
			? failure(cause.status, cause.message)
			: failure(503, 'The Daleel operations service is unavailable.');
	}
};
