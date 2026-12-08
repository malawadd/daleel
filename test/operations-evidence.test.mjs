import assert from 'node:assert/strict';
import test from 'node:test';
import { createHandoverEvidenceSigner, verifyHandoverEvidence } from '../dist/operations/evidence.js';
import { OperationsStore } from '../dist/operations/store.js';

const storageKey = Buffer.alloc(32, 11);
const storeSalt = Buffer.alloc(32, 12);
const chainCheckpoint = { height: '442', hash: 'a'.repeat(64), timeMs: 950 };
const binding = {
  checkpoint: chainCheckpoint,
  owner: 'reviewed-successor',
  keyHex: 'b'.repeat(64),
  custodyEpoch: 'transfer:442:5',
  bindingRevision: 'reference:442:6',
  expiresAt: 10_000,
};

const audit = (id, type, fields = {}) => ({
  id, type, at: 1000 + id, actor: 'private-actor-name', routeId: 'customer-route', ...fields,
});

const job = (id, updatedAt, fields = {}) => ({
  id, updatedAt, routeId: 'customer-route', requestId: 'internal-customer-reference', subject: 'internal-invoice-number',
  payload: { privateField: 'unreleased-customer-body' }, attempts: 1, createdAt: 1000, ...fields,
});

function input(overrides = {}) {
  return {
    mode: 'testnet', exportedAt: 2000,
    route: {
      id: 'customer-route', name: 'internal-route-name', supplierToken: 'hidden-supplier-token',
      policy: {
        routeId: 'customer-route', action: 'order.submit', chainId: 'concordium-testnet', tokenId: '77',
        origin: 'https://supplier.example', reviewedApproval: { ...binding, owner: 'later-owner' },
      },
    },
    approvalEvent: audit(5, 'successor_approved', {
      evidenceId: 'review-evidence', approval: {
        ...binding, checkpoint: { ...chainCheckpoint, injected: 'never-exported' },
      },
      note: 'buying-team-private-note',
    }),
    events: [],
    jobs: [],
    ...overrides,
  };
}

test('signing is deterministic per deployment, with distinct pinned deployment identities', () => {
  const signer = createHandoverEvidenceSigner(storageKey, storeSalt);
  const sameDeployment = createHandoverEvidenceSigner(Buffer.from(storageKey), Buffer.from(storeSalt));
  const secondDeployment = createHandoverEvidenceSigner(storageKey, Buffer.alloc(32, 13));
  const signed = signer.sign(input());
  assert.match(signed.fingerprint, /^sha256:[a-f0-9]{64}$/);
  assert.equal(signed.fingerprint, signer.fingerprint);
  assert.deepEqual(signed, sameDeployment.sign(input()));
  assert.notEqual(secondDeployment.fingerprint, signer.fingerprint);
  assert.throws(() => verifyHandoverEvidence(signed, secondDeployment.fingerprint), /fingerprint mismatch/);
  assert.throws(() => createHandoverEvidenceSigner(storageKey, Buffer.alloc(12)), /Invalid handover evidence signing key/);
  assert.deepEqual(verifyHandoverEvidence(signed, signer.fingerprint), verifyHandoverEvidence(signed));
});

test('exports the selected historical approval and only scoped observations and outcome metadata', () => {
  const signer = createHandoverEvidenceSigner(storageKey, storeSalt);
  const signed = signer.sign(input({
    previousBinding: {
      source: 'prior_approval', owner: binding.owner, keyHex: 'c'.repeat(64), privateField: 'private-prior-binding',
      checkpoint: { ...chainCheckpoint, height: '441', injected: 'never-exported-from-prior' },
    },
    events: [
      audit(2, 'release_started', { jobId: 'previous' }),
      audit(6, 'job_delivered', { jobId: 'previous', evidenceId: 'old' }),
      audit(7, 'release_started', { jobId: 'supplier-accepted' }),
      audit(8, 'job_delivered', { jobId: 'supplier-accepted', evidenceId: 'observed-accepted', note: 'private-result-note' }),
      audit(9, 'release_started', { jobId: 'manually-confirmed' }),
      audit(10, 'job_uncertain', { jobId: 'manually-confirmed', evidenceId: 'ambiguous-send' }),
      audit(11, 'job_resolved', { jobId: 'manually-confirmed', evidenceId: 'ambiguous-send' }),
      audit(12, 'future_event', { note: 'invented-input' }),
      audit(13, 'route_paused', { routeId: 'other-route' }),
      audit(14, 'successor_approved', { approval: { ...binding, owner: 'later-owner' } }),
      audit(15, 'route_resumed'),
    ],
    jobs: [
      job('previous', 1006, { status: 'delivered', result: { status: 'delivered', evidenceId: 'old', receiptId: 'prior-receipt' } }),
      job('supplier-accepted', 1007, {
        status: 'delivered', result: { status: 'delivered', evidenceId: 'observed-accepted', receiptId: 'supplier-opaque-receipt' },
      }),
      job('manually-confirmed', 1010, {
        status: 'delivered', result: { status: 'uncertain', evidenceId: 'ambiguous-send', reason: 'private-vendor-response' },
        resolution: { outcome: 'completed', note: 'private-resolution-note', receiptId: 'private-manual-value', resolvedAt: 1010 },
      }),
    ],
  }));
  const document = verifyHandoverEvidence(signed, signer.fingerprint);
  assert.deepEqual(document.approval.binding, {
    source: 'concordium_finalized_observation',
    owner: binding.owner,
    keyHex: binding.keyHex,
    custodyEpoch: binding.custodyEpoch,
    bindingRevision: binding.bindingRevision,
    checkpoint: chainCheckpoint,
  });
  assert.equal(document.approval.source, 'local_operations_audit');
  assert.deepEqual(document.approval.previousBinding, {
    source: 'prior_approval', owner: binding.owner, keyHex: 'c'.repeat(64),
    checkpoint: { ...chainCheckpoint, height: '441' },
  });
  assert.equal(document.timeline.source, 'local_operations_audit');
  assert.equal(document.timeline.throughEventId, 13);
  assert.deepEqual(document.timeline.events.map(({ id }) => id), [7, 8, 9, 10, 11]);
  assert.equal(document.timeline.events[1].supplierReceiptId, 'supplier-opaque-receipt');
  assert.equal(document.timeline.events[4].operatorResolution, 'completed');
  const raw = Buffer.from(signed.body, 'base64url').toString('utf8');
  assert.doesNotMatch(raw, /private|unreleased-customer-body|hidden-supplier-token|internal-|never-exported|old|prior-receipt|later-owner|other-route|future_event/);
});

