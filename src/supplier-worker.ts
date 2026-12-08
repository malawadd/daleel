import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { isAccessToken, MAX_JOB_BYTES } from './protocol.js';
import { dispatchStorageKey } from './store.js';
import type { SupplierHandlerOptions } from './supplier.js';

const loopbackUrl = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):[0-9]{1,5}\/[a-zA-Z0-9/_-]+$/;
const idempotencyHeader = 'Idempotency-Key';
const digestHeader = 'X-Daleel-Request-SHA256';

export interface LoopbackSupplierWorkerOptions {
  endpoint: string;
  workerToken: string;
  timeoutMs?: number;
  /** Optional local read-only lookup after a lost worker response. */
  completionEndpoint?: string;
}

function localEndpoint(endpoint: string): URL {
  try {
    if (typeof endpoint !== 'string' || !loopbackUrl.test(endpoint)) throw new Error();
    const url = new URL(endpoint);
    if (url.port === '0') throw new Error();
    return url;
  } catch {
    throw new Error('Configure a literal loopback HTTP worker URL with a port and a fixed path.');
  }
}

/** Connect a supplier handler to a trusted local service that confirms durable completion. */
export function createLoopbackSupplierWorker({
  endpoint, workerToken, timeoutMs = 2000, completionEndpoint,
}: LoopbackSupplierWorkerOptions): SupplierHandlerOptions['executeJob'] {
  const url = localEndpoint(endpoint);
  const completion = completionEndpoint === undefined ? undefined : localEndpoint(completionEndpoint);
  if (completion && (completion.origin !== url.origin || completion.pathname === url.pathname)) {
    throw new Error('Use a separate completion path on the same local worker origin.');
  }
  if (!isAccessToken(workerToken)) throw new Error('Configure a dedicated supplier worker token.');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
    throw new Error('Configure a supplier worker deadline from 1 to 30000 milliseconds.');
  }

  function call(target: URL, key: string, input: { body: string } | { digest: string }) {
    const posting = 'body' in input;
    return new Promise<{ status: number; key?: string; digest?: string }>((resolve, reject) => {
      const outgoing = request(target, {
        method: posting ? 'POST' : 'GET', agent: false,
        signal: AbortSignal.timeout(posting ? timeoutMs : Math.min(timeoutMs, 1000)),
        headers: {
          authorization: `Bearer ${workerToken}`, [idempotencyHeader]: key,
          ...(posting ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(input.body) }
            : { [digestHeader]: input.digest }),
        },
      }, (response) => {
        const status = response.statusCode ?? 500;
        const confirmedKey = response.headers[idempotencyHeader.toLowerCase()];
        const confirmedDigest = response.headers[digestHeader.toLowerCase()];
        response.destroy();
        resolve({ status, key: typeof confirmedKey === 'string' ? confirmedKey : undefined,
          digest: typeof confirmedDigest === 'string' ? confirmedDigest : undefined });
      });
      outgoing.on('error', reject);
      outgoing.end(posting ? input.body : undefined);
    });
  }

  return async ({ tenantId, routeId, action, requestId }, job) => {
    try {
      const key = createHash('sha256').update(dispatchStorageKey(tenantId, { routeId, action, requestId })).digest('hex');
      const body = JSON.stringify({ tenantId, routeId, action, requestId, job });
      if (job === undefined || Buffer.byteLength(body) > MAX_JOB_BYTES + 8192) throw new Error();
      const sent = await call(url, key, { body }).catch(() => undefined);
      if (sent?.status === 204 && sent.key === key) return;
      if (completion && (sent === undefined || sent.status >= 500)) {
        const digest = createHash('sha256').update(body).digest('hex');
        const checked = await call(completion, key, { digest });
        if (checked.status === 204 && checked.key === key && checked.digest === digest) return;
      }
      throw new Error();
    } catch {
      throw new Error('The local supplier worker did not confirm completion.');
    }
  };
}
