import type { PageServerLoad } from './$types';
import { readBridge } from '../../lib/server/bridge.js';

export const load: PageServerLoad = async ({ setHeaders }) => {
	setHeaders({ 'cache-control': 'no-store' });
	try {
		return { snapshot: await readBridge() };
	} catch {
		return { snapshot: null };
	}
};
