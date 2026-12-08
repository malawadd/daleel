import { error } from '@sveltejs/kit';
import { defaultOperationsRoute, readWorkspaceScope } from '../../lib/operations.js';
import { isLocalOperationsConsole, OperationsBridgeError, readOperations, readOperationsFleet, readOperationsOperator, readOperationsQueue } from '../../lib/server/operations-bridge.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ url, request, getClientAddress, setHeaders }) => {
	if (!isLocalOperationsConsole(url, request.headers, getClientAddress)) error(403, 'Open the Daleel operations console on this computer.');
	setHeaders({ 'cache-control': 'no-store' });
	const scope = readWorkspaceScope(url.searchParams);
	try {
		const [snapshot, initialFleet, operator] = await Promise.all([
			readOperations(), scope.view === 'overview' ? readOperationsFleet().catch(() => null) : null, readOperationsOperator().catch(() => null)
		]);
		const route = snapshot.routes.find((entry) => entry.id === scope.routeId) ?? defaultOperationsRoute(snapshot.routes);
		const initialQueue = scope.view === 'queue' && route
			? await readOperationsQueue({ routeId: route.id, status: scope.filter === 'all' ? undefined : scope.filter }).catch(() => null)
			: null;
		return { snapshot, scope, initialQueue, initialQueueRouteId: route?.id, initialFleet, operator, offlineMessage: null };
	} catch (failure) {
		return {
			snapshot: null,
			scope,
			initialQueue: null,
			initialQueueRouteId: undefined,
			initialFleet: null,
			operator: null,
			offlineMessage: failure instanceof OperationsBridgeError ? failure.message : 'Start the Daleel operations service, then try again.'
		};
	}
};
