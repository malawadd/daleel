import assert from 'node:assert/strict';
import { createHash, createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  AccountAddress, BlockHash, CcdAmount, ContractAddress, ContractName, Energy, EntrypointName,
  ModuleReference, ReceiveName, TransactionHash, buildAccountSigner, parseWallet,
} from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { deserializeReceiveReturnValue, serializeUpdateContractParameters } from '@concordium/web-sdk/schema';
import { Transaction } from '@concordium/web-sdk/transactions';

const project = fileURLToPath(new URL('../', import.meta.url));
const { values, positionals } = parseArgs({
  options: { session: { type: 'string', default: 'default' }, evidence: { type: 'string' }, 'card-url': { type: 'string' }, 'card-file': { type: 'string' } },
  allowPositionals: true,
});
const [command, extra] = positionals;
if (extra || !['prepare', 'transfer', 'rebind', 'show'].includes(command)) {
  throw new Error('Usage: node scripts/testnet-rehearsal.mjs prepare|transfer|rebind|show [--session NAME] [--evidence PATH]');
}
if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(values.session)) throw new Error('Invalid session name');

const privateRoot = resolve(process.env.DALEEL_PRIVATE_DIR ?? join(project, '..', '.cutover-private'));
const session = join(privateRoot, 'daleel', values.session);
const journalPath = join(session, 'public-state.json');
const genesis = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
const namespaces = { external: 'solana:mainnet', keyType: 'ed25519', scheme: 'solana-ed25519' };
const client = new ConcordiumGRPCNodeClient('grpc.testnet.concordium.com', 20000, credentials.createSsl(), { timeout: 15_000 });
const contracts = {
  registry: { address: ContractAddress.create(12802n, 0n), name: 'CIS-8004', pin: '0e57473715d1c2a364fa626b8783688db32b7fac9d0e2fc97043da91e1a7d3eb' },
  keys: { address: ContractAddress.create(12801n, 0n), name: 'CIS-8', pin: '3236c12fade1b559935906df2e0e43a372234eac5d40599d6e6cb12cdd6b9afd' },
};

async function loadJson(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}

async function writeJson(path, data) {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  await rename(temporary, path);
}

function binaryU64(value) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(value);
  return bytes;
}

function bytestring(value) {
  const bytes = Buffer.from(value);
  const length = Buffer.alloc(4);
  length.writeUInt32LE(bytes.length);
  return Buffer.concat([length, bytes]);
}

function externalKey(keyHex) {
  return { namespace: namespaces.external, key_type: namespaces.keyType, public_key: [...Buffer.from(keyHex, 'hex')] };
}

function externalReference(keyHex) {
  return { contract_address: { index: 12801, subindex: 0 }, kind: { Cis8: [externalKey(keyHex)] } };
}

function ownershipProof(owner, jwk) {
  const rawKey = Buffer.from(jwk.x, 'base64url');
  const payload = Buffer.concat([
    Buffer.from('CIS-8/v1/canonical'), Buffer.from(owner.decodedAddress), binaryU64(12801n), binaryU64(0n),
    Buffer.from(genesis, 'hex'), bytestring(namespaces.external), bytestring(namespaces.external),
    bytestring(namespaces.keyType), bytestring(rawKey), bytestring(namespaces.scheme),
  ]);
  return sign(null, payload, createPrivateKey({ key: jwk, format: 'jwk' }));
}

function entryMethod(contract, method) {
  return ReceiveName.fromString(`${contract.name}.${method}`);
}

function parameters(contract, method, value) {
  return serializeUpdateContractParameters(ContractName.fromString(contract.name), EntrypointName.fromString(method), value, contract.schema);
}

async function ensureNetwork() {
  const head = await client.getConsensusStatus();
  assert.equal(BlockHash.toHexString(head.genesisBlock), genesis, 'Expected the official Concordium Testnet');
  await Promise.all(Object.values(contracts).map(async (contract) => {
    const info = await client.getInstanceInfo(contract.address, head.lastFinalizedBlock);
    assert.equal(ModuleReference.toHexString(info.sourceModule), contract.pin, `Unsupported ${contract.name} module`);
    const schema = await client.getEmbeddedSchema(info.sourceModule, head.lastFinalizedBlock);
    if (!schema) throw new Error(`Missing ${contract.name} schema`);
    contract.schema = schema.buffer;
  }));
}

function dataShape(value) {
  return JSON.stringify(value, (_, item) => typeof item === 'bigint' ? item.toString() : item);
}

async function invoke(contract, method, value, block, invoker) {
  const outcome = await client.invokeContract({
    contract: contract.address, method: entryMethod(contract, method), parameter: parameters(contract, method, value),
    invoker, energy: Energy.create(20_000n),
  }, block);
  if (outcome.tag !== 'success') throw new Error(`${contract.name}.${method} rejected: ${dataShape(outcome.reason)}`);
  return outcome;
}