test('never promotes unmatched job state to an earlier event and enforces the selected timeline end', () => {
  const signer = createHandoverEvidenceSigner(storageKey, storeSalt);
  const document = verifyHandoverEvidence(signer.sign(input({
    throughEventId: 8,
    timelineTruncated: true,
    events: [
      audit(6, 'release_started', { jobId: 'job-1' }),
      audit(7, 'job_delivered', { jobId: 'job-1', evidenceId: 'older-event' }),
      audit(8, 'route_paused'),
      audit(9, 'route_resumed'),
    ],
    jobs: [job('job-1', 1009, {
      status: 'delivered', result: { status: 'delivered', evidenceId: 'later-event', receiptId: 'later-receipt' },
    })],
  })));
  assert.equal(document.timeline.truncated, true);
  assert.deepEqual(document.timeline.events.map(({ id }) => id), [6, 7, 8]);
  assert.equal(document.timeline.events[1].supplierReceiptId, undefined);
});

test('rejects unsigned changes to payload, signature, embedded identity and envelope schema', () => {
  const signer = createHandoverEvidenceSigner(storageKey, storeSalt);
  const signed = signer.sign(input());
  const update = (value) => {
    const bytes = Buffer.from(value, 'base64url');
    bytes[0] ^= 1;
    return bytes.toString('base64url');
  };
  assert.throws(() => verifyHandoverEvidence({ ...signed, body: update(signed.body) }), /signature/);
  assert.throws(() => verifyHandoverEvidence({ ...signed, signature: update(signed.signature) }), /signature/);
  assert.throws(() => verifyHandoverEvidence({ ...signed, publicKey: update(signed.publicKey) }), /fingerprint/);
  assert.throws(() => verifyHandoverEvidence({ ...signed, body: signed.body + '=' }), /encoding/);
  assert.throws(() => verifyHandoverEvidence({ ...signed, schema: 'unknown-envelope' }), /envelope/);
});

test('requires a recorded route approval and identifies fixture evidence', () => {
  const signer = createHandoverEvidenceSigner(storageKey, storeSalt);
  assert.throws(() => signer.sign(input({ approvalEvent: audit(5, 'route_paused') })), /recorded approval/);
  assert.throws(() => signer.sign(input({ approvalEvent: audit(5, 'successor_approved', {
    routeId: 'different-route', approval: binding,
  }) })), /recorded approval/);
  const fixture = input({ mode: 'fixture' });
  fixture.route.policy.origin = 'http://127.0.0.1:7334';
  const result = verifyHandoverEvidence(signer.sign(fixture));
  assert.equal(result.mode, 'fixture');
  assert.equal(result.approval.binding.source, 'fixture');
  fixture.route.policy.origin = 'http://user:password@127.0.0.1:7334';
  assert.throws(() => signer.sign(fixture), /Invalid handover evidence records/);
});

test('marks bounded event exports as incomplete', () => {
  const signer = createHandoverEvidenceSigner(storageKey, storeSalt);
  const document = verifyHandoverEvidence(signer.sign(input({
    events: Array.from({ length: 501 }, (_event, index) => audit(index + 6, 'route_paused')),
  })));
  assert.equal(document.timeline.events.length, 500);
  assert.equal(document.timeline.truncated, true);
});

