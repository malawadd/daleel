import { json } from '@sveltejs/kit';
import { evidenceFilename, type OperationsLiveWorkspace } from '../../../../lib/operations.js';
import { isOperationsWorkspaceRevision } from '../../../../../../src/operations/types.js';
import {
	isOperationsReadAllowed, OperationsBridgeError, readAuditQuery, readEvidenceQuery, readJobQuery, readLiveWorkspaceQuery,
	readOperationsWorkspace, readOperationsAudit, readOperationsEvidence, readOperationsFleet, readOperationsJob, readOperationsOperator, readOperationsQueue, readQueueQuery, readWorkspaceChange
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
		if (params.resource === 'changes') {
			const { searchParams } = url;
			const after = searchParams.get('after');
			if (searchParams.size > 0 && (searchParams.size !== 1 || !isOperationsWorkspaceRevision(after))) {
				return failure(400, 'Use one valid workspace revision.');
			}
			const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]);
			return json({ revision: await readWorkspaceChange(after, signal, bearer) }, { headers: noCache });
		}
		if (params.resource === 'live') {
			const scope = readLiveWorkspaceQuery(url.searchParams);
			const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5_000)]);
			const [snapshot, operator, queue, fleet] = await Promise.all([
				readOperationsWorkspace(bearer, signal),
				locals.operationsProxy?.identity ?? readOperationsOperator(bearer, signal).catch(() => null),
				scope.view === 'queue' && scope.queue ? readOperationsQueue(scope.queue, bearer, signal).catch(() => null) : null,
				scope.view === 'overview' ? readOperationsFleet(bearer, signal).catch(() => null) : null
			]);
			return json({ snapshot, operator, queue, fleet } satisfies OperationsLiveWorkspace, { headers: noCache });
		}
		if (params.resource === 'queue') {
			return json(await readOperationsQueue(readQueueQuery(url.searchParams), bearer), { headers: noCache });
		}
		if (params.resource === 'job') {
			return json(await readOperationsJob(readJobQuery(url.searchParams), bearer), { headers: noCache });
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