async function query(contract, method, value, block) {
  const outcome = await invoke(contract, method, value, block);
  assert.ok(outcome.returnValue, 'Contract returned no value');
  return deserializeReceiveReturnValue(Uint8Array.from(outcome.returnValue.buffer).buffer, contract.schema,
    ContractName.fromString(contract.name), EntrypointName.fromString(method));
}

function keyFromReference(record) {
  const key = record.external_reference.Some?.[0]?.kind?.Cis8?.[0];
  return key ? Buffer.from(key.public_key.map(Number)).toString('hex') : null;
}

async function snapshot(tokenHex, expectedOwner, expectedKey, receipt) {
  const block = BlockHash.fromHexString(receipt.blockHash);
  const info = await client.getBlockInfo(block);
  assert.ok(info.finalized, 'Expected finalized block');
  const record = (await query(contracts.registry, 'agentOf', tokenHex, block)).Some?.[0];
  assert.ok(record && 'Active' in record.status, 'Expected an active registered agent');
  assert.equal(record.token_id, tokenHex);
  assert.equal(record.owner_account, expectedOwner);
  assert.equal(keyFromReference(record), expectedKey);
  if (expectedKey) {
    const [reverse, binding] = await Promise.all([
      query(contracts.registry, 'agentByExternalReference', externalReference(expectedKey), block),
      query(contracts.keys, 'ownerOfKey', { external_key: externalKey(expectedKey) }, block),
    ]);
    const reverseRecord = reverse.Some?.[0];
    assert.equal(typeof reverseRecord === 'string' ? reverseRecord : reverseRecord?.token_id, tokenHex);
    const registration = binding.Some?.[0];
    assert.equal(registration?.owner, expectedOwner);
    assert.ok('Active' in registration.status, 'Expected an active external registration');
  }
  return { height: info.blockHeight.toString(), hash: receipt.blockHash, timeMs: info.blockSlotTime.getTime() };
}

async function loadOperator(role) {
  const selected = process.env[`DALEEL_${role.toUpperCase()}_ACCOUNT_EXPORT`] ?? join(privateRoot, `${role}.export`);
  const file = parseWallet(await readFile(selected, 'utf8'));
  assert.equal(file.environment.toLowerCase(), 'testnet', `Expected a Testnet ${role} export`);
  const address = AccountAddress.fromBase58(file.value.address);
  const nodeAccount = await client.getAccountInfo(address);
  assert.ok(CcdAmount.toCcd(nodeAccount.accountAmount).gt(0), `The Testnet ${role} account needs faucet CCD`);
  const keyPath = join(session, `${role}-runtime.jwk.json`);
  let jwk = await loadJson(keyPath);
  if (!jwk) {
    jwk = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
    await writeFile(keyPath, `${JSON.stringify(jwk)}\n`, { flag: 'wx', mode: 0o600 });
  }
  const keyHex = Buffer.from(jwk.x, 'base64url').toString('hex');
  return { address, owner: AccountAddress.toBase58(address), signer: buildAccountSigner(file), keyHex, jwk };
}

const journal = await loadJson(journalPath) ?? { network: 'testnet', chainId: `ccd:${genesis.slice(0, 32)}`, transactions: {} };
const save = () => writeJson(journalPath, journal);

async function finalizedReceipt(hash) {
  const reference = TransactionHash.fromHexString(hash);
  for (let attempt = 0; attempt < 30; attempt++) {
    const status = await client.getBlockItemStatus(reference);
    if (status.status === 'finalized') {
      const { outcome } = status;
      assert.ok(outcome.summary.type === 'accountTransaction' && outcome.summary.transactionType === 'update', `Testnet transaction rejected; see ${hash}`);
      return { transactionHash: hash, blockHash: BlockHash.toHexString(outcome.blockHash), events: outcome.summary.events };
    }
    await delay(1200);
  }
  throw new Error(`Transaction ${hash} did not finalize before the polling deadline`);
}

async function update(label, contract, method, value, operator) {
  const recorded = journal.transactions[label];
  if (recorded?.blockHash) return finalizedReceipt(recorded.transactionHash);
  if (recorded) {
    try {
      const receipt = await finalizedReceipt(recorded.transactionHash);
      journal.transactions[label] = { transactionHash: receipt.transactionHash, blockHash: receipt.blockHash };
      await save();
      return receipt;
    } catch (error) {
      throw new Error(`Pending ${label} needs reconciliation at ${recorded.transactionHash} before a retry`, { cause: error });
    }
  }
  const head = (await client.getConsensusStatus()).lastFinalizedBlock;
  const preflight = await invoke(contract, method, value, head, operator.address);
  const { nonce } = await client.getNextAccountNonce(operator.address);
  const unsigned = Transaction.updateContract({
    amount: CcdAmount.zero(), address: contract.address, receiveName: entryMethod(contract, method),
    message: parameters(contract, method, value),
  }, Energy.create(preflight.usedEnergy.value + 1_000n)).addMetadata({ sender: operator.address, nonce }).build();
  const signed = await Transaction.signAndFinalize(unsigned, operator.signer);
  const hash = createHash('sha256').update(Transaction.serializeBlockItem(signed)).digest('hex');
  journal.transactions[label] = { transactionHash: hash };
  await save();
  const sent = await client.sendTransaction(signed);
  assert.equal(TransactionHash.toHexString(sent), hash);
  const receipt = await finalizedReceipt(hash);
  journal.transactions[label].blockHash = receipt.blockHash;
  await save();
  console.log(`${label}: ${hash}`);
  return receipt;
}

