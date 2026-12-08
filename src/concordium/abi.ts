import { AccountAddress, ContractAddress } from '@concordium/web-sdk';
import type { ContractTraceEvent } from '@concordium/web-sdk';
import type { AuthorityEvent } from '../types.js';

export const TESTNET_GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
export const TESTNET_CHAIN_ID = `ccd:${TESTNET_GENESIS.slice(0, 32)}`;
export const TESTNET_REGISTRY: ContractAddress.Type = ContractAddress.create(12802n, 0n);
export const TESTNET_KEYS: ContractAddress.Type = ContractAddress.create(12801n, 0n);
export const TESTNET_REGISTRY_MODULE = '0e57473715d1c2a364fa626b8783688db32b7fac9d0e2fc97043da91e1a7d3eb';
export const TESTNET_KEYS_MODULE = '3236c12fade1b559935906df2e0e43a372234eac5d40599d6e6cb12cdd6b9afd';
export const KEY_NAMESPACE = 'solana:mainnet';
export const KEY_TYPE = 'ed25519';

export function tokenToHex(tokenId: string): string {
  if (!/^(0|[1-9]\d{0,19})$/.test(tokenId)) throw new Error('Invalid registry token ID');
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(tokenId));
  return bytes.toString('hex');
}

export function accountAliasEqual(left: string, right: string): boolean {
  return AccountAddress.isAlias(AccountAddress.fromBase58(left), AccountAddress.fromBase58(right));
}

export function sameContract(left: ContractAddress.Type, right: ContractAddress.Type): boolean {
  return left.index === right.index && left.subindex === right.subindex;
}

interface Log {
  address: ContractAddress.Type;
  position: string;
  bytes?: Uint8Array;
  upgraded?: true;
}

export function committedLogs(trace: readonly (ContractTraceEvent | null)[]): Log[] {
  const logs: Log[] = [];
  const nested: Array<{ address: ContractAddress.Type; start: number }> = [];
  for (const [position, effect] of trace.entries()) {
    if (!effect) throw new Error('Unknown contract trace element');
    switch (effect.tag) {
      case 'Updated':
      case 'Interrupted': {
        for (const [index, event] of effect.events.entries()) {
          logs.push({ address: effect.address, position: `${position}:${index}`, bytes: event.buffer });
        }
        if (effect.tag === 'Interrupted') nested.push({ address: effect.address, start: logs.length });
        break;
      }
      case 'Resumed': {
        const call = nested.pop();
        if (!call || !sameContract(call.address, effect.address)) throw new Error('Unmatched contract call trace');
        if (!effect.success) logs.length = call.start;
        break;
      }
      case 'Upgraded':
        logs.push({ address: effect.address, position: `${position}`, upgraded: true });
        break;
      case 'Transferred':
        break;
      default:
        throw new Error('Unsupported contract trace element');
    }
  }
  if (nested.length) throw new Error('Incomplete contract call trace');
  return logs;
}

class Decoder {
  #offset = 0;
  constructor(private readonly bytes: Buffer) {}

  take(size: number): Buffer {
    if (size < 0 || this.#offset + size > this.bytes.length) throw new Error('Truncated registry event');
    const result = this.bytes.subarray(this.#offset, this.#offset + size);
    this.#offset += size;
    return result;
  }

  u8(): number { return this.take(1).readUInt8(); }
  u64(): bigint { return this.take(8).readBigUInt64LE(); }
  vector(): Buffer { return this.take(this.take(4).readUInt32LE()); }
  account(): string { return AccountAddress.toBase58(AccountAddress.fromBuffer(Uint8Array.from(this.take(32)).buffer)); }
  contract(): ContractAddress.Type { return ContractAddress.create(this.u64(), this.u64()); }

  address(): string {
    if (this.u8() !== 0) throw new Error('Unexpected contract owner in agent transfer');
    return this.account();
  }

  externalKey(): string | null {
    const namespace = this.vector().toString();
    const keyType = this.vector().toString();
    const key = this.vector();
    return namespace === KEY_NAMESPACE && keyType === KEY_TYPE && key.length === 32 ? key.toString('hex') : null;
  }

  reference(): string | null {
    const present = this.u8();
    if (present === 0) return null;
    if (present !== 1) throw new Error('Invalid reference option in registry event');
    if (!sameContract(this.contract(), TESTNET_KEYS)) return null;
    if (this.u8() !== 0) throw new Error('Unsupported external reference variant');
    return this.externalKey();
  }
}

function cis2Amount(decoder: Decoder): bigint {
  let value = 0n;
  for (let shift = 0n; shift < 256n; shift += 7n) {
    const byte = decoder.u8();
    value |= BigInt(byte & 0x7f) << shift;
    if (!(byte & 0x80)) return value;
  }
  throw new Error('Invalid CIS-2 transfer amount');
}

export function authorityEvent(log: Log, tokenHex: string, id: string): AuthorityEvent | undefined {
  const isRegistry = sameContract(log.address, TESTNET_REGISTRY);
  const isKeys = sameContract(log.address, TESTNET_KEYS);
  if (!isRegistry && !isKeys) return undefined;
  if (log.upgraded) throw new Error('Registry module changed during the observed history');
  if (!log.bytes) throw new Error('Missing registry event');
  const decoder = new Decoder(Buffer.from(log.bytes));
  const tag = decoder.u8();

  if (isKeys) {
    if (tag !== 231 && tag !== 232) return undefined;
    decoder.account();
    const keyHex = decoder.externalKey();
    return keyHex ? { id, kind: 'key', keyHex } : undefined;
  }

  if (tag === 248) {
    const previous = decoder.contract();
    const next = decoder.contract();
    if (!sameContract(previous, TESTNET_KEYS) || !sameContract(next, TESTNET_KEYS)) {
      throw new Error('CIS-8 dependency changed during the observed history');
    }
    return undefined;
  }

  if (tag !== 255 && tag !== 242 && tag !== 244) return undefined;
  if (decoder.take(decoder.u8()).toString('hex') !== tokenHex) return undefined;
  switch (tag) {
    case 255: {
      if (cis2Amount(decoder) !== 1n) throw new Error('Unexpected amount in agent transfer');
      return { id, kind: 'transfer', from: decoder.address(), to: decoder.address() };
    }
    case 242:
      return { id, kind: 'reference', keyHex: decoder.reference() };
    case 244:
      return { id, kind: 'status', active: false };
  }
}
