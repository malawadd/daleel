import { verifySupplierReceipt } from './receipts.js';
import { dispatchStorageKey } from './store.js';
import type { SqliteGateStore } from './store.js';
import type { DispatchRequest, DispatchResult } from './types.js';

type Delivered = Extract<DispatchResult, { status: 'delivered' }>;

export class SupplierReceiptReconciliationError extends Error {
  constructor(readonly code: 'NO_RECORDED_SEND' | 'RECEIPT_UNVERIFIED' | 'RECEIPT_CONFLICT') {
    super(code);
    this.name = 'SupplierReceiptReconciliationError';
  }
}

export interface ReconcileSupplierReceiptOptions {
  store: SqliteGateStore;
  tenantId: string;
  request: DispatchRequest;
  signedReceipt: string;
}

/** Record positive evidence for an original send without reading the current chain or contacting a supplier. */
export async function reconcileSupplierReceipt({ store, tenantId, request, signedReceipt }: ReconcileSupplierReceiptOptions): Promise<Delivered> {
  const requestKey = dispatchStorageKey(tenantId, request);
  const attempt = store.getSendAttempt(requestKey);
  if (!attempt) throw new SupplierReceiptReconciliationError('NO_RECORDED_SEND');

  let receiptId: string;
  try {
    const verified = await verifySupplierReceipt(signedReceipt, attempt.challenge, attempt.envelopeSha256, attempt.keyHex);
    receiptId = verified.receiptId;
    if (!/^[a-zA-Z0-9._:-]{1,128}$/.test(receiptId)) throw new Error('Invalid receipt ID');
  } catch {
    throw new SupplierReceiptReconciliationError('RECEIPT_UNVERIFIED');
  }

  // A late reply or another local operator can complete the same attempt first.
  store.recordDelivery(requestKey, attempt.evidenceId, receiptId, signedReceipt);
  const result = store.getDelivery(requestKey);
  if (result?.status !== 'delivered' || result.evidenceId !== attempt.evidenceId || result.receiptId !== receiptId) {
    throw new SupplierReceiptReconciliationError('RECEIPT_CONFLICT');
  }
  return result;
}