test('historical store evidence uses the selected destination and stops at reapproval, changed binding, or expiry', () => {
  let now = 1000;
  const store = new OperationsStore(':memory:', storageKey, () => now);
  const routeId = 'customer-route';
  const enrolled = { owner: 'enrolled-owner', keyHex: 'c'.repeat(64), checkpoint: { ...chainCheckpoint, height: '441' } };
  const actor = 'buyer-admin';
  const createRoute = (id) => store.createRoute({ name: id, policy: {
    routeId: id, action: 'order.submit', chainId: 'concordium-testnet', tokenId: '77',
    origin: 'https://enrolled.example', enrollment: enrolled, expiresAt: 20_000,
  }, supplierToken: 'internal-supplier-token' }, actor);
  const saveReview = (id, current) => {
    const route = store.getRoute(id);
    const review = { ...current, id: `review-${now++}`, status: 'held', observedAt: now };
    assert(store.saveReview(id, review, route.version, actor));
    return review;
  };
  const approve = (id, current, candidateOrigin) => {
    const review = saveReview(id, current);
    let route = store.getRoute(id);
    let endpointId;
    if (candidateOrigin) {
      endpointId = `staged-${now++}`;
      assert(store.stageSuccessorEndpoint(id, route.version, review.id, {
        id: endpointId, origin: candidateOrigin, stagedAt: now, expiresAt: now + 100,
        owner: current.owner, keyHex: current.keyHex, custodyEpoch: current.custodyEpoch, bindingRevision: current.bindingRevision,
      }, 'private-staged-bearer', actor, 'Private staging reason'));
      route = store.getRoute(id);
    }
    assert(store.approve(id, route.version, current, actor, 'Private approval reason', undefined, endpointId));
    return store.listAudit().find((event) => event.type === 'successor_approved' && event.routeId === id).id;
  };
  const delivered = (id, requestId, receiptId) => {
    const { job: queued } = store.enqueue({ routeId: id, requestId, subject: 'Private work', payload: {} }, actor);
    const claim = store.claim(queued.id, actor);
    assert(claim);
    assert.equal(store.settle(queued.id, claim.claimId, {
      status: 'delivered', receiptId, evidenceId: `evidence-${now++}`, checkpoint: chainCheckpoint,
    }, actor).status, 'delivered');
  };
  const receipts = (document) => document.timeline.events.flatMap(({ supplierReceiptId }) => supplierReceiptId ?? []);
  try {
    createRoute(routeId);
    createRoute('unrelated-route');
    const selected = { ...binding, origin: 'https://first-successor.example' };
    const first = approve(routeId, selected, selected.origin);
    delivered(routeId, 'private-request-one', 'first-receipt');
    const foreign = approve('unrelated-route', { ...binding, owner: 'foreign-owner', keyHex: 'e'.repeat(64) });
    const renewedBinding = { ...selected, checkpoint: { height: '443', hash: 'f'.repeat(64), timeMs: 955 } };
    const renewed = approve(routeId, renewedBinding);
    delivered(routeId, 'private-request-two', 'renewed-receipt');
    const changed = { ...binding, owner: 'next-owner', bindingRevision: 'new-binding', custodyEpoch: 'new-transfer',
      keyHex: 'd'.repeat(64), origin: 'https://later-successor.example', checkpoint: { height: '444', hash: '9'.repeat(64), timeMs: 960 } };
    saveReview(routeId, changed);
    delivered(routeId, 'private-request-blocked', 'after-change-receipt');
    const latest = approve(routeId, changed, changed.origin);
    delivered(routeId, 'private-request-three', 'latest-receipt');
    now = changed.expiresAt;
    delivered(routeId, 'private-request-expired', 'after-expiration-receipt');

    const historical = verifyHandoverEvidence(store.handoverEvidence(routeId, 'testnet', first));
    const middle = verifyHandoverEvidence(store.handoverEvidence(routeId, 'testnet', renewed));
    const current = verifyHandoverEvidence(store.handoverEvidence(routeId, 'testnet'));
    assert.equal(historical.route.origin, selected.origin);
    assert.equal(middle.route.origin, selected.origin);
    assert.equal(current.route.origin, changed.origin);
    assert.equal(current.approval.eventId, latest);
    assert.deepEqual(historical.approval.previousBinding, { ...enrolled, source: 'enrollment' });
    assert.deepEqual(middle.approval.previousBinding, {
      source: 'prior_approval', owner: selected.owner, keyHex: selected.keyHex, checkpoint: selected.checkpoint,
    });
    assert.deepEqual(current.approval.previousBinding, {
      source: 'prior_approval', owner: renewedBinding.owner, keyHex: renewedBinding.keyHex, checkpoint: renewedBinding.checkpoint,
    });
    assert.deepEqual(receipts(historical), ['first-receipt']);
    assert.deepEqual(receipts(middle), ['renewed-receipt']);
    assert.deepEqual(receipts(current), ['latest-receipt']);
    assert.equal(historical.timeline.truncated, false);
    assert.throws(() => store.handoverEvidence(routeId, 'testnet', foreign), { code: 'HANDOVER_APPROVAL_NOT_FOUND' });
    assert.throws(() => store.handoverEvidence(routeId, 'testnet', NaN), { code: 'HANDOVER_APPROVAL_NOT_FOUND' });
  } finally { store.close(); }
});
