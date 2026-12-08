import { error } from '@sveltejs/kit';
import { defaultOperationsRoute, readWorkspaceScope } from '../../lib/operations.js';
import { isLocalOperationsConsole, OperationsBridgeError, operationsLoopbackOrigin, readOperationsWorkspace, readOperationsFleet, readOperationsOperator, readOperationsQueue } from '../../lib/server/operations-bridge.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ url, request, getClientAddress, setHeaders, locals }) => {
	if (!locals.operationsProxy && !isLocalOperationsConsole(url, request.headers, getClientAddress)) error(403, 'Open the Daleel operations console on this computer.');
	const bearer = locals.operationsProxy?.bearer;
	const proxyMode = locals.operationsProxy !== undefined;
	setHeaders({ 'cache-control': 'no-store' });
	const scope = readWorkspaceScope(url.searchParams);
	const status = scope.filter === 'all' ? undefined : scope.filter;
	const queue = (routeId: string) => readOperationsQueue({ routeId, status }, bearer, request.signal).catch(() => null);
	const explicitQueue = scope.view === 'queue' && scope.routeId ? queue(scope.routeId) : undefined;
	try {
		const [snapshot, initialFleet, operator] = await Promise.all([
			readOperationsWorkspace(bearer, request.signal),
			scope.view === 'overview' ? readOperationsFleet(bearer, request.signal).catch(() => null) : null,
			locals.operationsProxy?.identity ?? readOperationsOperator(bearer, request.signal).catch(() => null)
		]);
		const route = snapshot.routes.find((entry) => entry.id === scope.routeId) ?? defaultOperationsRoute(snapshot.routes);
		const initialQueue = scope.view === 'queue' && route
			? await (explicitQueue && route.id === scope.routeId ? explicitQueue : queue(route.id))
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
