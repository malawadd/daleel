import { error } from '@sveltejs/kit';
import { defaultOperationsRoute, readWorkspaceScope } from '../../lib/operations.js';
import { isLocalOperationsConsole, OperationsBridgeError, operationsLoopbackOrigin, readOperations, readOperationsFleet, readOperationsOperator, readOperationsQueue } from '../../lib/server/operations-bridge.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ url, request, getClientAddress, setHeaders, locals }) => {
	if (!locals.operationsProxy && !isLocalOperationsConsole(url, request.headers, getClientAddress)) error(403, 'Open the Daleel operations console on this computer.');
	const bearer = locals.operationsProxy?.bearer;
	const proxyMode = locals.operationsProxy !== undefined;
	setHeaders({ 'cache-control': 'no-store' });
	const scope = readWorkspaceScope(url.searchParams);
	try {
		const [snapshot, initialFleet, operator] = await Promise.all([
			readOperations(bearer),
			scope.view === 'overview' ? readOperationsFleet(bearer).catch(() => null) : null,
			locals.operationsProxy?.identity ?? readOperationsOperator().catch(() => null)
		]);
		const route = snapshot.routes.find((entry) => entry.id === scope.routeId) ?? defaultOperationsRoute(snapshot.routes);
		const initialQueue = scope.view === 'queue' && route
			? await readOperationsQueue({ routeId: route.id, status: scope.filter === 'all' ? undefined : scope.filter }, bearer).catch(() => null)
			: null;
		return { snapshot, scope, initialQueue, initialQueueRouteId: route?.id, initialFleet, operator, proxyMode,
			intakeOrigin: proxyMode ? null : operationsLoopbackOrigin(), offlineMessage: null };
	} catch (failure) {
		return {
			snapshot: null,
			scope,
			initialQueue: null,
			initialQueueRouteId: undefined,
			initialFleet: null,
			operator: null,
			proxyMode,
			intakeOrigin: null,
			offlineMessage: failure instanceof OperationsBridgeError ? failure.message : 'Start the Daleel operations service, then try again.'
		};
	}
};
