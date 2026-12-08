import { isIP } from 'node:net';
import {
  AccountAddress, BlockHash, ContractAddress, ContractName, Energy, EntrypointName, ModuleReference, ReceiveName, TransactionHash,
} from '@concordium/web-sdk';
import type { BlockInfo, ConsensusStatus } from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { deserializeReceiveReturnValue, serializeUpdateContractParameters } from '@concordium/web-sdk/schema';
import {
  KEY_NAMESPACE, KEY_TYPE, TESTNET_CHAIN_ID, TESTNET_GENESIS, TESTNET_KEYS, TESTNET_KEYS_MODULE, TESTNET_REGISTRY,
  TESTNET_REGISTRY_MODULE, accountAliasEqual, authorityEvent, committedLogs, tokenToHex,
} from './concordium/abi.js';
import { FinalizedCache, NodeRequestBudget, nodeBudget } from './concordium/requests.js';
import type { AuthorityEvent, ChainReader, ChainSnapshot, Checkpoint, IncrementalChainRead } from './types.js';

export { TESTNET_CHAIN_ID, accountAliasEqual };

interface Registry {
  address: ContractAddress.Type;
  name: string;
  module: string;
}

interface Endpoint {
  host: string;
  port: number;
}

interface RegistryNetwork {
  genesis: string;
  endpoint: Endpoint;
  registry: Registry;
  keys: Registry;
}

const networks = {
  testnet: {
    genesis: TESTNET_GENESIS,
    endpoint: { host: 'grpc.testnet.concordium.com', port: 20_000 },
    registry: { address: TESTNET_REGISTRY, name: 'CIS-8004', module: TESTNET_REGISTRY_MODULE },
    keys: { address: TESTNET_KEYS, name: 'CIS-8', module: TESTNET_KEYS_MODULE },
  },
  mainnet: {
    genesis: '9dd9ca4d19e9393877d2c44b70f89acbfc0883c2243e5eeaecc0d1cd0503f478',
    endpoint: { host: 'grpc.mainnet.concordium.software', port: 20_000 },
    registry: { address: ContractAddress.create(10082n, 0n), name: 'CIS-8004', module: TESTNET_REGISTRY_MODULE },
    keys: { address: ContractAddress.create(10081n, 0n), name: 'CIS-8', module: TESTNET_KEYS_MODULE },
  },
} satisfies Record<string, RegistryNetwork>;

type RegistrySnapshot = {
  status: 'eligible' | 'inactive' | 'missing-attachment' | 'unsupported-attachment' | 'unverified-attachment' | 'agent-not-found';
  owner: string | null;
  active: boolean;
  keyHex: string | null;
};

class FinalizedNode {
  readonly client: ConcordiumGRPCNodeClient;
  readonly blocksByHash = new FinalizedCache<string, BlockInfo>(2048);
  readonly blocksByHeight = new FinalizedCache<bigint, BlockInfo>(2048);
  readonly modulePins = new FinalizedCache<string, ArrayBuffer>(1024);
  readonly schemas = new FinalizedCache<string, ArrayBuffer>(4);
  readonly accountsByAliasBase = new FinalizedCache<string, string>(512);
  readonly snapshots = new FinalizedCache<string, RegistrySnapshot>(256);
  readonly traces = new FinalizedCache<string, Array<{ hash: string; logs: ReturnType<typeof committedLogs> }>>(1024);
  #pendingHead: Promise<ConsensusStatus> | undefined;

  constructor(readonly endpoint: Endpoint, readonly budget: NodeRequestBudget) {
    this.client = new ConcordiumGRPCNodeClient(endpoint.host, endpoint.port, credentials.createSsl(), { timeout: 12_000 });
  }

  consensusHead(): Promise<ConsensusStatus> {
    this.#pendingHead ??= this.budget.run(() => this.client.getConsensusStatus()).finally(() => { this.#pendingHead = undefined; });
    return this.#pendingHead;
  }
}

const officialTestnetNode = new FinalizedNode(networks.testnet.endpoint, nodeBudget);
const configuredNodes = new Map<string, FinalizedNode>();

