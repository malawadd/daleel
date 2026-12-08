import {
  AccountAddress, BlockHash, ContractName, Energy, EntrypointName, ModuleReference, ReceiveName, TransactionHash,
} from '@concordium/web-sdk';
import type { BlockInfo, ContractAddress } from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { deserializeReceiveReturnValue, serializeUpdateContractParameters } from '@concordium/web-sdk/schema';
import {
  KEY_NAMESPACE, KEY_TYPE, TESTNET_CHAIN_ID, TESTNET_GENESIS, TESTNET_KEYS, TESTNET_KEYS_MODULE, TESTNET_REGISTRY,
  TESTNET_REGISTRY_MODULE, accountAliasEqual, authorityEvent, committedLogs, tokenToHex,
} from './concordium/abi.js';
import type { AuthorityEvent, ChainReader, ChainSnapshot, Checkpoint } from './types.js';

export { TESTNET_CHAIN_ID, accountAliasEqual };

interface Registry {
  address: ContractAddress.Type;
  name: string;
  module: string;
}

const registry: Registry = { address: TESTNET_REGISTRY, name: 'CIS-8004', module: TESTNET_REGISTRY_MODULE };
const keys: Registry = { address: TESTNET_KEYS, name: 'CIS-8', module: TESTNET_KEYS_MODULE };

