import { open } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { verifyHandoverEvidence, verifyHandoverEvidenceOnTestnet } from '../dist/index.js';

const maxFileBytes = 768 * 1024;
const usage = 'Usage: npm run operations:evidence -- <evidence.json> [--fingerprint sha256:<hex>] [--check-testnet]';

async function readEvidence(file) {
  const handle = await open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxFileBytes) throw new Error('Use an evidence JSON file under 768 KiB.');
    const bytes = Buffer.alloc(maxFileBytes + 1);
    const { bytesRead } = await handle.read({ buffer: bytes });
    if (bytesRead > maxFileBytes) throw new Error('Use an evidence JSON file under 768 KiB.');
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead))); }
    catch { throw new Error('The file does not contain valid UTF-8 JSON.'); }
  } finally {
    await handle.close();
  }
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { fingerprint: { type: 'string' }, 'check-testnet': { type: 'boolean' }, help: { type: 'boolean' } },
  });
  if (values.help) console.log(usage);
  else {
    if (positionals.length !== 1) throw new Error(usage);
    const envelope = await readEvidence(positionals[0]);
    const checked = values['check-testnet']
      ? await verifyHandoverEvidenceOnTestnet(envelope, { expectedFingerprint: values.fingerprint })
      : { document: verifyHandoverEvidence(envelope, values.fingerprint) };
    console.log(JSON.stringify({ verification: values.fingerprint ? 'pinned-issuer' : 'embedded-key', fingerprint: envelope.fingerprint, ...checked }, null, 2));
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Evidence verification failed.');
  process.exitCode = 1;
}
