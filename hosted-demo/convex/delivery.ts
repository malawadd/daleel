"use node";

import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import {
  createSupplierTransport,
  isAccessToken,
  isRecord,
  normalizeSupplierOrigin,
  parseChallenge,
  sealJob,
  verifySupplierProof,
} from '../convex-core/protocol';
import { deliveryEnvelopeSha256, verifySupplierReceipt } from '../convex-core/receipts';
import type { Checkpoint, DispatchContext, SupplierSendAttempt } from '../convex-core/types';

export type DeliveryRoute = Pick<DispatchContext, 'tenantId' | 'routeId' | 'action' | 'origin' | 'chainId' | 'tokenId'>;

export interface DeliveryAuthority {
  checkpoint: Checkpoint;
  owner: string;
  keyHex: string;
  custodyEpoch: string;
  bindingRevision: string;
}

type DeliveryResult =
  | { status: 'delivered'; checkpoint: Checkpoint; receiptId: string; signedReceipt: string }
  | { status: 'held'; reason: string; checkpoint?: Checkpoint }
  | { status: 'uncertain'; reason: 'DELIVERY_RECONCILIATION_REQUIRED'; checkpoint: Checkpoint };

function loopbackTestOrigin(origin: string): boolean {
  return process.env.DALEEL_ALLOW_LOOPBACK_TEST === '1' && origin === 'http://127.0.0.1:3211';
}

export function supplierAccessToken(origin: string): string {
  const url = new URL(origin);
  if (!loopbackTestOrigin(origin) && (normalizeSupplierOrigin(origin) !== origin || url.port || isIP(url.hostname) ||
      !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z](?:[a-z0-9-]*[a-z0-9])?$/.test(url.hostname) ||
      /\.(?:internal|local|localhost|test|invalid|example|onion)$/.test(url.hostname))) {
    throw new Error('Supplier origin is not a public HTTPS origin');
  }

  // Deployment operators provision trusted DNS origins and their adapter credentials together.
  const allowed: unknown = JSON.parse(process.env.DALEEL_SUPPLIER_ACCESS_TOKENS ?? '{}');
  const token = isRecord(allowed) && Object.hasOwn(allowed, origin) ? allowed[origin] : undefined;
  if (!isAccessToken(token)) throw new Error('Supplier origin is not configured');
  return token;
}

function transportFor(origin: string) {
  return createSupplierTransport({
    origin, accessToken: supplierAccessToken(origin), timeoutMs: 15_000, allowLoopbackHttp: loopbackTestOrigin(origin),
  });
}

function challengeFor(route: DeliveryRoute, requestId: string, { owner, custodyEpoch, bindingRevision }: DeliveryAuthority) {
  return parseChallenge({
    ...route, requestId, owner, custodyEpoch, bindingRevision,
    challengeId: randomUUID(), expiresAt: Date.now() + 55_000,
  });
}

export async function probeLiveSupplier(route: DeliveryRoute, authority: DeliveryAuthority): Promise<void> {
  const transport = transportFor(route.origin);
  const challenge = challengeFor(route, `probe:${randomUUID()}`, authority);
  await verifySupplierProof(await transport.requestProof(challenge), challenge, authority.keyHex);
}

export async function deliverLiveJob({ route, requestId, job, readAuthority, recordSendAttempt }: {
  route: DeliveryRoute;
  requestId: string;
  job: unknown;
  readAuthority: () => Promise<DeliveryAuthority>;
  recordSendAttempt: (checkpoint: Checkpoint, attempt: SupplierSendAttempt) => Promise<boolean>;
}): Promise<DeliveryResult> {
  let checkpoint: Checkpoint | undefined;
  let reason = 'SUPPLIER_ORIGIN_NOT_CONFIGURED';

  try {
    const transport = transportFor(route.origin);

    reason = 'FINALIZED_AUTHORITY_UNAVAILABLE';
    const initial = await readAuthority();
    checkpoint = initial.checkpoint;
    const { keyHex, owner, custodyEpoch, bindingRevision } = initial;

    reason = 'SUPPLIER_PROOF_UNVERIFIED';
    const challenge = challengeFor(route, requestId, initial);
    const proof = await verifySupplierProof(await transport.requestProof(challenge), challenge, keyHex);

    reason = 'JOB_PREPARATION_FAILED';
    const envelope = await sealJob(proof, job);
    const envelopeSha256 = deliveryEnvelopeSha256(envelope);

    reason = 'FINALIZED_AUTHORITY_UNAVAILABLE';
    const current = await readAuthority();
    checkpoint = current.checkpoint;
    if (current.owner !== owner || current.keyHex !== keyHex || current.custodyEpoch !== custodyEpoch ||
        current.bindingRevision !== bindingRevision || Date.now() >= challenge.expiresAt) {
      return { status: 'held', reason: 'AUTHORITY_OR_PROOF_CHANGED', checkpoint };
    }

    reason = 'LOCAL_RELEASE_UNAVAILABLE';
    if (!await recordSendAttempt(checkpoint, { challenge, keyHex, envelopeSha256 })) {
      return { status: 'held', reason: 'LOCAL_RELEASE_UNAVAILABLE', checkpoint };
    }
    if (Date.now() >= challenge.expiresAt) {
      return { status: 'held', reason: 'AUTHORITY_OR_PROOF_CHANGED', checkpoint };
    }

    try {
      const { receiptId, signedReceipt } = await transport.deliver(challenge, envelope, { signedReceipt: true });
      if (signedReceipt === undefined) throw new Error('Supplier receipt signature is required');
      const receipt = await verifySupplierReceipt(signedReceipt, challenge, envelopeSha256, keyHex);
      if (receipt.receiptId !== receiptId) throw new Error('Supplier receipt ID does not match');
      return { status: 'delivered', checkpoint, receiptId, signedReceipt };
    } catch {
      return { status: 'uncertain', reason: 'DELIVERY_RECONCILIATION_REQUIRED', checkpoint };
    }
  } catch {
    return { status: 'held', reason, ...(checkpoint && { checkpoint }) };
  }
}