function asRecord(value: unknown, context: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid ${context}`);
  return value as Record<string, unknown>;
}

function one(value: unknown, context: string): unknown {
  if (!Array.isArray(value) || value.length !== 1) throw new Error(`Invalid ${context}`);
  return value[0];
}

function optional(value: unknown, context: string): unknown {
  const option = asRecord(value, context);
  if ('None' in option && Array.isArray(option.None) && !option.None.length) return undefined;
  return one(option.Some, context);
}

function activeStatus(value: unknown): boolean {
  const status = asRecord(value, 'contract lifecycle status');
  if ('Active' in status) return true;
  if ('Revoked' in status) return false;
  throw new Error('Unknown contract lifecycle status');
}

function account(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Invalid registry account address');
  return AccountAddress.toBase58(AccountAddress.fromBase58(value));
}

function externalKey(value: unknown): { keyHex: string; publicKey: number[] } | null {
  const key = asRecord(value, 'CIS-8 key');
  if (key.namespace !== KEY_NAMESPACE || key.key_type !== KEY_TYPE) return null;
  if (!Array.isArray(key.public_key) || key.public_key.length !== 32) throw new Error('Malformed Ed25519 registry key');
  const publicKey: number[] = key.public_key.map((byte: unknown) => {
    if (!['number', 'bigint'].includes(typeof byte)) throw new Error('Malformed registry key byte');
    const result = Number(byte);
    if (!Number.isInteger(result) || result < 0 || result > 255) throw new Error('Malformed registry key byte');
    return result;
  });
  return { keyHex: Buffer.from(publicKey).toString('hex'), publicKey };
}

function referenceKey(value: unknown): { keyHex: string; publicKey: number[] } | null {
  const stored = optional(value, 'external reference option');
  if (!stored) return null;
  const ref = asRecord(stored, 'external reference');
  const contract = asRecord(ref.contract_address, 'external key registry address');
  if (String(contract.index) !== '12801' || String(contract.subindex) !== '0') return null;
  return externalKey(one(asRecord(ref.kind, 'external reference kind').Cis8, 'CIS-8 key'));
}

function checkpoint(block: BlockInfo): Checkpoint {
  return { height: block.blockHeight.toString(), hash: BlockHash.toHexString(block.blockHash), timeMs: block.blockSlotTime.getTime() };
}

export interface ConcordiumTestnetOptions {
  /** Maximum gap the reader will reconcile in a single call. No history is skipped. */
  maxHistoryBlocks?: number;
}

export class ConcordiumTestnetReader implements ChainReader {
  readonly #client = new ConcordiumGRPCNodeClient('grpc.testnet.concordium.com', 20000, credentials.createSsl(), { timeout: 12_000 });
  readonly #schemas = new Map<string, Promise<ArrayBuffer>>();
  readonly #maxHistory: bigint;

  constructor({ maxHistoryBlocks = 512 }: ConcordiumTestnetOptions = {}) {
    if (!Number.isSafeInteger(maxHistoryBlocks) || maxHistoryBlocks < 1 || maxHistoryBlocks > 10_000) {
      throw new Error('maxHistoryBlocks must be an integer from 1 to 10000');
    }
    this.#maxHistory = BigInt(maxHistoryBlocks);
  }

  async read(tokenId: string, after?: Checkpoint, until?: Checkpoint): Promise<ChainSnapshot> {
    const tokenHex = tokenToHex(tokenId);
    const consensus = await this.#client.getConsensusStatus();
    if (BlockHash.toHexString(consensus.genesisBlock) !== TESTNET_GENESIS) throw new Error('Unexpected Concordium network');
    const end = until ? await this.#verifiedBlock(until) : await this.#client.getBlockInfo(consensus.lastFinalizedBlock);
    if (!end.finalized) throw new Error('Concordium block is not finalized');

    const [state, history] = await Promise.all([
      this.#snapshot(tokenHex, end),
      after ? this.#history(tokenHex, await this.#verifiedBlock(after), end) : Promise.resolve([]),
    ]);
    return { checkpoint: checkpoint(end), ...state, events: history };
  }

  async #verifiedBlock(expected: Checkpoint): Promise<BlockInfo> {
    if (!/^[\da-f]{64}$/.test(expected.hash) || !/^(0|[1-9]\d*)$/.test(expected.height) || !Number.isSafeInteger(expected.timeMs)) {
      throw new Error('Invalid finalized checkpoint');
    }
    const block = await this.#client.getBlockInfo(BlockHash.fromHexString(expected.hash));
    const actual = checkpoint(block);
    if (!block.finalized || actual.hash !== expected.hash || actual.height !== expected.height || actual.timeMs !== expected.timeMs) {
      throw new Error('Finalized checkpoint differs from the node');
    }
    return block;
  }

  async #module(spec: Registry, block: BlockHash.Type): Promise<ArrayBuffer> {
    const info = await this.#client.getInstanceInfo(spec.address, block);
    if (ModuleReference.toHexString(info.sourceModule) !== spec.module) throw new Error(`Unsupported ${spec.name} module`);
    const known = this.#schemas.get(spec.module);
    if (known) return known;
    const loading = this.#client.getEmbeddedSchema(info.sourceModule, block).then((schema) => {
      if (!schema) throw new Error(`Missing ${spec.name} schema`);
      return schema.buffer;
    }).catch((error: unknown) => {
      this.#schemas.delete(spec.module);
      throw error;
    });
    this.#schemas.set(spec.module, loading);
    return loading;
  }

  async #query(spec: Registry, method: string, input: unknown, block: BlockHash.Type, schema: ArrayBuffer): Promise<unknown> {
    const contractName = ContractName.fromString(spec.name);
    const functionName = EntrypointName.fromString(method);
    const parameter = serializeUpdateContractParameters(contractName, functionName, input, schema);
    const result = await this.#client.invokeContract({ contract: spec.address, method: ReceiveName.fromString(`${spec.name}.${method}`),
      parameter, energy: Energy.create(20_000n) }, block);
    if (result.tag !== 'success' || !result.returnValue) throw new Error(`Unable to read ${spec.name}.${method}`);
    return deserializeReceiveReturnValue(Uint8Array.from(result.returnValue.buffer).buffer, schema, contractName, functionName);
  }

  async #snapshot(tokenHex: string, block: BlockInfo): Promise<Omit<ChainSnapshot, 'checkpoint' | 'events'>> {
    const hash = block.blockHash;
    const [registrySchema, keySchema] = await Promise.all([this.#module(registry, hash), this.#module(keys, hash)]);
    const record = asRecord(optional(await this.#query(registry, 'agentOf', tokenHex, hash, registrySchema), 'agent lookup'), 'agent record');
    if (record.token_id !== tokenHex) throw new Error('Registry returned a different token');
    const owner = account(record.owner_account);
    const active = activeStatus(record.status);
    const canonicalOwner = await this.#canonicalAccount(owner, hash);
    if (!active) return { owner: canonicalOwner, active, keyHex: null };
    const reference = referenceKey(record.external_reference);
    if (!reference) return { owner: canonicalOwner, active, keyHex: null };

    const lookupKey = { namespace: KEY_NAMESPACE, key_type: KEY_TYPE, public_key: reference.publicKey };
    const lookupRef = { contract_address: { index: 12801, subindex: 0 }, kind: { Cis8: [lookupKey] } };
    const [reverse, binding] = await Promise.all([
      this.#query(registry, 'agentByExternalReference', lookupRef, hash, registrySchema),
      this.#query(keys, 'ownerOfKey', { external_key: lookupKey }, hash, keySchema),
    ]);
    const reverseResult = optional(reverse, 'reverse registry lookup');
    const registration = optional(binding, 'external key owner lookup');
    if (!reverseResult || !registration) return { owner: canonicalOwner, active, keyHex: null };
    const reverseRecord = asRecord(reverseResult, 'reverse agent record');
    const keyRecord = asRecord(registration, 'external key registration');
    const matching = reverseRecord.token_id === tokenHex && activeStatus(reverseRecord.status)
      && accountAliasEqual(account(reverseRecord.owner_account), owner)
      && referenceKey(reverseRecord.external_reference)?.keyHex === reference.keyHex
      && activeStatus(keyRecord.status) && accountAliasEqual(account(keyRecord.owner), owner)
      && externalKey(keyRecord.external_key)?.keyHex === reference.keyHex && keyRecord.proof_scheme === 'solana-ed25519';
    return { owner: canonicalOwner, active, keyHex: matching ? reference.keyHex : null };
  }

  async #canonicalAccount(address: string, block: BlockHash.Type): Promise<string> {
    const supplied = AccountAddress.fromBase58(address);
    const info = await this.#client.getAccountInfo(supplied, block);
    if (!AccountAddress.isAlias(supplied, info.accountAddress)) throw new Error('Node returned a different account');
    return AccountAddress.toBase58(info.accountAddress);
  }

  async #blockAtHeight(height: bigint): Promise<BlockInfo> {
    const hashes = await this.#client.getBlocksAtHeight(height);
    const finalized = (await Promise.all(hashes.map((hash) => this.#client.getBlockInfo(hash)))).filter((block) => block.finalized);
    if (finalized.length !== 1 || finalized[0]?.blockHeight !== height) throw new Error('Incomplete finalized block history');
    return finalized[0];
  }

  async #history(tokenHex: string, start: BlockInfo, end: BlockInfo): Promise<AuthorityEvent[]> {
    const distance = end.blockHeight - start.blockHeight;
    if (distance < 0n || distance > this.#maxHistory) throw new Error('Concordium history outside the replay window');
    await Promise.all([this.#module(registry, start.blockHash), this.#module(keys, start.blockHash)]);
    let parent = start.blockHash;
    const events: AuthorityEvent[] = [];
    for (let height = start.blockHeight + 1n; height <= end.blockHeight;) {
      const pending: Array<Promise<BlockInfo>> = [];
      for (; height <= end.blockHeight && pending.length < 12; height++) {
        pending.push(height === end.blockHeight ? Promise.resolve(end) : this.#blockAtHeight(height));
      }
      const blocks = await Promise.all(pending);
      for (const block of blocks) {
        if (BlockHash.toHexString(block.blockParent) !== BlockHash.toHexString(parent)) throw new Error('Finalized history is not contiguous');
        parent = block.blockHash;
      }
      for (const found of await Promise.all(blocks.map((block) => this.#events(tokenHex, block)))) events.push(...found);
    }
    if (BlockHash.toHexString(parent) !== BlockHash.toHexString(end.blockHash)) throw new Error('Finalized custody cursor diverged');
    return events;
  }

  async #events(tokenHex: string, block: BlockInfo): Promise<AuthorityEvent[]> {
    if (!block.transactionCount) return [];
    const events: AuthorityEvent[] = [];
    const blockHex = BlockHash.toHexString(block.blockHash);
    let expected = 0n;
    for await (const tx of this.#client.getBlockTransactionEvents(block.blockHash, AbortSignal.timeout(12_000))) {
      if (!tx || ('index' in tx && tx.index !== expected)) throw new Error('Incomplete or unordered transaction history');
      expected++;
      if (tx.type !== 'accountTransaction' || tx.transactionType !== 'update') continue;
      const txHex = TransactionHash.toHexString(tx.hash);
      for (const log of committedLogs(tx.events)) {
        const event = authorityEvent(log, tokenHex, `${blockHex}:${txHex}:${log.position}`);
        if (!event) continue;
        if (event.kind === 'transfer') {
          const [from, to] = await Promise.all([this.#canonicalAccount(event.from, block.blockHash), this.#canonicalAccount(event.to, block.blockHash)]);
          events.push({ ...event, from, to });
        } else {
          events.push(event);
        }
      }
    }
    if (expected !== block.transactionCount) throw new Error('Incomplete block transaction stream');
    return events;
  }
}
