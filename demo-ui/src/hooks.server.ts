import type { Handle } from '@sveltejs/kit/hooks';
import { isSameOriginOperationsRead, readOperationsOperator } from './lib/server/operations-bridge.js';
import { loadOperatorAssertionVerifier } from './lib/server/operator-assertion.js';

const invalidConfiguration = Symbol('invalid Operations authentication configuration');
const assertionVerifier = loadOperatorAssertionVerifier().catch((): typeof invalidConfiguration => invalidConfiguration);
const noStore = { 'cache-control': 'no-store' };

export const handle: Handle = async ({ event, resolve }) => {
	const route = event.route.id ?? '';
	const isRead = event.request.method === 'GET' || event.request.method === 'HEAD';
	const isOperationsApi = route === '/api/operations' || route.startsWith('/api/operations/');
	const isOperationsPage = route === '/operations' || route.startsWith('/operations/');
	const isDemo = route === '/replay' || route === '/api/replay';
	if (!isOperationsApi && !isOperationsPage && !isDemo) return resolve(event);

	const deny = (status: number, message: string) => isOperationsApi
		? Response.json({ error: message }, { status, headers: noStore })
		: new Response(message, { status, headers: noStore });
	const verifier = await assertionVerifier;
	if (verifier === null) return resolve(event);
	if (isDemo) return deny(404, 'Page unavailable.');
	if (verifier === invalidConfiguration) return deny(503, 'Operations sign-in is unavailable.');

	const { origin } = verifier;
	const requestOrigin = event.request.headers.get('origin');
	const allowedOrigin = requestOrigin === origin || (isRead && requestOrigin === null);
	if (!allowedOrigin) return deny(403, 'Use the Operations console to make this request.');
	if (isOperationsApi && isRead && !isSameOriginOperationsRead(event.request.headers, origin)) {
		return deny(403, 'Use the Operations console to make this request.');
	}

	let bearer: string;
	try {
		bearer = await verifier.verify(event.request, event.platform?.req);
	} catch {
		return deny(403, 'Operator sign-in required.');
	}

	try {
		const identity = await readOperationsOperator(bearer);
		if (identity.id === 'legacy') return deny(403, 'A named Operations operator is required.');
		event.locals.operationsProxy = { bearer, identity };
	} catch {
		return deny(503, 'The named Operations operator is unavailable.');
	}
	return resolve(event);
};
