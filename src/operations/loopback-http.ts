import { request } from 'node:http';
import type { LookupFunction } from 'node:net';
import { Readable } from 'node:stream';

interface LoopbackRequest {
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
}

const lookupLocalhost: LookupFunction = (_hostname, { all, family }, callback) => {
  if (all) {
    callback(null, [{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }]);
    return;
  }
  const ipv6 = family === 6 || family === 'IPv6';
  callback(null, ipv6 ? '::1' : '127.0.0.1', ipv6 ? 6 : 4);
};

/** Send trusted local Operations traffic over a direct socket, regardless of process proxy settings. */
export function requestOperationsLoopback(url: URL, { method, headers, body, signal }: LoopbackRequest): Promise<Response> {
  const localhost = url.hostname === 'localhost';
  if (url.protocol !== 'http:' || (!localhost && url.hostname !== '127.0.0.1' && url.hostname !== '[::1]')) {
    throw new Error('Operations HTTP requires a loopback address.');
  }
  return new Promise((resolve, reject) => {
    const outgoing = request(url, {
      method, agent: false, signal,
      // Let the socket choose a reachable family before sending any HTTP bytes.
      ...(localhost && { lookup: lookupLocalhost, autoSelectFamily: true }),
      headers: body === undefined ? headers : { ...headers, 'content-length': Buffer.byteLength(body) },
    }, (incoming) => {
      try {
        const status = incoming.statusCode ?? 500;
        const responseHeaders = new Headers();
        for (const [name, values] of Object.entries(incoming.headersDistinct)) {
          for (const value of values ?? []) responseHeaders.append(name, value);
        }
        const noBody = status === 204 || status === 205 || status === 304;
        if (noBody) incoming.resume();
        const stream = noBody ? null : Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
        resolve(new Response(stream, { status, headers: responseHeaders }));
      } catch (error) {
        incoming.destroy();
        reject(error);
      }
    });
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}
