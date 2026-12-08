import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { verifyHandoverEvidenceWeb } from '@malawadd/daleel/evidence-web';
import { createHandoverEvidenceSigner, verifyHandoverEvidence } from '../dist/operations/evidence.js';

const run = promisify(execFile);
const checkpoint = { height: '200', hash: 'a'.repeat(64), timeMs: 1200 };
const previous = { source: 'enrollment', owner: 'fixture-original', keyHex: 'b'.repeat(64), checkpoint: { ...checkpoint, height: '196', timeMs: 1100 } };
const approval = {
  owner: 'fixture-successor', keyHex: 'c'.repeat(64), custodyEpoch: 'ledger:transfer', bindingRevision: 'ledger:binding', checkpoint, expiresAt: 1800,
};
const routeId = 'support';
const audit = (id, type, details = {}) => ({ id, type, routeId, at: 1300 + id, actor: 'private-reviewer', ...details });
const input = {
  mode: 'fixture', route: { id: routeId, policy: { routeId, action: 'triage', origin: 'http://127.0.0.1:4412', chainId: 'ccd:fixture', tokenId: '42' } },
  approvalEvent: audit(1, 'successor_approved', { approval, note: 'private approval note' }),
  previousBinding: previous,
  events: [audit(2, 'release_started', { jobId: 'job-one' }), audit(3, 'job_delivered', { jobId: 'job-one', evidenceId: 'issued-evidence' })],
  jobs: [{ id: 'job-one', routeId, status: 'delivered', result: { status: 'delivered', evidenceId: 'issued-evidence', receiptId: 'supplier-receipt' } }],
  exportedAt: 1400,
};
const signer = createHandoverEvidenceSigner(Buffer.alloc(32, 1), Buffer.alloc(32, 2));
const evidence = signer.sign(input);

function changed(value) {
  const bytes = Buffer.from(value, 'base64url');
  bytes[0] ^= 1;
  return bytes.toString('base64url');
}

function fingerprint(key) {
  return `sha256:${createHash('sha256').update(key).digest('hex')}`;
}

function signBytes(body, domain = 'daleel operations handover evidence v1\0') {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const signature = sign(null, Buffer.concat([Buffer.from(domain, 'utf8'), body]), privateKey);
  return { ...evidence, fingerprint: fingerprint(spki), publicKey: spki.toString('base64url'), body: body.toString('base64url'), signature: signature.toString('base64url') };
}

test('browser and Node verify the same pinned, signed redacted evidence and preserve exact bytes', async () => {
  const expected = verifyHandoverEvidence(evidence, signer.fingerprint);
  assert.deepEqual(await verifyHandoverEvidenceWeb(evidence, signer.fingerprint), expected);
  assert.deepEqual(await verifyHandoverEvidenceWeb(evidence), expected);
  assert.equal(expected.approval.binding.source, 'fixture');
  assert.equal(expected.timeline.events[1].supplierReceiptId, 'supplier-receipt');
  assert(!JSON.stringify(expected).includes('private'));

  const formatted = signBytes(Buffer.from(JSON.stringify(expected, null, 2), 'utf8'));
  assert.deepEqual(verifyHandoverEvidence(formatted), expected);
  assert.deepEqual(await verifyHandoverEvidenceWeb(formatted, formatted.fingerprint), expected);
  await assert.rejects(verifyHandoverEvidenceWeb(formatted, signer.fingerprint), /fingerprint mismatch/);

  const wrongDomain = signBytes(Buffer.from(formatted.body, 'base64url'), 'daleel operations handover evidence v1');
  await assert.rejects(verifyHandoverEvidenceWeb(wrongDomain), /Invalid handover evidence signature/);
});

test('browser verification rejects tampering, noncanonical encoding and unexpected envelope fields', async () => {
  for (const update of [{ body: changed(evidence.body) }, { signature: changed(evidence.signature) }]) {
    await assert.rejects(verifyHandoverEvidenceWeb({ ...evidence, ...update }), /Invalid handover evidence signature/);
  }
  await assert.rejects(verifyHandoverEvidenceWeb({ ...evidence, publicKey: changed(evidence.publicKey) }), /fingerprint mismatch/);
  await assert.rejects(verifyHandoverEvidenceWeb({ ...evidence, subject: 'extra' }), /Invalid handover evidence envelope/);
  await assert.rejects(verifyHandoverEvidenceWeb({ ...evidence, body: `${evidence.body}=` }), /Invalid handover evidence encoding/);
  await assert.rejects(verifyHandoverEvidenceWeb({ ...evidence, body: 'A'.repeat(700_000) }), /Invalid handover evidence encoding/);

  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const last = alphabet.indexOf(evidence.signature.at(-1));
  const noncanonical = `${evidence.signature.slice(0, -1)}${alphabet[last ^ 1]}`;
  assert.deepEqual(Buffer.from(noncanonical, 'base64url'), Buffer.from(evidence.signature, 'base64url'));
  await assert.rejects(verifyHandoverEvidenceWeb({ ...evidence, signature: noncanonical }), /Invalid handover evidence encoding/);

  const nonEd25519 = Buffer.from(evidence.publicKey, 'base64url');
  nonEd25519[8] = 0x6e;
  await assert.rejects(verifyHandoverEvidenceWeb({ ...evidence, publicKey: nonEd25519.toString('base64url'),
    fingerprint: fingerprint(nonEd25519) }), /Invalid handover evidence signature/);
});

test('both verifiers apply all structural checks even to correctly signed reports', async () => {
  const expected = verifyHandoverEvidence(evidence);
  const alterations = [
    { ...expected, route: { ...expected.route, customerName: 'private' } },
    { ...expected, mode: 'testnet' },
    { ...expected, timeline: { ...expected.timeline, events: [...expected.timeline.events].reverse() } },
    { ...expected, timeline: { ...expected.timeline, events: [{ ...expected.timeline.events[0], supplierReceiptId: 'unexpected' }] } },
    { ...expected, timeline: { ...expected.timeline, events: Array.from({ length: 501 }, (_, i) => ({ id: i + 2, at: 1350, type: 'route_paused' })) } },
  ];
  for (const document of alterations) {
    const tampered = signBytes(Buffer.from(JSON.stringify(document), 'utf8'));
    assert.throws(() => verifyHandoverEvidence(tampered), /Invalid handover evidence document/);
    await assert.rejects(verifyHandoverEvidenceWeb(tampered), /Invalid handover evidence document/);
  }
});

test('the browser package entry verifies with Web Crypto and no Buffer or network access', async () => {
  const repository = fileURLToPath(new URL('../', import.meta.url));
  const { stdout } = await run(process.execPath, ['--input-type=module', '--eval', `
    globalThis.Buffer = undefined;
    globalThis.fetch = () => { throw new Error('Verification tried a network request'); };
    const { verifyHandoverEvidenceWeb } = await import('@malawadd/daleel/evidence-web');
    const envelope = JSON.parse(process.argv[1]);
    const document = await verifyHandoverEvidenceWeb(envelope, envelope.fingerprint);
    console.log(document.timeline.events.length);
  `, JSON.stringify(evidence)], { cwd: repository, timeout: 10_000, windowsHide: true });
  assert.equal(stdout.trim(), '2');
});
