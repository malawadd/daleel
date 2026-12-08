import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { loadTestnetScenario } from '../examples/demo/testnet-scenario.mjs';

const execute = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const rehearsal = fileURLToPath(new URL('./testnet-rehearsal.mjs', import.meta.url));
const { values } = parseArgs({ options: { session: { type: 'string' }, evidence: { type: 'string' } } });
if (!values.session || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(values.session)) {
  throw new Error('Use --session NAME with a dedicated Testnet session. The script signs Testnet transactions.');
}

async function operate(phase) {
  await execute(process.execPath, [rehearsal, phase, '--session', values.session], { cwd: root, timeout: 120_000 });
}

function verify(snapshot, statuses, receiptCount, loads) {
  assert.deepEqual(snapshot.customers.map(({ result }) => result?.status), statuses, JSON.stringify(snapshot.customers));
  assert.equal(snapshot.supplierReceipts.length, receiptCount);
  assert.deepEqual(Object.values(snapshot.jobsLoaded), loads);
  console.log(`${snapshot.stage}: ${statuses.join(' / ')}; ${receiptCount} completed supplier receipts.`);
  return snapshot;
}

await operate('prepare');
const { scenario, refresh } = await loadTestnetScenario(values.session, 'testnet-live');
try {
  const initial = await refresh();
  assert.ok(!initial.transferred, 'Use a session which has not transferred its agent');
  const before = verify(await scenario.dispatch(), ['delivered', 'delivered'], 2, [1, 1]);
  await operate('transfer');
  await refresh();
  scenario.move('transferred');
  const transferred = verify(await scenario.dispatch(), ['held', 'held'], 2, [1, 1]);
  await operate('rebind');
  const testnet = await refresh();
  scenario.move('rebound');
  const rebound = verify(await scenario.dispatch(), ['delivered', 'held'], 3, [2, 1]);
  assert.deepEqual(rebound.supplierReceipts.slice(2).map(({ tenantId }) => tenantId), ['customer-a']);
  verify(await scenario.dispatch(), ['delivered', 'held'], 3, [2, 1]);
  if (values.evidence) {
    await writeFile(values.evidence, `${JSON.stringify({ testnet, results: [before, transferred, rebound] }, null, 2)}\n`, { flag: 'wx' });
    console.log(`Wrote public evidence for Testnet agent ${testnet.tokenId}.`);
  }
} finally {
  await scenario.close();
}