function configuredNode(endpoint: Endpoint): FinalizedNode {
  if (!endpoint || typeof endpoint.host !== 'string' || !Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65_535) {
    throw new Error('A Concordium gRPC endpoint requires a host and port from 1 to 65535');
  }
  const supplied = endpoint.host.toLowerCase();
  const address = supplied.startsWith('[') && supplied.endsWith(']') ? supplied.slice(1, -1) : supplied;
  let host: string;
  if (isIP(address) === 6 && !address.includes('%')) {
    host = new URL(`https://[${address}]`).hostname;
  } else {
    const name = supplied.replace(/\.$/, '');
    if (!name || name.length > 253 || (name.includes('.') && /^[\d.]+$/.test(name) && isIP(name) !== 4)
      || !name.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
      throw new Error('Invalid Concordium gRPC endpoint host');
    }
    host = name;
  }
  const port = endpoint.port;
  if (host === networks.testnet.endpoint.host && port === networks.testnet.endpoint.port) return officialTestnetNode;
  const key = `${host}:${port}`;
  let node = configuredNodes.get(key);
  if (!node) {
    node = new FinalizedNode({ host, port }, new NodeRequestBudget());
    configuredNodes.set(key, node);
  }
  return node;
}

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

function referenceKey(value: unknown, expected: ContractAddress.Type) {
  const stored = optional(value, 'external reference option');
  if (stored === undefined) return { status: 'missing-attachment' } as const;
  const ref = asRecord(stored, 'external reference');
  const contract = asRecord(ref.contract_address, 'external key registry address');
  if (String(contract.index) !== expected.index.toString() || String(contract.subindex) !== expected.subindex.toString()) {
    return { status: 'unsupported-attachment' } as const;
  }
  const key = externalKey(one(asRecord(ref.kind, 'external reference kind').Cis8, 'CIS-8 key'));
  return key ? { status: 'candidate', ...key } as const : { status: 'unsupported-attachment' } as const;
}

function checkpoint(block: BlockInfo): Checkpoint {
  return { height: block.blockHeight.toString(), hash: BlockHash.toHexString(block.blockHash), timeMs: block.blockSlotTime.getTime() };
}

export interface ConcordiumTestnetOptions {
  /** Maximum gap the reader will reconcile in a single call. No history is skipped. */
  maxHistoryBlocks?: number;
  /** Maximum finalized blocks read per incremental step. Defaults to 64 or the history limit if smaller. */
  replayBatchBlocks?: number;
  /** Customer-operated Concordium Testnet gRPC endpoint. TLS and all chain pins are still required. */
  endpoint?: { host: string; port: number };
}

class FinalizedRegistryReader {
  readonly #node: FinalizedNode;

  constructor(private readonly network: RegistryNetwork, endpoint = network.endpoint) {
    this.#node = configuredNode(endpoint);
  }

  async preflight(tokenId: string) {
    const tokenHex = tokenToHex(tokenId);
    const end = await this.#end();
    const { status, owner, keyHex } = await this.#cachedSnapshot(tokenHex, end);
    return { checkpoint: checkpoint(end), status, owner, keyHex, endpoint: { ...this.#node.endpoint } };
  }

  async readTestnet(tokenId: string, maxHistory: bigint, after?: Checkpoint, until?: Checkpoint): Promise<ChainSnapshot> {
    const tokenHex = tokenToHex(tokenId);
    const end = await this.#end(until);
    const start = after ? await this.#verifiedBlock(after) : undefined;
    return this.#chainSnapshot(tokenHex, end, maxHistory, start);
  }

  async readIncremental(tokenId: string, after: Checkpoint, batch: bigint): Promise<IncrementalChainRead> {
    const tokenHex = tokenToHex(tokenId);
    const [head, start] = await Promise.all([this.#end(), this.#verifiedBlock(after)]);
    const distance = head.blockHeight - start.blockHeight;
    if (distance < 0n) throw new Error('Finalized head is behind the saved checkpoint');
    const end = distance <= batch ? head : await this.#blockAtHeight(start.blockHeight + batch);
    const snapshot = await this.#chainSnapshot(tokenHex, end, batch, start);
    return { snapshot, head: checkpoint(head) };
  }

  async #chainSnapshot(tokenHex: string, end: BlockInfo, maxHistory: bigint, start?: BlockInfo): Promise<ChainSnapshot> {
    const [state, history] = await Promise.all([
      this.#cachedSnapshot(tokenHex, end),
      start ? this.#history(tokenHex, start, end, maxHistory) : Promise.resolve([]),
    ]);
    if (state.owner === null) throw new Error('Invalid agent record');
    return { checkpoint: checkpoint(end), owner: state.owner, active: state.active, keyHex: state.keyHex, events: history };
  }

  async #end(until?: Checkpoint): Promise<BlockInfo> {
    const consensus = await this.#node.consensusHead();
    if (BlockHash.toHexString(consensus.genesisBlock) !== this.network.genesis) throw new Error('Unexpected Concordium network');
    return until ? this.#verifiedBlock(until) : this.#block(consensus.lastFinalizedBlock);
  }

  #cachedSnapshot(tokenHex: string, block: BlockInfo): Promise<RegistrySnapshot> {
    const key = `${this.network.genesis}:${tokenHex}:${BlockHash.toHexString(block.blockHash)}`;
    return this.#node.snapshots.load(key, () => this.#snapshot(tokenHex, block));
  }

  async #verifiedBlock(expected: Checkpoint): Promise<BlockInfo> {
    if (!/^[\da-f]{64}$/.test(expected.hash) || !/^(0|[1-9]\d*)$/.test(expected.height) || !Number.isSafeInteger(expected.timeMs)) {
      throw new Error('Invalid finalized checkpoint');
    }
    const block = await this.#block(BlockHash.fromHexString(expected.hash));
    const actual = checkpoint(block);
    if (!block.finalized || actual.hash !== expected.hash || actual.height !== expected.height || actual.timeMs !== expected.timeMs) {
      throw new Error('Finalized checkpoint differs from the node');
    }
    return block;
  }