function registrationToken(receipt) {
  for (const effect of receipt.events) {
    if (effect?.tag !== 'Updated' || effect.address.index !== 12802n || effect.address.subindex !== 0n) continue;
    for (const event of effect.events) {
      const bytes = Buffer.from(event.buffer);
      if (bytes[0] === 240 && bytes[1] === 8 && bytes.length >= 10) return bytes.subarray(2, 10).toString('hex');
    }
  }
  throw new Error('Expected exactly one registered agent token');
}

async function enroll(operator, role) {
  await update(`${role}Key`, contracts.keys, 'registerExternalKey', {
    external_key: externalKey(operator.keyHex), metadata: [],
    proof: { scheme: namespaces.scheme, signature: [...ownershipProof(operator.address, operator.jwk)] },
  }, operator);
}

async function run() {
  if (command === 'show') { assert.ok(journal.tokenId, 'Run prepare first'); return; }
  assert.ok(Boolean(values['card-url']) === Boolean(values['card-file']), 'Supply --card-url and --card-file together');
  await mkdir(session, { recursive: true, mode: 0o700 });
  await ensureNetwork();
  const [outgoing, successor] = await Promise.all(['outgoing', 'successor'].map(loadOperator));
  assert.ok(!AccountAddress.isAlias(outgoing.address, successor.address), 'The two Testnet accounts must be distinct');
  assert.notEqual(outgoing.keyHex, successor.keyHex);
  const operators = Object.fromEntries([['outgoing', outgoing], ['successor', successor]].map(([role, operator]) =>
    [role, { owner: operator.owner, keyHex: operator.keyHex }]));
  if (journal.operators) assert.deepEqual(journal.operators, operators, 'Session operators changed');
  journal.operators = operators;

  if (command === 'prepare') {
    await enroll(outgoing, 'outgoing');
    await enroll(successor, 'successor');
    let agentUri = { None: [] };
    let metadataHash = { None: [] };
    if (values['card-url']) {
      const url = new URL(values['card-url']);
      assert.equal(url.protocol, 'https:', 'Agent Card requires HTTPS');
      const localCard = await readFile(resolve(values['card-file']));
      const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
      assert.ok(response.ok, 'Agent Card is not publicly reachable');
      assert.ok(localCard.equals(Buffer.from(await response.arrayBuffer())), 'Hosted Agent Card bytes differ');
      agentUri = { Some: [url.href] };
      metadataHash = { Some: [[...createHash('sha256').update(localCard).digest()]] };
      journal.cardUrl = url.href;
    }
    const receipt = await update('register', contracts.registry, 'register', {
      agent_uri: agentUri, metadata_hash: metadataHash, external_reference: { Some: [externalReference(outgoing.keyHex)] },
      initial_metadata: [],
    }, outgoing);
    journal.tokenHex = registrationToken(receipt);
    journal.tokenId = Buffer.from(journal.tokenHex, 'hex').readBigUInt64LE().toString();
    journal.before = await snapshot(journal.tokenHex, outgoing.owner, outgoing.keyHex, receipt);
  } else {
    assert.ok(journal.tokenHex && journal.before, 'Run prepare first');
    if (command === 'transfer') {
      const receipt = await update('transfer', contracts.registry, 'transfer', [{
        amount: '1', data: '', from: { Account: [outgoing.owner] }, to: { Account: [successor.owner] }, token_id: journal.tokenHex,
      }], outgoing);
      journal.transferred = await snapshot(journal.tokenHex, successor.owner, null, receipt);
    } else {
      assert.ok(journal.transferred, 'Run transfer first');
      const receipt = await update('rebind', contracts.registry, 'setExternalReference', {
        token_id: journal.tokenHex, external_reference: { Some: [externalReference(successor.keyHex)] },
      }, successor);
      journal.rebound = await snapshot(journal.tokenHex, successor.owner, successor.keyHex, receipt);
    }
  }
  await save();
}

await run();
if (values.evidence) {
  assert.ok(journal.rebound, 'Complete rebind before exporting evidence');
  const destination = resolve(values.evidence);
  await mkdir(dirname(destination), { recursive: true });
  await writeJson(destination, journal);
}
console.log(JSON.stringify(journal, null, 2));
