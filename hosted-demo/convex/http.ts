import { httpRouter } from 'convex/server';
import { internal } from './_generated/api';
import { httpAction } from './_generated/server';
import { SUPPLIER_RECEIPT_HEADER, SUPPLIER_RECEIPT_VERSION } from '../convex-core/types';

const PROOF_PATH = '/daleel/v1/proof';
const JOB_PATH = '/daleel/v1/jobs';
const MAX_WIRE_BYTES = 112 * 1024;

function json(status: number, value: Record<string, string>): Response {
  return new Response(JSON.stringify(value), {
    status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

function authorized(request: Request): boolean {
  const token = process.env.DALEEL_STAGING_SUPPLIER_BEARER;
  if (!token || !/^[A-Za-z0-9._~-]{16,256}$/.test(token)) return false;
  const expected = `Bearer ${token}`;
  const provided = request.headers.get('authorization');
  if (!provided || expected.length !== provided.length) return false;
  let difference = 0;
  for (let i = 0; i < expected.length; i++) difference |= expected.charCodeAt(i) ^ provided.charCodeAt(i);
  return difference === 0;
}

async function readJsonText(request: Request, maxBytes: number): Promise<string> {
  const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  if (mediaType !== 'application/json' || !request.body) throw new Error('Expected a JSON body');
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const chunks: string[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        throw new Error('Supplier request too large');
      }
      chunks.push(decoder.decode(part.value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join('');
  } finally {
    reader.releaseLock();
  }
}

const supplierProof = httpAction(async (ctx, request) => {
  if (!authorized(request)) return json(401, { error: 'UNAUTHORIZED' });
  let body: string;
  try {
    body = await readJsonText(request, 8192);
  } catch {
    return json(400, { error: 'INVALID_BODY' });
  }
  const result = await ctx.runAction(internal.supplierNode.proof, { body });
  return json(result.status, result.body);
});

const supplierJob = httpAction(async (ctx, request) => {
  if (!authorized(request)) return json(401, { error: 'UNAUTHORIZED' });
  let body: string;
  try {
    body = await readJsonText(request, MAX_WIRE_BYTES);
  } catch {
    return json(400, { error: 'INVALID_BODY' });
  }
  const result = await ctx.runAction(internal.supplierNode.jobs, {
    body, includeReceipt: request.headers.get(SUPPLIER_RECEIPT_HEADER) === SUPPLIER_RECEIPT_VERSION,
  });
  return json(result.status, result.body);
});

const http = httpRouter();
http.route({ path: PROOF_PATH, method: 'POST', handler: supplierProof });
http.route({ path: JOB_PATH, method: 'POST', handler: supplierJob });

export default http;
