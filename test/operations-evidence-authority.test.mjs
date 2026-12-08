import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { ConcordiumTestnetReader, TESTNET_CHAIN_ID, verifyHandoverEvidenceOnTestnet } from '@malawadd/daleel';
import { createHandoverEvidenceSigner } from '../dist/operations/evidence.js';

const rehearsal = JSON.parse(await readFile(new URL('../docs/operations-endpoint-handover-evidence.json', import.meta.url), 'utf8'));
const tokenId = rehearsal.tokenId;
const previous = {
  source: 'enrollment', owner: rehearsal.supplierExecutions[0].owner, keyHex: 'a'.repeat(64),
  checkpoint: rehearsal.chainCheckpoints.initial,
};
const successor = rehearsal.successorApproval;
const signer = createHandoverEvidenceSigner(Buffer.alloc(32, 12), Buffer.alloc(32, 13));
const current = Math.max(successor.checkpoint.timeMs, Date.parse(rehearsal.verifiedAt));

function signed({ mode = 'testnet', chainId = TESTNET_CHAIN_ID, previousBinding = previous, approval = successor } = {}) {
  const { checkpoint, owner, keyHex, custodyEpoch, bindingRevision } = approval;
  const routeId = 'testnet-support-triage';
  return signer.sign({
    mode, route: { id: routeId, policy: { routeId, tokenId, chainId, action: 'triage', origin: 'https://support.example' } },
    approvalEvent: { id: 1, type: 'successor_approved', routeId, actor: 'test-buyer',
      at: current, approval: { checkpoint, owner, keyHex, custodyEpoch, bindingRevision, expiresAt: current + 60_000 } },
    previousBinding: previousBinding || undefined,
    events: [], jobs: [], exportedAt: current,
  });
}

function chain(rewrite = (state) => state) {
  const requested = [];
  return {
    chainId: TESTNET_CHAIN_ID,
    requested,
    async read(id, after, until) {
      assert.equal(id, tokenId);
      assert.equal(after, undefined);
      requested.push(until);
      const at = until.hash === previous.checkpoint.hash ? previous : successor;
      return rewrite({ owner: at.owner, keyHex: at.keyHex, checkpoint: at.checkpoint, active: true, events: [] }, at);
    },
  };
}

test('verifies the signature and both exact reported authority checkpoints', async () => {
  const reader = chain();
  const checked = await verifyHandoverEvidenceOnTestnet(signed(), { reader, expectedFingerprint: signer.fingerprint });
  assert.deepEqual(reader.requested, [successor.checkpoint, previous.checkpoint]);
  assert.deepEqual(checked.finalizedAuthority, {
    network: TESTNET_CHAIN_ID, successorCheckpoint: successor.checkpoint, previousCheckpoint: previous.checkpoint,
  });
  assert.equal(checked.document.approval.binding.owner, successor.owner);
  const latestOnly = chain();
  const legacy = await verifyHandoverEvidenceOnTestnet(signed({ previousBinding: null }), { reader: latestOnly });
  assert.deepEqual(latestOnly.requested, [successor.checkpoint]);
  assert.equal(legacy.finalizedAuthority.previousCheckpoint, undefined);
});

test('rejects a different key, owner, block or inactive binding, including at the previous checkpoint', async () => {
  for (const changes of [
    { owner: previous.owner }, { keyHex: 'f'.repeat(64) }, { active: false },
    { checkpoint: { ...successor.checkpoint, timeMs: successor.checkpoint.timeMs + 1 } },
  ]) {
    const reader = chain((state, at) => at === successor ? { ...state, ...changes } : state);
    await assert.rejects(verifyHandoverEvidenceOnTestnet(signed(), { reader }), { code: 'AUTHORITY_MISMATCH' });
  }
  const oldKeyChanged = chain((state, at) => at === previous ? { ...state, keyHex: 'f'.repeat(64) } : state);
  await assert.rejects(verifyHandoverEvidenceOnTestnet(signed(), { reader: oldKeyChanged }), { code: 'AUTHORITY_MISMATCH' });
  const unavailable = chain(() => { throw new Error('private node URL and credential'); });
  await assert.rejects(verifyHandoverEvidenceOnTestnet(signed(), { reader: unavailable }),
    { code: 'AUTHORITY_UNAVAILABLE', message: 'The Testnet node could not verify the recorded checkpoint.' });
});

test('does not query public state before authenticating the report and checking its network and checkpoint order', async () => {
  const reader = chain();
  await assert.rejects(verifyHandoverEvidenceOnTestnet(signed(), { reader, expectedFingerprint: `sha256:${'0'.repeat(64)}` }), /fingerprint mismatch/);
  await assert.rejects(verifyHandoverEvidenceOnTestnet(signed({ mode: 'fixture' }), { reader }), { code: 'TESTNET_EVIDENCE_REQUIRED' });
  await assert.rejects(verifyHandoverEvidenceOnTestnet(signed({ chainId: 'ccd:wrong' }), { reader }), { code: 'TESTNET_EVIDENCE_REQUIRED' });
  await assert.rejects(verifyHandoverEvidenceOnTestnet(signed(), { reader: { ...reader, chainId: 'ccd:wrong' } }), { code: 'TESTNET_EVIDENCE_REQUIRED' });
  const futurePrevious = { ...previous, checkpoint: { ...successor.checkpoint, height: String(BigInt(successor.checkpoint.height) + 1n) } };
  await assert.rejects(verifyHandoverEvidenceOnTestnet(signed({ previousBinding: futurePrevious }), { reader }), { code: 'AUTHORITY_MISMATCH' });
  assert.deepEqual(reader.requested, []);
});

test('corroborates the published endpoint handover checkpoints on public Testnet', {
  skip: process.env.DALEEL_LIVE_PREFLIGHT !== '1',
  timeout: 30_000,
}, async () => {
  const reader = new ConcordiumTestnetReader();
  const enrollment = await reader.read(tokenId, undefined, previous.checkpoint);
  assert.equal(enrollment.owner, previous.owner);
  assert(enrollment.active && enrollment.keyHex);
  // Reconstruct a test envelope for the public checkpoints with a disposable signer.
  const envelope = signed({ previousBinding: { ...previous, keyHex: enrollment.keyHex } });
  const verified = await verifyHandoverEvidenceOnTestnet(envelope, { reader, expectedFingerprint: signer.fingerprint });
  assert.equal(verified.finalizedAuthority.successorCheckpoint.hash, successor.checkpoint.hash);
  assert.equal(verified.finalizedAuthority.previousCheckpoint.hash, previous.checkpoint.hash);
});