  async #module(spec: Registry, block: BlockHash.Type): Promise<ArrayBuffer> {
    const { client, budget, modulePins, schemas } = this.#node;
    return modulePins.load(`${spec.address.index}:${spec.address.subindex}:${spec.module}:${BlockHash.toHexString(block)}`, async () => {
      const info = await budget.run(() => client.getInstanceInfo(spec.address, block));
      if (ModuleReference.toHexString(info.sourceModule) !== spec.module) throw new Error(`Unsupported ${spec.name} module`);
      return schemas.load(spec.module, async () => {
        const schema = await budget.run(() => client.getEmbeddedSchema(info.sourceModule, block));
        if (!schema) throw new Error(`Missing ${spec.name} schema`);
        return schema.buffer;
      });
    });
  }

  async #query(spec: Registry, method: string, input: unknown, block: BlockHash.Type, schema: ArrayBuffer): Promise<unknown> {
    const { client, budget } = this.#node;
    const contractName = ContractName.fromString(spec.name);
    const functionName = EntrypointName.fromString(method);
    const parameter = serializeUpdateContractParameters(contractName, functionName, input, schema);
    const result = await budget.run(() => client.invokeContract({
      contract: spec.address, method: ReceiveName.fromString(`${spec.name}.${method}`),
      parameter, energy: Energy.create(20_000n),
    }, block));
    if (result.tag !== 'success' || !result.returnValue) throw new Error(`Unable to read ${spec.name}.${method}`);
    return deserializeReceiveReturnValue(Uint8Array.from(result.returnValue.buffer).buffer, schema, contractName, functionName);
  }

  async #snapshot(tokenHex: string, block: BlockInfo): Promise<RegistrySnapshot> {
    const hash = block.blockHash;
    const { registry, keys } = this.network;
    const [registrySchema, keySchema] = await Promise.all([this.#module(registry, hash), this.#module(keys, hash)]);
    const candidate = optional(await this.#query(registry, 'agentOf', tokenHex, hash, registrySchema), 'agent lookup');
    if (candidate === undefined) return { status: 'agent-not-found', owner: null, active: false, keyHex: null };
    const record = asRecord(candidate, 'agent record');
    if (record.token_id !== tokenHex) throw new Error('Registry returned a different token');
    const owner = account(record.owner_account);
    const active = activeStatus(record.status);
    const canonicalOwner = await this.#canonicalAccount(owner, hash);
    if (!active) return { status: 'inactive', owner: canonicalOwner, active, keyHex: null };
    const reference = referenceKey(record.external_reference, keys.address);
    if (reference.status !== 'candidate') return { status: reference.status, owner: canonicalOwner, active, keyHex: null };

    const lookupKey = { namespace: KEY_NAMESPACE, key_type: KEY_TYPE, public_key: reference.publicKey };
    const { index, subindex } = keys.address;
    const lookupRef = { contract_address: { index, subindex }, kind: { Cis8: [lookupKey] } };
    const [reverse, binding] = await Promise.all([
      this.#query(registry, 'agentByExternalReference', lookupRef, hash, registrySchema),
      this.#query(keys, 'ownerOfKey', { external_key: lookupKey }, hash, keySchema),
    ]);
    const reverseResult = optional(reverse, 'reverse registry lookup');
    const registration = optional(binding, 'external key owner lookup');
    if (!reverseResult || !registration) return { status: 'unverified-attachment', owner: canonicalOwner, active, keyHex: null };
    const reverseRecord = asRecord(reverseResult, 'reverse agent record');
    const keyRecord = asRecord(registration, 'external key registration');
    const reverseReference = referenceKey(reverseRecord.external_reference, keys.address);
    const matching = reverseRecord.token_id === tokenHex && activeStatus(reverseRecord.status)
      && accountAliasEqual(account(reverseRecord.owner_account), owner)
      && reverseReference.status === 'candidate' && reverseReference.keyHex === reference.keyHex
      && activeStatus(keyRecord.status) && accountAliasEqual(account(keyRecord.owner), owner)
      && externalKey(keyRecord.external_key)?.keyHex === reference.keyHex && keyRecord.proof_scheme === 'solana-ed25519';
    return { status: matching ? 'eligible' : 'unverified-attachment', owner: canonicalOwner, active, keyHex: matching ? reference.keyHex : null };
  }

  async #canonicalAccount(address: string, block: BlockHash.Type): Promise<string> {
    const { client, budget, accountsByAliasBase } = this.#node;
    const supplied = AccountAddress.fromBase58(address);
    return accountsByAliasBase.load(Buffer.from(supplied.decodedAddress.subarray(0, 29)).toString('hex'), async () => {
      const info = await budget.run(() => client.getAccountInfo(supplied, block));
      if (!AccountAddress.isAlias(supplied, info.accountAddress)) throw new Error('Node returned a different account');
      return AccountAddress.toBase58(info.accountAddress);
    });
  }

  async #block(hash: BlockHash.Type): Promise<BlockInfo> {
    const { client, budget, blocksByHash, blocksByHeight } = this.#node;
    const id = BlockHash.toHexString(hash);
    return blocksByHash.load(id, async () => {
      const block = await budget.run(() => client.getBlockInfo(hash));
      if (!block.finalized || BlockHash.toHexString(block.blockHash) !== id) throw new Error('Concordium block is not finalized');
      blocksByHeight.set(block.blockHeight, block);
      return block;
    });
  }

  async #blockAtHeight(height: bigint): Promise<BlockInfo> {
    const { client, budget, blocksByHeight, blocksByHash } = this.#node;
    return blocksByHeight.load(height, async () => {
      const hashes = await budget.run(() => client.getBlocksAtHeight(height));
      const finalized = (await Promise.all(hashes.map((hash) => budget.run(() => client.getBlockInfo(hash))))).filter((block) => block.finalized);
      if (finalized.length !== 1 || finalized[0]?.blockHeight !== height) throw new Error('Incomplete finalized block history');
      const block = finalized[0];
      blocksByHash.set(BlockHash.toHexString(block.blockHash), block);
      return block;
    });
  }

  async #backwardPart(firstExclusive: bigint, end: BlockInfo): Promise<BlockInfo[]> {
    const descending = [end];
    let current = end;
    while (current.blockHeight > firstExclusive + 1n) {
      const parent = await this.#block(current.blockParent);
      if (parent.blockHeight + 1n !== current.blockHeight) throw new Error('Incomplete finalized block history');
      descending.push(parent);
      current = parent;
    }
    return descending.reverse();
  }

  async #history(tokenHex: string, start: BlockInfo, end: BlockInfo, maxHistory: bigint): Promise<AuthorityEvent[]> {
    const distance = end.blockHeight - start.blockHeight;
    if (distance < 0n || distance > maxHistory) throw new Error('Concordium history outside the replay window');
    const { registry, keys } = this.network;
    await Promise.all([this.#module(registry, start.blockHash), this.#module(keys, start.blockHash)]);
    let parent = start.blockHash;
    const events: AuthorityEvent[] = [];
    for (let height = start.blockHeight; height < end.blockHeight;) {
      // Sparse height anchors let us walk parents in parallel with about one RPC per block.
      const pending: Array<Promise<BlockInfo[]>> = [];
      for (; height < end.blockHeight && pending.length < 4;) {
        const first = height;
        height = end.blockHeight - first <= 8n ? end.blockHeight : first + 8n;
        const anchor = height === end.blockHeight ? Promise.resolve(end) : this.#blockAtHeight(height);
        pending.push(anchor.then((final) => this.#backwardPart(first, final)));
      }
      const blocks = (await Promise.all(pending)).flat();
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
    const { client, budget, traces } = this.#node;
    if (!block.transactionCount) return [];
    const events: AuthorityEvent[] = [];
    const blockHex = BlockHash.toHexString(block.blockHash);
    const transactions = await traces.load(blockHex, () => budget.run(async () => {
      const collected: Array<{ hash: string; logs: ReturnType<typeof committedLogs> }> = [];
      let expected = 0n;
      for await (const tx of client.getBlockTransactionEvents(block.blockHash, AbortSignal.timeout(12_000))) {
        if (!tx || ('index' in tx && tx.index !== expected)) throw new Error('Incomplete or unordered transaction history');
        expected++;
        if (tx.type !== 'accountTransaction' || tx.transactionType !== 'update') continue;
        collected.push({ hash: TransactionHash.toHexString(tx.hash), logs: committedLogs(tx.events) });
      }
      if (expected !== block.transactionCount) throw new Error('Incomplete block transaction stream');
      return collected;
    }));
    for (const tx of transactions) {
      for (const log of tx.logs) {
        const event = authorityEvent(log, tokenHex, `${blockHex}:${tx.hash}:${log.position}`);
        if (!event) continue;
        if (event.kind === 'transfer') {
          const [from, to] = await Promise.all([this.#canonicalAccount(event.from, block.blockHash), this.#canonicalAccount(event.to, block.blockHash)]);
          events.push({ ...event, from, to });
        } else {
          events.push(event);
        }
      }
    }
    return events;
  }
}

export class ConcordiumTestnetReader implements ChainReader {
  readonly chainId = TESTNET_CHAIN_ID;
  readonly #maxHistory: bigint;
  readonly #replayBatch: bigint;
  readonly #reader: FinalizedRegistryReader;

  constructor({ maxHistoryBlocks = 512, replayBatchBlocks = Math.min(64, maxHistoryBlocks), endpoint }: ConcordiumTestnetOptions = {}) {
    if (!Number.isSafeInteger(maxHistoryBlocks) || maxHistoryBlocks < 1 || maxHistoryBlocks > 10_000) {
      throw new Error('maxHistoryBlocks must be an integer from 1 to 10000');
    }
    this.#maxHistory = BigInt(maxHistoryBlocks);
    if (!Number.isSafeInteger(replayBatchBlocks) || replayBatchBlocks < 1 || replayBatchBlocks > Math.min(512, maxHistoryBlocks)) {
      throw new Error('replayBatchBlocks must be from 1 through 512 and within maxHistoryBlocks');
    }
    this.#replayBatch = BigInt(replayBatchBlocks);
    this.#reader = new FinalizedRegistryReader(networks.testnet, endpoint);
  }

  read(tokenId: string, after?: Checkpoint, until?: Checkpoint): Promise<ChainSnapshot> {
    return this.#reader.readTestnet(tokenId, this.#maxHistory, after, until);
  }

  readIncremental(tokenId: string, after: Checkpoint): Promise<IncrementalChainRead> {
    return this.#reader.readIncremental(tokenId, after, this.#replayBatch);
  }
}

export interface ConcordiumSupplierPreflightOptions {
  tokenId: string;
  network?: 'mainnet' | 'testnet';
  /** Customer-operated gRPC endpoint with TLS. Network and module pins still apply. */
  endpoint?: Endpoint;
}

export interface ConcordiumSupplierPreflightReport {
  scope: 'registry-attachment';
  trust: 'tls-rpc';
  network: NonNullable<ConcordiumSupplierPreflightOptions['network']>;
  chainId: string;
  tokenId: string;
  checkpoint: Checkpoint;
  endpoint: Endpoint;
  status: RegistrySnapshot['status'];
  owner: string | null;
  keyHex: string | null;
}

export async function preflightConcordiumSupplier({ tokenId, network = 'mainnet', endpoint }: ConcordiumSupplierPreflightOptions): Promise<ConcordiumSupplierPreflightReport> {
  if (network !== 'mainnet' && network !== 'testnet') throw new Error('Preflight requires Concordium Mainnet or Testnet');
  if (typeof tokenId !== 'string') throw new Error('Invalid registry token ID');
  const deployment = networks[network];
  const result = await new FinalizedRegistryReader(deployment, endpoint).preflight(tokenId);
  return { scope: 'registry-attachment', trust: 'tls-rpc', network, chainId: `ccd:${deployment.genesis.slice(0, 32)}`, tokenId, ...result };
}
