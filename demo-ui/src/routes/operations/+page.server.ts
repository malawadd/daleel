import { error } from '@sveltejs/kit';
import { defaultOperationsRoute } from '../../lib/operations.js';
import { isLocalOperationsConsole, OperationsBridgeError, readOperations, readOperationsQueue } from '../../lib/server/operations-bridge.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ url, request, getClientAddress, setHeaders }) => {
	if (!isLocalOperationsConsole(url, request.headers, getClientAddress)) error(403, 'Open the Daleel operations console on this computer.');
	setHeaders({ 'cache-control': 'no-store' });
	try {
		const snapshot = await readOperations();
		const route = defaultOperationsRoute(snapshot.routes);
		const initialQueue = route ? await readOperationsQueue({ routeId: route.id }).catch(() => null) : null;
		return { snapshot, initialQueue, offlineMessage: null };
	} catch (failure) {
		return {
			snapshot: null,
			initialQueue: null,
			offlineMessage: failure instanceof OperationsBridgeError ? failure.message : 'Start the Daleel operations service, then try again.'
		};
	}
};
