import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { DaleelOperations, listenOperationsHttp } from '../dist/index.js';
import { OperationsStore } from '../dist/operations/store.js';
import { JOB_PATH, PROOF_PATH, signingPublicKeyHex } from '../dist/protocol.js';
import { SqliteGateStore } from '../dist/store.js';
import { createRegistrySupplierAuthority } from '../dist/supplier-authority.js';
import { createSupplierHandler, MemorySupplierStore } from '../dist/supplier.js';

const routeA = 'customer-route-a';
const routeB = 'customer-route-b';
const tenantId = 'customer-team-fixture';
const supplierToken = 'supplier-fixture-bearer-token';
const operatorToken = 'operator-fixture-bearer-token';
const intakeA = 'route-a-only-intake-fixture-key';
const intakeB = 'route-b-only-intake-fixture-key';
const entrypoint = '/v1/operations/';

const ticket = (requestId) => ({ requestId, subject: 'Synthetic support request', payload: { detail: 'synthetic-private-payload' } });

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function closeServer(server) {
  if (server?.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

class ObservableOperationsStore extends OperationsStore {
  loads = 0;
  afterLoad;

  loadClaimPayload(id, claimId) {
    const payload = super.loadClaimPayload(id, claimId);
    this.loads += 1;
    this.afterLoad?.();
    return payload;
  }
}

async function withHarness(run) {
  const store = new ObservableOperationsStore(':memory:', randomBytes(32));
  const gateStore = new SqliteGateStore(':memory:');
  const supplierStore = new SqliteGateStore(':memory:');
  const supplierDeliveries = new MemorySupplierStore();
  const keys = ['owner-a', 'owner-b', 'incorrect-test-key'].map((owner) => {
    const signingKey = generateKeyPairSync('ed25519').privateKey;
    return { owner, signingKey, keyHex: signingPublicKeyHex(signingKey) };
  });
  const [original, successor, wrong] = keys;
  const start = Date.now() - 5_000;
  const checkpoint = (height) => ({ height: String(height), hash: String(height).padStart(64, '0'), timeMs: start + height });
  const history = [
    { checkpoint: checkpoint(1), owner: original.owner, active: true, keyHex: original.keyHex, events: [] },
    { checkpoint: checkpoint(2), owner: successor.owner, active: true, keyHex: null,
      events: [{ kind: 'transfer', id: 'transfer:1', from: original.owner, to: successor.owner }] },
    { checkpoint: checkpoint(3), owner: successor.owner, active: true, keyHex: successor.keyHex,
      events: [{ kind: 'reference', id: 'binding:1', keyHex: successor.keyHex }] },
    { checkpoint: checkpoint(4), owner: successor.owner, active: true, keyHex: successor.keyHex,
      events: [
        { kind: 'transfer', id: 'transfer:2', from: successor.owner, to: original.owner },
        { kind: 'transfer', id: 'transfer:3', from: original.owner, to: successor.owner },
        { kind: 'reference', id: 'binding:2', keyHex: successor.keyHex },
      ] },
  ];
  let position = 0;
  let wrongSignature = false;
  let proofBarrier;
  let loseDeliveryReply = false;
  const chain = {
    chainId: 'ccd:fixture',
    async read(_, after, until) {
      const to = until ? history.findIndex(({ checkpoint }) => checkpoint.hash === until.hash) : position;
      const from = after ? history.findIndex(({ checkpoint }) => checkpoint.hash === after.hash) : to;
      if (from === -1 || to < from || to > position) throw new Error('Unknown test checkpoint');
      return structuredClone({ ...history[to], events: history.slice(from + 1, to + 1).flatMap(({ events }) => events) });
    },
  };
  const wire = { proofs: 0, successfulProofs: 0, deliveries: 0 };
  const receipts = [];
  let handle;
  const supplier = createServer((incoming, outgoing) => {
    if (incoming.url === PROOF_PATH) {
      wire.proofs += 1;
      outgoing.once('finish', () => { if (outgoing.statusCode === 200) wire.successfulProofs += 1; });
    }
    if (incoming.url === JOB_PATH) {
      wire.deliveries += 1;
      if (loseDeliveryReply) {
        loseDeliveryReply = false;
        const end = outgoing.end;
        outgoing.end = (...args) => outgoing.statusCode === 200 ? outgoing.destroy() : end.apply(outgoing, args);
      }
    }
    handle(incoming, outgoing);
  });
  let operationsHttp;
  try {
    const supplierOrigin = await listen(supplier);
    function offer(routeId, origin = supplierOrigin) {
      return { type: 'connect', name: routeId, supplierToken,
        policy: { routeId, action: 'classify', origin, chainId: chain.chainId, tokenId: '42', expiresAt: start + 600_000,
          enrollment: { checkpoint: history[0].checkpoint, owner: original.owner, keyHex: original.keyHex } } };
    }
    const authorities = new Map([routeA, routeB].map((id) => [id, createRegistrySupplierAuthority({
      tenantIds: [tenantId], chain, route: offer(id).policy, store: supplierStore,
    })]));
    handle = createSupplierHandler({
      origin: supplierOrigin, allowLoopbackHttp: true, accessToken: supplierToken, store: supplierDeliveries,
      authorize: (context, keyHex) => wrongSignature || authorities.get(context.routeId)?.authorize(context, keyHex) || false,
      async getSigningKey({ owner, requestId }) {
        if (proofBarrier?.requestId === requestId) {
          proofBarrier.entered.resolve();
          await proofBarrier.resume.promise;
        }
        return (wrongSignature ? wrong : owner === original.owner ? original : successor).signingKey;
      },
      executeJob(context) { receipts.push(context.requestId); },
    });
    const service = new DaleelOperations({
      mode: 'fixture', tenantId, chain, store, gateStore, allowedSupplierOrigins: [supplierOrigin],
      fixture: { stage: () => ['original', 'transferred', 'rebound', 'rebound'][position], async advance() { position += 1; } },
    });
    operationsHttp = await listenOperationsHttp({
      port: 0, service, operatorToken, intake: [{ token: intakeA, routeId: routeA }, { token: intakeB, routeId: routeB }],
    });
    const operationsOrigin = `http://127.0.0.1:${operationsHttp.address().port}`;
    async function request(endpoint, token, body) {
      const headers = { authorization: `Bearer ${token}` };
      if (body) headers['content-type'] = 'application/json';
      const response = await fetch(new URL(entrypoint + endpoint, operationsOrigin), {
        headers, ...(body && { method: 'POST', body: JSON.stringify(body) }), signal: AbortSignal.timeout(10_000),
      });
      return { status: response.status, value: await response.json() };
    }
    await run({ service, store, request, offer, successor, wire, receipts, chain, history,
      move(next) { position = next; }, useWrongSignature(next) { wrongSignature = next; },
      loseNextDeliveryReply() { loseDeliveryReply = true; },
      exportReceipt(routeId, requestId) { return supplierDeliveries.exportReceipt({ tenantId, routeId, requestId, action: 'classify' }); },
      pauseProof(requestId) {
        const entered = Promise.withResolvers();
        const resume = Promise.withResolvers();
        proofBarrier = { requestId, entered, resume };
        return { entered: entered.promise, resume: resume.resolve };
      },
    });
  } finally {
    proofBarrier?.resume.resolve();
    await Promise.all([closeServer(operationsHttp), closeServer(supplier)]);
    store.close();
    gateStore.close();
    supplierStore.close();
  }
}

function accepted(response, status = 200) {
  assert.equal(response.status, status, JSON.stringify(response.value));
  return response.value;
}

test('Operations exposes the verified catch-up checkpoint without opening a partially replayed route', async () => {
  await withHarness(async ({ service, request, store, offer, move, chain, history, wire }) => {
    accepted(await request('action', operatorToken, offer(routeA)));
    const { id } = accepted(await request('intake', intakeA, ticket('during-replay')), 201);
    move(2);
    chain.readIncremental = async (token, after) => ({
      snapshot: await chain.read(token, after, history[after.hash === history[0].checkpoint.hash ? 1 : 2].checkpoint),
      head: history[2].checkpoint,
    });
    await service.synchronize();
    const { review } = store.getRoute(routeA);
    assert.equal(review.reason, 'CHAIN_HISTORY_CATCHING_UP');
    assert.deepEqual(review.history, { checkpoint: history[1].checkpoint, target: history[2].checkpoint });
    const waiting = store.getJob(id);
    assert.equal(waiting.status, 'held');
    assert.deepEqual(waiting.result.historyTarget, history[2].checkpoint);
    assert.equal(wire.deliveries, 0);
    await service.synchronize();
    assert.equal(store.getRoute(routeA).review.history, undefined);
    assert.equal(store.getRoute(routeA).review.status, 'held');
    assert.equal(store.loads, 0);
  });
});

test('customer verifies a lost signed reply after a handover without touching the payload or supplier', async () => {
  await withHarness(async ({ service, request, offer, store, wire, receipts, loseNextDeliveryReply, exportReceipt, move }) => {
    accepted(await request('action', operatorToken, offer(routeA)));
    const { id } = accepted(await request('intake', intakeA, ticket('lost-positive-reply')), 201);
    const { id: unrelated } = accepted(await request('intake', intakeA, ticket('different-job')), 201);
    loseNextDeliveryReply();
    accepted(await request('action', operatorToken, { type: 'release', routeId: routeA, jobIds: [id] }));
    const uncertain = store.getJob(id);
    assert.equal(uncertain.status, 'uncertain');
    assert.equal(store.loads, 1);
    assert.deepEqual(receipts, ['lost-positive-reply']);
    const signature = exportReceipt(routeA, 'lost-positive-reply');
    assert.equal(typeof signature, 'string');
    move(2);
    await service.synchronize();
    assert.equal(store.getRoute(routeA).review.status, 'held');
    const action = { type: 'reconcile', jobId: id, signedReceipt: signature };
    const beforeImport = { ...wire };
    assert.equal((await request('action', intakeA, action)).status, 401);
    assert.equal((await request('action', operatorToken, { ...action, jobId: unrelated })).value.error, 'JOB_NOT_UNCERTAIN');
    assert.equal((await request('action', operatorToken, { ...action, signedReceipt: 'unverified-file' })).value.error, 'RECEIPT_UNVERIFIED');
    assert.equal(store.getJob(id).status, 'uncertain');
    accepted(await request('action', operatorToken, action));
    accepted(await request('action', operatorToken, action));
    const confirmed = store.getJob(id);
    assert.equal(confirmed.status, 'delivered');
    assert.equal(confirmed.result.receiptSource, 'supplier_signature');
    assert.equal(confirmed.result.evidenceId, uncertain.result.evidenceId);
    assert.deepEqual(confirmed.result.checkpoint, uncertain.result.checkpoint);
    assert.equal(store.auditPage({ jobId: id }).events.filter(({ type }) => type === 'job_delivered').length, 1);
    assert.equal(store.loads, 1);
    assert.deepEqual(wire, beforeImport);
  });
});

test('Operations reserves all successor approval decisions for the customer review', async () => {
  await withHarness(async ({ service, store, request, offer, successor, move, wire }) => {
    const connection = offer(routeA);
    const successorPolicy = { owner: successor.owner, keyHex: successor.keyHex, expiresAt: Date.now() + 300_000 };
    const imported = { ...connection, policy: { ...connection.policy, successor: successorPolicy } };
    assert.equal((await request('action', operatorToken, imported)).value.error, 'INVALID_CONNECTION');
    store.createRoute(imported, 'existing-route');
    await service.synchronize();
    const { id } = accepted(await request('intake', intakeA, ticket('customer-decision')), 201);
    move(2);
    await service.synchronize();
    const held = store.getRoute(routeA).review;
    assert.equal(held.reason, 'SUCCESSOR_NOT_APPROVED');
    accepted(await request('action', operatorToken, { type: 'release', routeId: routeA, jobIds: [id] }));
    assert.equal(wire.deliveries, 0);
    assert.equal(store.getJob(id).status, 'held');
    accepted(await request('action', operatorToken, { type: 'approve', routeId: routeA, reviewId: held.id, note: 'Customer reviewed the new operator' }));
    accepted(await request('action', operatorToken, { type: 'release', routeId: routeA, jobIds: [id] }));
    assert.equal(wire.deliveries, 1);
  });
});

test('a successor must prove that its supplier endpoint controls the observed key before approval', async () => {
  await withHarness(async ({ service, request, offer, store, move, useWrongSignature, wire }) => {
    accepted(await request('action', operatorToken, offer(routeA)));
    const { id } = accepted(await request('intake', intakeA, ticket('before-key-proof')), 201);
    move(2);
    await service.synchronize();
    const input = { type: 'approve', routeId: routeA, reviewId: store.getRoute(routeA).review.id, note: 'Reviewed the new supplier' };
    useWrongSignature(true);
    const denied = await request('action', operatorToken, input);
    assert.equal(denied.status, 409);
    assert.equal(denied.value.error, 'SUPPLIER_PROOF_UNVERIFIED');
    assert.equal(store.getRoute(routeA).policy.reviewedApproval, undefined);
    assert.equal(store.getJob(id).status, 'held');
    assert.equal(store.loads, 0);
    useWrongSignature(false);
    accepted(await request('action', operatorToken, input));
    assert(store.getRoute(routeA).policy.reviewedApproval);
    assert.equal(store.getJob(id).status, 'held');
    assert.equal(wire.deliveries, 0);
  });
});

test('an intake token can only enqueue on its configured route and cannot read, approve, or release', async () => {
  await withHarness(async ({ request, offer, store, wire }) => {
    accepted(await request('action', operatorToken, offer(routeA)));
    accepted(await request('action', operatorToken, offer(routeB)));
    const first = accepted(await request('intake', intakeA, ticket('same-source-id')), 201);
    const second = accepted(await request('intake', intakeB, ticket('same-source-id')), 201);
    assert.notEqual(first.id, second.id);
    assert.deepEqual(Object.keys(first).sort(), ['duplicate', 'id', 'status']);
    assert.equal(store.getJob(first.id).routeId, routeA);
    assert.equal(store.getJob(second.id).routeId, routeB);
    for (const [endpoint, action] of [
      ['snapshot'],
      ['action', { type: 'release', routeId: routeA, jobIds: [first.id] }],
      ['action', { type: 'approve', routeId: routeA, reviewId: 'review', note: 'fixture reviewer' }],
    ]) {
      const response = await request(endpoint, intakeA, action);
      assert.equal(response.status, 401);
      assert.equal(response.value.error, 'UNAUTHORIZED');
    }
    const crossRoute = await request('intake', intakeA, { ...ticket('other-route'), routeId: routeB });
    assert.equal(crossRoute.status, 400);
    assert.equal(crossRoute.value.error, 'INVALID_ACTION');
    const mixedSelection = await request('action', operatorToken, { type: 'release', routeId: routeA, jobIds: [second.id] });
    assert.equal(mixedSelection.status, 404);
    assert.equal(mixedSelection.value.error, 'JOB_NOT_FOUND');
    assert.equal(store.listJobs().length, 2);
    assert.equal(wire.deliveries, 0);
  });
});

test('connecting a supplier denies an unlisted origin and a signature made with a different runtime key', async () => {
  await withHarness(async ({ request, offer, store, wire, useWrongSignature }) => {
    let unwantedRequest = 0;
    const unlisted = createServer((_, response) => { unwantedRequest += 1; response.writeHead(404).end(); });
    try {
      const unlistedOrigin = await listen(unlisted);
      const denied = await request('action', operatorToken, offer(routeA, unlistedOrigin));
      assert.equal(denied.status, 409);
      assert.equal(denied.value.error, 'ORIGIN_NOT_ALLOWED');
      assert.equal(unwantedRequest, 0);
      assert.equal(wire.proofs, 0);
    } finally {
      await closeServer(unlisted);
    }
    useWrongSignature(true);
    const invalid = await request('action', operatorToken, offer(routeA));
    assert.equal(invalid.status, 409);
    assert.equal(invalid.value.error, 'SUPPLIER_PROOF_UNVERIFIED');
    assert.equal(wire.proofs, 1);
    assert.equal(wire.successfulProofs, 1);
    assert.equal(store.listRoutes().length, 0);
    useWrongSignature(false);
    const connected = accepted(await request('action', operatorToken, offer(routeA)));
    assert.equal(connected.snapshot.routes.length, 1);
    assert(!JSON.stringify(connected).includes(supplierToken));
  });
});

test('nested offer extensions are rejected before any unrecognized credential can reach a route snapshot', async () => {
  await withHarness(async ({ request, offer, store, wire }) => {
    const misplaced = 'credential-mistakenly-attached-to-offer';
    const canonical = offer(routeA);
    for (const place of [
      (policy) => { policy.accessToken = misplaced; },
      (policy) => { policy.enrollment.accessToken = misplaced; },
      (policy) => { policy.enrollment.checkpoint.accessToken = misplaced; },
    ]) {
      const malformed = structuredClone(canonical);
      place(malformed.policy);
      const result = await request('action', operatorToken, malformed);
      assert.equal(result.status, 400);
      assert.equal(result.value.error, 'INVALID_CONNECTION');
      assert(!JSON.stringify(result.value).includes(misplaced));
    }
    assert.equal(wire.proofs, 0);
    assert.equal(store.listRoutes().length, 0);
    const connected = accepted(await request('action', operatorToken, canonical));
    assert.equal(connected.snapshot.routes.length, 1);
    assert(!JSON.stringify(connected).includes(misplaced));
  });
});

test('a route paused while waiting for its real supplier proof reaches neither payload decryption nor the delivery endpoint', async () => {
  await withHarness(async ({ request, offer, store, wire, pauseProof }) => {
    accepted(await request('action', operatorToken, offer(routeA)));
    const job = accepted(await request('intake', intakeA, ticket('pause-before-load')), 201);
    const barrier = pauseProof('pause-before-load');
    const releasing = request('action', operatorToken, { type: 'release', routeId: routeA, jobIds: [job.id] });
    // Observe the rejection immediately if the fixture times out before reaching the proof barrier.
    void releasing.catch(() => {});
    try {
      await Promise.race([barrier.entered, releasing.then(() => assert.fail('Release completed before the proof barrier'))]);
      const paused = accepted(await request('action', operatorToken, { type: 'pause', routeId: routeA, paused: true, note: 'Pause before decrypting' }));
      assert.equal(paused.snapshot.routes[0].paused, true);
    } finally {
      barrier.resume();
    }
    const result = accepted(await releasing);
    assert.equal(result.snapshot.jobs[0].status, 'held');
    assert.equal(result.snapshot.jobs[0].result.reason, 'LOCAL_RELEASE_PAUSED');
    assert.equal(store.loads, 0);
    assert.equal(wire.deliveries, 0);
  });
});

test('a pause that arrives after the job is materialized still blocks the encrypted network send', async () => {
  await withHarness(async ({ request, offer, store, wire }) => {
    accepted(await request('action', operatorToken, offer(routeA)));
    const job = accepted(await request('intake', intakeA, ticket('pause-before-send')), 201);
    store.afterLoad = () => {
      const version = store.getRoute(routeA).version;
      assert.equal(store.setPaused(routeA, version, true, 'operator', 'Pause before sending'), true);
    };
    const result = accepted(await request('action', operatorToken, { type: 'release', routeId: routeA, jobIds: [job.id] }));
    assert.equal(result.snapshot.jobs[0].result.reason, 'LOCAL_RELEASE_PAUSED');
    assert.equal(store.loads, 1);
    assert.equal(wire.deliveries, 0);
  });
});

test('a manual approval cannot authorize the same owner and key after a finalized round-trip transfer', async () => {
  await withHarness(async ({ request, offer, store, move, wire, receipts }) => {
    accepted(await request('action', operatorToken, offer(routeA)));
    move(2);
    const observe = async () => accepted(await request('action', operatorToken, { type: 'observe', routeId: routeA })).snapshot.routes[0].review;
    const release = async (id) => accepted(await request('action', operatorToken, { type: 'release', routeId: routeA, jobIds: [id] })).snapshot;
    const firstReview = await observe();
    assert.equal(firstReview.status, 'held');
    accepted(await request('action', operatorToken, { type: 'approve', routeId: routeA, reviewId: firstReview.id, note: 'Verified successor and key' }));
    const first = accepted(await request('intake', intakeA, ticket('confirmed-epoch')), 201);
    assert.equal((await release(first.id)).jobs.find(({ id }) => id === first.id).status, 'delivered');
    move(3);
    const after = await observe();
    assert.equal(after.owner, firstReview.owner);
    assert.equal(after.keyHex, firstReview.keyHex);
    assert.notEqual(after.custodyEpoch, firstReview.custodyEpoch);
    assert.equal(after.status, 'held');
    assert.equal(after.reason, 'REVIEW_APPROVAL_CHANGED');
    const stale = await request('action', operatorToken, { type: 'approve', routeId: routeA, reviewId: firstReview.id, note: 'Previous review' });
    assert.equal(stale.status, 409);
    assert.equal(stale.value.error, 'STALE_REVIEW');
    const second = accepted(await request('intake', intakeA, ticket('old-approval')), 201);
    assert.equal((await release(second.id)).jobs.find(({ id }) => id === second.id).status, 'held');
    assert.deepEqual(receipts, ['confirmed-epoch']);
    assert.equal(store.loads, 1);
    assert.equal(wire.deliveries, 1);
  });
});
