import { error } from '@sveltejs/kit';
import { isLocalOperationsConsole, OperationsBridgeError, readOperations } from '../../lib/server/operations-bridge.js';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ url, request, getClientAddress, setHeaders }) => {
	if (!isLocalOperationsConsole(url, request.headers, getClientAddress)) error(403, 'Open the Daleel operations console on this computer.');
	setHeaders({ 'cache-control': 'no-store' });
	try {
		return { snapshot: await readOperations(), offlineMessage: null };
	} catch (failure) {
		return {
			snapshot: null,
			offlineMessage: failure instanceof OperationsBridgeError ? failure.message : 'Start the Daleel operations service, then try again.'
		};
	}
};
