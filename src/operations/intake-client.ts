import { hasExactKeys, isAccessToken, isContextValue, isRecord, MAX_JOB_BYTES } from '../protocol.js';
import { describeIntakeContract, MAX_OPERATIONS_INTAKE_REQUEST_BYTES } from './intake-contract.js';
import type { OpsIntakeBindingInfo, OpsIntakeContractInfo } from './intake-contract.js';
import { requestOperationsLoopback } from './loopback-http.js';
import { jobStatuses } from './types.js';
import type { EnqueueJob, JobStatus, OpsIntakeJobStatus, OpsIntakeRequestStatus } from './types.js';

const originPattern = /^https?:\/\/[^/?#\\@%\s]+\/?$/i;
const loopbackOrigin = /^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?\/?$/i;
const jobUuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const requestIdentifier = /^[a-zA-Z0-9._:-]{1,128}$/;
const maxResponseBytes = 4096;
const maxContractResponseBytes = 8192;
const maxBindingResponseBytes = maxContractResponseBytes + 1024;
const maxTimeoutMs = 30_000;
const maxEpochMs = 8_640_000_000_000_000;

const messages = {
  INVALID_ORIGIN: 'Use a trusted HTTPS origin or a literal loopback HTTP origin.',
  INVALID_TOKEN: 'Provide a valid route intake token.',
  INVALID_TIMEOUT: 'Use an intake timeout from 1 to 30000 milliseconds.',
  INVALID_INPUT: 'The intake request is invalid.',
  INVALID_JOB_ID: 'Provide a valid job UUID.',
  INVALID_REQUEST_ID: 'Provide the exact source request ID.',
  BODY_TOO_LARGE: 'The intake request exceeds the size limit.',
  ABORTED: 'The intake request was cancelled.',
  DEADLINE_EXCEEDED: 'The intake request exceeded its deadline.',
  NETWORK_ERROR: 'The Operations intake service could not be reached.',
  REDIRECT_REJECTED: 'The Operations intake service returned a redirect.',
  INVALID_RESPONSE: 'The Operations intake service returned an invalid response.',
  HTTP_ERROR: 'The Operations intake service rejected the request.',
  SERVICE_UNAVAILABLE: 'The Operations intake service is unavailable.',
  UNAUTHORIZED: 'The Operations intake credential was refused.',
  JOB_NOT_FOUND: 'No job matches the UUID for this intake credential.',
  ROUTE_NOT_FOUND: 'The intake credential does not identify an existing route.',
  REQUEST_CONFLICT: 'That request ID already belongs to different job content.',
  ROUTE_DRAINING: 'The route is draining and accepts no new jobs.',
  ROUTE_RETIRED: 'The route is retired.',
  INTAKE_CONTRACT_MISMATCH: 'The payload does not match the route intake contract.',
};

export type OperationsIntakeClientErrorCode = keyof typeof messages;

export class OperationsIntakeClientError extends Error {
  readonly retryable: boolean;

  constructor(readonly code: OperationsIntakeClientErrorCode, readonly status?: number) {
    super(messages[code]);
    this.name = 'OperationsIntakeClientError';
    this.retryable = code === 'DEADLINE_EXCEEDED' || code === 'NETWORK_ERROR' || code === 'SERVICE_UNAVAILABLE';
  }
}

export interface OperationsIntakeClientOptions {
  origin: string;
  intakeToken: string;
  timeoutMs?: number;
}

export interface OperationsIntakeRequestOptions {
  signal?: AbortSignal;
}

export type OperationsIntakeSubmission = Pick<EnqueueJob, 'requestId' | 'subject' | 'payload'>;

export interface OperationsIntakeAcknowledgment {
  id: string;
  status: JobStatus;
  duplicate: boolean;
}

export interface OperationsIntakeClient {
  enqueue(job: OperationsIntakeSubmission, options?: OperationsIntakeRequestOptions): Promise<OperationsIntakeAcknowledgment>;
  status(jobId: string, options?: OperationsIntakeRequestOptions): Promise<OpsIntakeJobStatus>;
  contract(options?: OperationsIntakeRequestOptions): Promise<OpsIntakeContractInfo>;
}

function trustedOrigin(value: string): URL {
  try {
    if (typeof value === 'string' && value === value.trim() && originPattern.test(value)) {
      const url = new URL(value);
      if (url.protocol === 'https:' || loopbackOrigin.test(value)) return url;
    }
  } catch { /* Do not expose a URL parser error that could include private configuration. */ }
  throw new OperationsIntakeClientError('INVALID_ORIGIN');
}

function serializeJob(job: OperationsIntakeSubmission): string {
  let serialized: string;
  try {
    if (!isRecord(job)) throw new OperationsIntakeClientError('INVALID_INPUT');
    const { requestId, subject, payload } = job;
    if (typeof requestId !== 'string' || !requestIdentifier.test(requestId) ||
        typeof subject !== 'string' || !subject.trim() || payload === undefined) {
      throw new OperationsIntakeClientError('INVALID_INPUT');
    }
    serialized = JSON.stringify({ requestId, subject, payload });
  } catch {
    throw new OperationsIntakeClientError('INVALID_INPUT');
  }
  if (typeof serialized !== 'string') throw new OperationsIntakeClientError('INVALID_INPUT');
  if (Buffer.byteLength(serialized, 'utf8') > MAX_OPERATIONS_INTAKE_REQUEST_BYTES) {
    throw new OperationsIntakeClientError('BODY_TOO_LARGE');
  }
  return serialized;
}

function responseStatusIsValid(value: unknown): value is JobStatus {
  return jobStatuses.some((status) => status === value);
}

function readIntakeContractInfo(data: unknown): OpsIntakeContractInfo | undefined {
  if (!isRecord(data) || !hasExactKeys(data, ['contract', 'contractDigest', 'maxPayloadBytes', 'maxRequestBytes']) ||
      data.maxPayloadBytes !== MAX_JOB_BYTES || data.maxRequestBytes !== MAX_OPERATIONS_INTAKE_REQUEST_BYTES) return;
  const limits = { maxPayloadBytes: data.maxPayloadBytes, maxRequestBytes: data.maxRequestBytes };
  if (data.contract === null) return data.contractDigest === null ? { contract: null, contractDigest: null, ...limits } : undefined;
  if (!isRecord(data.contract) || !Array.isArray(data.contract.fields)) return;
  const fields = data.contract.fields;
  try {
    const { intakeContract, intakeContractDigest } = describeIntakeContract(data.contract);
    if (data.contractDigest !== intakeContractDigest || !intakeContract.fields.every((field, index) =>
      field.name === fields[index].name && field.maxBytes === fields[index].maxBytes)) return;
    return { contract: intakeContract, contractDigest: intakeContractDigest, ...limits };
  } catch {
    return undefined;
  }
}

function readIntakeBindingInfo(data: unknown): OpsIntakeBindingInfo | undefined {
  if (!isRecord(data)) return;
  const { routeId, lifecycle, paused, ...contract } = data;
  if (!isContextValue(routeId) || (lifecycle !== 'active' && lifecycle !== 'draining' && lifecycle !== 'retired') ||
      typeof paused !== 'boolean') return;
  const info = readIntakeContractInfo(contract);
  return info && { routeId, lifecycle, paused, ...info };
}

function discardBody(response: Response): void {
  void response.body?.cancel().catch(() => {});
}

async function boundedResponseJson(response: Response, maxBytes: number): Promise<unknown> {
  const mediaType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (mediaType !== 'application/json' || Number(response.headers.get('content-length')) > maxBytes || !response.body) {
    discardBody(response);
    return undefined;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      size += result.value.byteLength;
      if (size > maxBytes) {
        void reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(result.value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
  } catch {
    return undefined;
  }
}

function responseError(status: number, data: unknown): OperationsIntakeClientError {
  const upstreamCode = isRecord(data) ? data.error : undefined;
  let code: OperationsIntakeClientErrorCode = 'HTTP_ERROR';
  if (status === 400) code = 'INVALID_INPUT';
  if (status === 401 || status === 403) code = 'UNAUTHORIZED';
  if (status === 404 && (upstreamCode === 'JOB_NOT_FOUND' || upstreamCode === 'ROUTE_NOT_FOUND')) code = upstreamCode;
  if (status === 409 && upstreamCode === 'REQUEST_CONFLICT') code = upstreamCode;
  if (status === 410 && (upstreamCode === 'ROUTE_DRAINING' || upstreamCode === 'ROUTE_RETIRED')) code = upstreamCode;
  if (status === 413) code = 'BODY_TOO_LARGE';
  if (status === 422 && upstreamCode === 'INTAKE_CONTRACT_MISMATCH') code = upstreamCode;
  if (status === 408 || status === 429 || status >= 500) code = 'SERVICE_UNAVAILABLE';
  return new OperationsIntakeClientError(code, status);
}

/** Make route-scoped intake requests from trusted server-side code. */
export function createOperationsIntakeClient({
  origin, intakeToken, timeoutMs = 10_000,
}: OperationsIntakeClientOptions): OperationsIntakeClient & {
  statusByRequestId(requestId: string, options?: OperationsIntakeRequestOptions): Promise<OpsIntakeRequestStatus>;
  binding(options?: OperationsIntakeRequestOptions): Promise<OpsIntakeBindingInfo>;
} {
  const endpoint = trustedOrigin(origin);
  if (!isAccessToken(intakeToken)) throw new OperationsIntakeClientError('INVALID_TOKEN');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxTimeoutMs) {
    throw new OperationsIntakeClientError('INVALID_TIMEOUT');
  }
  const intake = new URL('/v1/operations/intake', endpoint);
  const statusEndpoint = new URL('/v1/operations/intake/status', endpoint);
  const contractEndpoint = new URL('/v1/operations/intake/contract', endpoint);
  const bindingEndpoint = new URL('/v1/operations/intake/binding', endpoint);

  async function request(url: URL, body: string | undefined, signal?: AbortSignal, maxBytes = maxResponseBytes) {
    if (signal?.aborted) throw new OperationsIntakeClientError('ABORTED');
    const deadline = AbortSignal.timeout(timeoutMs);
    const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
    try {
      const init = {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          authorization: `Bearer ${intakeToken}`, accept: 'application/json',
          ...(body !== undefined && { 'content-type': 'application/json' }),
        },
        body, signal: active,
      } as const;
      const response = url.protocol === 'http:' ? await requestOperationsLoopback(url, { ...init, reuseConnection: true })
        : await fetch(url, { ...init, redirect: 'manual', cache: 'no-store' });
      if (response.status >= 300 && response.status < 400) {
        discardBody(response);
        throw new OperationsIntakeClientError('REDIRECT_REJECTED', response.status);
      }
      const data = await boundedResponseJson(response, maxBytes);
      if (!response.ok) throw responseError(response.status, data);
      return { data, status: response.status };
    } catch (error) {
      if (error instanceof OperationsIntakeClientError) throw error;
      if (active.aborted) {
        const timedOut = deadline.aborted && active.reason === deadline.reason;
        throw new OperationsIntakeClientError(timedOut ? 'DEADLINE_EXCEEDED' : 'ABORTED');
      }
      throw new OperationsIntakeClientError('NETWORK_ERROR');
    }
  }

  async function readStatus(key: 'jobId' | 'requestId', value: string, signal?: AbortSignal): Promise<OpsIntakeJobStatus> {
    const url = new URL(statusEndpoint);
    url.searchParams.set(key, value);
    const { data, status } = await request(url, undefined, signal);
    const fields = ['id', 'status', 'updatedAt'];
    if (key === 'requestId') fields.push('requestId');
    if (status !== 200 || !isRecord(data) || !hasExactKeys(data, fields) ||
        typeof data.id !== 'string' || !jobUuid.test(data.id) || (key === 'jobId' ? data.id !== value : data.requestId !== value) ||
        !responseStatusIsValid(data.status) || typeof data.updatedAt !== 'number' ||
        !Number.isSafeInteger(data.updatedAt) || data.updatedAt < 0 || data.updatedAt > maxEpochMs) {
      throw new OperationsIntakeClientError('INVALID_RESPONSE', status);
    }
    return { id: data.id, status: data.status, updatedAt: data.updatedAt };
  }

  return {
    async enqueue(job, { signal } = {}) {
      if (signal?.aborted) throw new OperationsIntakeClientError('ABORTED');
      const { data, status } = await request(intake, serializeJob(job), signal);
      if ((status !== 200 && status !== 201) || !isRecord(data) || !hasExactKeys(data, ['id', 'status', 'duplicate']) ||
          typeof data.id !== 'string' || !jobUuid.test(data.id) || !responseStatusIsValid(data.status) ||
          data.duplicate !== (status === 200)) {
        throw new OperationsIntakeClientError('INVALID_RESPONSE', status);
      }
      return { id: data.id, status: data.status, duplicate: data.duplicate };
    },
    async status(jobId, { signal } = {}) {
      if (signal?.aborted) throw new OperationsIntakeClientError('ABORTED');
      if (typeof jobId !== 'string' || jobId.length !== 36 || !jobUuid.test(jobId.toLowerCase())) {
        throw new OperationsIntakeClientError('INVALID_JOB_ID');
      }
      return readStatus('jobId', jobId.toLowerCase(), signal);
    },
    async statusByRequestId(requestId, { signal } = {}) {
      if (signal?.aborted) throw new OperationsIntakeClientError('ABORTED');
      if (typeof requestId !== 'string' || !requestIdentifier.test(requestId)) {
        throw new OperationsIntakeClientError('INVALID_REQUEST_ID');
      }
      return { ...await readStatus('requestId', requestId, signal), requestId };
    },
    async contract({ signal } = {}) {
      const { data, status } = await request(contractEndpoint, undefined, signal, maxContractResponseBytes);
      const info = status === 200 ? readIntakeContractInfo(data) : undefined;
      if (!info) throw new OperationsIntakeClientError('INVALID_RESPONSE', status);
      return info;
    },
    async binding({ signal } = {}) {
      const { data, status } = await request(bindingEndpoint, undefined, signal, maxBindingResponseBytes);
      const info = status === 200 ? readIntakeBindingInfo(data) : undefined;
      if (!info) throw new OperationsIntakeClientError('INVALID_RESPONSE', status);
      return info;
    },
  };
}
