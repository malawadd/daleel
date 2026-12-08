import { createPrivateKey } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConcordiumTestnetReader, TESTNET_CHAIN_ID } from '@malawadd/daleel';
import { createScenario, stages } from './scenario.mjs';

const project = fileURLToPath(new URL('../../', import.meta.url));
const displayNames = ['Original operator', 'Transfer finalized', 'Successor key attached'];
const txNames = ['register', 'transfer', 'rebind'];
const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));

export async function loadTestnetScenario(session, mode) {
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(session)) throw new Error('Invalid Testnet session name');
  if (!['testnet-live', 'testnet-replay'].includes(mode)) throw new Error('Unsupported Testnet mode');
  const privateRoot = resolve(process.env.DALEEL_PRIVATE_DIR ?? join(project, '..', '.cutover-private'));
  const directory = join(privateRoot, 'daleel', session);
  const journalPath = join(directory, 'public-state.json');
  let evidence = await readJson(journalPath);
  if (evidence.network !== 'testnet' || evidence.chainId !== TESTNET_CHAIN_ID || !evidence.before) {
    throw new Error('Testnet session must have a finalized agent registration');
  }
  if (mode === 'testnet-replay' && !evidence.rebound) throw new Error('Testnet replay requires a complete handover');
  const keys = Object.fromEntries(await Promise.all(['outgoing', 'successor'].map(async (role) => [role, {
    ...evidence.operators[role],
    privateKey: createPrivateKey({ key: await readJson(join(directory, `${role}-runtime.jwk.json`)), format: 'jwk' }),
  }])));
  const reader = new ConcordiumTestnetReader({ maxHistoryBlocks: 2000 });
  let replayStage = 'before';
  const chain = mode === 'testnet-live' ? reader : {
    chainId: TESTNET_CHAIN_ID,
    read(tokenId, after, until) { return reader.read(tokenId, after, until ?? evidence[replayStage]); },
  };
  const scenario = await createScenario({
    mode, keys, chain, tokenId: evidence.tokenId, chainId: TESTNET_CHAIN_ID,
    point(stage) {
      const checkpoint = evidence[stage];
      if (!checkpoint) return undefined;
      const index = stages.indexOf(stage);
      const operator = stage === 'before' ? keys.outgoing : keys.successor;
      return {
        title: displayNames[index], checkpoint, owner: operator.owner, keyHex: stage === 'transferred' ? null : operator.keyHex,
        transactionUrl: `https://ccdexplorer.io/testnet/transaction/${evidence.transactions[txNames[index]].transactionHash}`,
      };
    },
    advance: (stage) => { replayStage = stage; },
    reset: mode === 'testnet-replay' ? () => { replayStage = 'before'; } : undefined,
  });
  return { scenario, async refresh() { evidence = await readJson(journalPath); return evidence; } };
}
