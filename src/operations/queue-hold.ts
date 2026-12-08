import { randomUUID } from 'node:crypto';
import type { DispatchResult } from '../types.js';
import type { OpsReview } from './types.js';

export type QueueHoldResult = Extract<DispatchResult, { reason: string }> & { status: 'held' };

export interface QueueHoldGuard {
  version: number;
  paused: boolean;
  review: string | null;
  observationFailure: string | null;
}

export function queueHoldReason(paused: boolean, review: OpsReview | undefined, observationFailure: string | undefined): string | undefined {
  if (paused) return 'LOCAL_RELEASE_PAUSED';
  if (review?.status === 'held') return review.reason ?? 'REAUTHORIZATION_REQUIRED';
  return observationFailure || undefined;
}

export function queueHoldResult(guard: QueueHoldGuard): QueueHoldResult | undefined {
  const review = guard.review === null ? undefined : JSON.parse(guard.review) as OpsReview;
  const reason = queueHoldReason(guard.paused, review, guard.observationFailure ?? undefined);
  if (!reason) return;
  const history = reason === 'CHAIN_HISTORY_CATCHING_UP' ? review?.history : undefined;
  return {
    status: 'held', reason, evidenceId: randomUUID(), checkpoint: history?.checkpoint ?? review?.checkpoint,
    ...(history && { historyTarget: history.target }),
  };
}

export function sameQueueHoldGuard(left: QueueHoldGuard, right: QueueHoldGuard): boolean {
  return left.version === right.version && left.paused === right.paused && left.review === right.review &&
    left.observationFailure === right.observationFailure;
}
