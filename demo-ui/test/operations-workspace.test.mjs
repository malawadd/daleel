import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createServer as createViteServer } from 'vite';

const bearer = 'fixture-workspace-named-reader-0123456789';
const identity = { id: 'console-observer', role: 'observer', allowedActions: [] };
const pageOrigin = 'http://127.0.0.1:8123';
const workspaceRevision = 'r'.repeat(43);
const statuses = { queued: 0, held: 1, dispatching: 0, delivered: 0, uncertain: 0, closed: 0 };
const routes = ['first-route', 'selected-route'].map((id) => ({ id, name: id, paused: false, policy: { enrollment: {} } }));

test('a Testnet workspace loads its exact queue in parallel and proxies scoped operator reads', { timeout: 15_000 }, async (t) => {
	const app = await createViteServer({
		root: resolve(import.meta.dirname, '..'), configFile: false, appType: 'custom',
		server: { middlewareMode: true, hmr: false },
	});
	t.after(() => app.close());
	const { load } = await app.ssrLoadModule('/src/routes/operations/+page.server.ts');
	const { GET } = await app.ssrLoadModule('/src/routes/api/operations/[resource]/+server.ts');
	const requests = [];
	const explicitQueueStarted = Promise.withResolvers();
	const releaseSnapshot = Promise.withResolvers();
	const changeStarted = Promise.withResolvers();
	const changeClosed = Promise.withResolvers();
	let holdSnapshot = true;
	const backend = createServer(async (request, response) => {
		if (request.headers.authorization !== 'Bearer ' + bearer) {
			response.writeHead(401, { 'content-type': 'application/json' });
			response.end('{}');
			return;
		}
		const url = new URL(request.url, pageOrigin);
		requests.push(url.pathname + url.search);
		response.setHeader('content-type', 'application/json');
		if (url.pathname === '/v1/operations/snapshot') {
			if (holdSnapshot) await releaseSnapshot.promise;
			response.end(JSON.stringify({ mode: 'testnet', routes, jobs: [], audit: [] }));
			return;
		}
		if (url.pathname === '/v1/operations/queue') {
			const routeId = url.searchParams.get('routeId');
			if (routeId === 'selected-route') explicitQueueStarted.resolve();
			response.end(JSON.stringify({ counts: statuses, nextCursor: null, jobs: [{
				id: routeId, routeId, requestId: 'test:request', subject: 'From ' + routeId, status: 'held', updatedAt: 10,
			}] }));
			return;
		}
		if (url.pathname === '/v1/operations/changes') {
			if (url.searchParams.has('after')) {
				response.once('close', changeClosed.resolve);
				changeStarted.resolve();
			} else response.end(JSON.stringify({ revision: workspaceRevision }));
			return;
		}
		response.statusCode = 404;
		response.end('{}');
	});
	await new Promise((ready) => backend.listen(0, '127.0.0.1', ready));
	const priorUrl = process.env.DALEEL_OPERATIONS_URL;
	process.env.DALEEL_OPERATIONS_URL = 'http://127.0.0.1:' + backend.address().port;
	t.after(async () => {
		releaseSnapshot.resolve();
		if (priorUrl === undefined) delete process.env.DALEEL_OPERATIONS_URL;
		else process.env.DALEEL_OPERATIONS_URL = priorUrl;
		await new Promise((done) => backend.close(done));
	});
	const read = (routeId) => {
		const url = new URL('/operations?route=' + routeId + '&status=held', pageOrigin);
		return load({
			url, request: new Request(url), getClientAddress: () => '127.0.0.1',
			locals: { operationsProxy: { bearer, identity } }, setHeaders() {},
		});
	};

	const pending = read('selected-route');
	const timeout = new AbortController();
	try {
		await Promise.race([
			explicitQueueStarted.promise,
			delay(4_000, undefined, { signal: timeout.signal }).then(() => { throw new Error('Queue waited on the snapshot'); }),
		]);
	} finally {
		timeout.abort();
		releaseSnapshot.resolve();
	}
	const explicit = await pending;
	assert.equal(explicit.initialQueueRouteId, 'selected-route');
	assert.equal(explicit.initialQueue.jobs[0].subject, 'From selected-route');
	assert.equal(explicit.operator, identity);
	assert.deepEqual(new Set(requests), new Set([
		'/v1/operations/snapshot?summary=workspace',
		'/v1/operations/queue?routeId=selected-route&status=held',
	]));
	assert.equal(requests.length, 2);

	holdSnapshot = false;
	requests.length = 0;
	const fallback = await read('unknown-route');
	assert.equal(fallback.initialQueueRouteId, 'first-route');
	assert.equal(fallback.initialQueue.jobs[0].subject, 'From first-route');
	assert.deepEqual(new Set(requests), new Set([
		'/v1/operations/snapshot?summary=workspace',
		'/v1/operations/queue?routeId=unknown-route&status=held',
		'/v1/operations/queue?routeId=first-route&status=held',
	]));
	assert.equal(requests.length, 3);

	const change = (query = '', options = {}) => {
		const url = new URL('/api/operations/changes' + query, pageOrigin);
		return GET({
			url, params: { resource: 'changes' }, request: new Request(url, { signal: options.signal }),
			getClientAddress: () => options.host ?? '127.0.0.1',
			locals: options.host ? {} : { operationsProxy: { bearer, identity } },
		});
	};
	requests.length = 0;
	assert.equal((await change('', { host: '192.0.2.5' })).status, 403);
	assert.equal((await change('?after=' + workspaceRevision + '&after=' + workspaceRevision)).status, 400);
	assert.deepEqual(requests, []);
	const hint = await change();
	assert.equal(hint.headers.get('cache-control'), 'no-store');
	assert.deepEqual(await hint.json(), { revision: workspaceRevision });

	const abort = new AbortController();
	const waiting = change('?after=' + workspaceRevision, { signal: abort.signal });
	await changeStarted.promise;
	abort.abort();
	assert.equal((await waiting).status, 503);
	await changeClosed.promise;
});
