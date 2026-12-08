import { createHash } from 'node:crypto';
import { hasExactKeys, isRecord, MAX_JOB_BYTES } from '../protocol.js';
import type { OpsRouteLifecycle } from './types.js';

export const MAX_OPERATIONS_INTAKE_REQUEST_BYTES = MAX_JOB_BYTES + 8192;

const fieldTypes = ['string', 'number', 'boolean'] as const;
const fieldName = /^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/;
const defaultStringBytes = 256;
const maximumStringBytes = 1024;

export type OpsIntakeFieldType = typeof fieldTypes[number];

export interface OpsIntakeField {
  name: string;
  type: OpsIntakeFieldType;
  required: boolean;
  maxBytes?: number;
}

export interface OpsIntakeContract {
  version: 1;
  fields: OpsIntakeField[];
}

export type OpsIntakeContractInfo = {
  maxPayloadBytes: number;
  maxRequestBytes: number;
} & (
  | { contract: OpsIntakeContract; contractDigest: string }
  | { contract: null; contractDigest: null }
);

export type OpsIntakeBindingInfo = OpsIntakeContractInfo & {
  routeId: string;
  lifecycle: OpsRouteLifecycle;
  paused: boolean;
};

export function parseIntakeContract(input: unknown): OpsIntakeContract {
  const invalid = () => new Error('An intake contract needs 1 to 64 distinct scalar fields with supported string limits.');
  if (!isRecord(input) || !hasExactKeys(input, ['version', 'fields']) || input.version !== 1 ||
      !Array.isArray(input.fields) || input.fields.length < 1 || input.fields.length > 64) throw invalid();
  const fields: OpsIntakeField[] = [];
  const names = new Set<string>();
  for (const field of input.fields) {
    if (!isRecord(field)) throw invalid();
    const hasLimit = Object.hasOwn(field, 'maxBytes');
    if (!hasExactKeys(field, ['name', 'type', 'required', ...(hasLimit ? ['maxBytes'] : [])]) ||
        typeof field.name !== 'string' || !fieldName.test(field.name) || typeof field.required !== 'boolean' ||
        !fieldTypes.includes(field.type as OpsIntakeFieldType) || names.has(field.name)) throw invalid();
    const type = field.type as OpsIntakeFieldType;
    const maxBytes = hasLimit ? field.maxBytes : defaultStringBytes;
    if (typeof maxBytes !== 'number' || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > maximumStringBytes ||
        (hasLimit && type !== 'string')) throw invalid();
    names.add(field.name);
    fields.push({ name: field.name, type, required: field.required, ...(type === 'string' && { maxBytes }) });
  }
  fields.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return { version: 1, fields };
}

export function describeIntakeContract(input: unknown): { intakeContract: OpsIntakeContract; intakeContractDigest: string } {
  const intakeContract = parseIntakeContract(input);
  const digest = createHash('sha256').update(JSON.stringify(intakeContract), 'utf8').digest('hex');
  return { intakeContract, intakeContractDigest: `sha256:${digest}` };
}

/** Validate the exact JSON data the queue will retain and the approved recipient may receive. */
export function matchesIntakeContract(contract: OpsIntakeContract, payload: unknown): boolean {
  if (!isRecord(payload)) return false;
  const fields = new Map(contract.fields.map((field) => [field.name, field]));
  for (const [name, value] of Object.entries(payload)) {
    const field = fields.get(name);
    if (!field || typeof value !== field.type || (typeof value === 'number' && !Number.isFinite(value))) return false;
    if (typeof value === 'string' && Buffer.byteLength(value, 'utf8') > (field.maxBytes ?? defaultStringBytes)) return false;
  }
  return contract.fields.every(({ name, required }) => !required || Object.hasOwn(payload, name));
}
