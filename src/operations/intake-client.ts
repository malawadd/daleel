import { hasExactKeys, isAccessToken, isRecord, MAX_JOB_BYTES } from '../protocol.js';
import { jobStatuses } from './types.js';
import type { EnqueueJob, JobStatus, OpsIntakeJobStatus } from './types.js';

const originPattern = /^https?:\/\/[^/?#\\@%\s]+\/?$/i;
const loopbackOrigin = /^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?\/?$/i;
const jobUuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const requestIdentifier = /^[a-zA-Z0-9._:-]{1,128}$/;
const maxResponseBytes = 4096;
const maxTimeoutMs = 30_000;
const maxEpochMs = 8_640_000_000_000_000;

const messages = {
  INVALID_ORIGIN: 'Use a trusted HTTPS origin or a literal loopback HTTP origin.',
  INVALID_TOKEN: 'Provide a valid route intake token.',
  INVALID_TIMEOUT: 'Use an intake timeout from 1 to 30000 milliseconds.',
  INVALID_INPUT: 'The intake request is invalid.',
  INVALID_JOB_ID: 'Provide a valid job UUID.',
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
  if (Buffer.byteLength(serialized, 'utf8') > MAX_JOB_BYTES + 8192) {
    throw new OperationsIntakeClientError('BODY_TOO_LARGE');
  }
  return serialized;
}

function responseStatusIsValid(value: unknown): value is JobStatus {
  return jobStatuses.some((status) => status === value);
}

function discardBody(response: Response): void {
  void response.body?.cancel().catch(() => {});
}

async function boundedResponseJson(response: Response): Promise<unknown> {
  const mediaType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (mediaType !== 'application/json' || Number(response.headers.get('content-length')) > maxResponseBytes || !response.body) {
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
      if (size > maxResponseBytes) {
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
}: OperationsIntakeClientOptions): OperationsIntakeClient {
  const endpoint = trustedOrigin(origin);
  if (!isAccessToken(intakeToken)) throw new OperationsIntakeClientError('INVALID_TOKEN');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxTimeoutMs) {
    throw new OperationsIntakeClientError('INVALID_TIMEOUT');
  }
  const intake = new URL('/v1/operations/intake', endpoint);
  const statusEndpoint = new URL('/v1/operations/intake/status', endpoint);

  async function request(url: URL, body: string | undefined, signal?: AbortSignal) {
    if (signal?.aborted) throw new OperationsIntakeClientError('ABORTED');
    const deadline = AbortSignal.timeout(timeoutMs);
    const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
    try {
      const response = await fetch(url, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          authorization: `Bearer ${intakeToken}`, accept: 'application/json',
          ...(body !== undefined && { 'content-type': 'application/json' }),
        },
        body, redirect: 'manual', cache: 'no-store', signal: active,
      });
      if (response.status >= 300 && response.status < 400) {
        discardBody(response);
        throw new OperationsIntakeClientError('REDIRECT_REJECTED', response.status);
      }
      const data = await boundedResponseJson(response);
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
      const id = jobId.toLowerCase();
      const url = new URL(statusEndpoint);
      url.searchParams.set('jobId', id);
      const { data, status } = await request(url, undefined, signal);
      if (status !== 200 || !isRecord(data) || !hasExactKeys(data, ['id', 'status', 'updatedAt']) ||
          data.id !== id || !responseStatusIsValid(data.status) || typeof data.updatedAt !== 'number' ||
          !Number.isSafeInteger(data.updatedAt) || data.updatedAt < 0 || data.updatedAt > maxEpochMs) {
        throw new OperationsIntakeClientError('INVALID_RESPONSE', status);
      }
      return { id, status: data.status, updatedAt: data.updatedAt };
    },
  };
}
