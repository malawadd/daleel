import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { isAccessToken, MAX_JOB_BYTES } from './protocol.js';
import { dispatchStorageKey } from './store.js';
import type { SupplierHandlerOptions } from './supplier.js';

const loopbackUrl = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):[0-9]{1,5}\/[a-zA-Z0-9/_-]+$/;
const idempotencyHeader = 'Idempotency-Key';

export interface LoopbackSupplierWorkerOptions {
  endpoint: string;
  workerToken: string;
  timeoutMs?: number;
}

/** Connect a supplier handler to a trusted local service that confirms durable completion. */
export function createLoopbackSupplierWorker({
  endpoint, workerToken, timeoutMs = 2000,
}: LoopbackSupplierWorkerOptions): SupplierHandlerOptions['executeJob'] {
  let url: URL;
  try {
    if (typeof endpoint !== 'string' || !loopbackUrl.test(endpoint)) throw new Error();
    url = new URL(endpoint);
    if (url.port === '0') throw new Error();
  } catch {
    throw new Error('Configure a literal loopback HTTP worker URL with a port and a fixed path.');
  }
  if (!isAccessToken(workerToken)) throw new Error('Configure a dedicated supplier worker token.');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
    throw new Error('Configure a supplier worker deadline from 1 to 30000 milliseconds.');
  }

  return async ({ tenantId, routeId, action, requestId }, job) => {
    try {
      const key = createHash('sha256').update(dispatchStorageKey(tenantId, { routeId, action, requestId })).digest('hex');
      const body = JSON.stringify({ tenantId, routeId, action, requestId, job });
      const size = Buffer.byteLength(body);
      if (job === undefined || size > MAX_JOB_BYTES + 8192) throw new Error();
      await new Promise<void>((resolve, reject) => {
        const outgoing = request(url, {
          method: 'POST', agent: false, signal: AbortSignal.timeout(timeoutMs),
          headers: {
            authorization: `Bearer ${workerToken}`,
            'content-type': 'application/json',
            'content-length': size,
            [idempotencyHeader]: key,
          },
        }, (response) => {
          const confirmed = response.statusCode === 204 && response.headers[idempotencyHeader.toLowerCase()] === key;
          response.destroy();
          if (confirmed) resolve();
          else reject(new Error());
        });
        outgoing.on('error', reject);
        outgoing.end(body);
      });
    } catch {
      throw new Error('The local supplier worker did not confirm completion.');
    }
  };
}
