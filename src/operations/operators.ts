import { hasExactKeys, isAccessToken, isRecord } from '../protocol.js';
import type { OpsAction } from './types.js';

export type OperationsOperatorRole = 'admin' | 'reviewer' | 'dispatcher' | 'observer';
export type OperationsPermission = OpsAction['type'] | 'resume';

export interface OperationsOperatorCredential {
  id: string;
  token: string;
  role: OperationsOperatorRole;
}

export interface OperationsOperatorIdentity {
  id: string;
  role: OperationsOperatorRole;
  allowedActions: readonly OperationsPermission[];
}

const roles = ['admin', 'reviewer', 'dispatcher', 'observer'] as const;
const operatorId = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const administrative = ['admin'] as const;
const review = ['admin', 'reviewer'] as const;
const dispatch = ['admin', 'dispatcher'] as const;

const permissions: Record<OperationsPermission, readonly OperationsOperatorRole[]> = {
  connect: administrative,
  observe: review,
  'stage-successor-endpoint': administrative,
  'cancel-successor-endpoint': administrative,
  approve: review,
  enqueue: dispatch,
  release: dispatch,
  reconcile: dispatch,
  resolve: dispatch,
  pause: dispatch,
  resume: administrative,
  'drain-route': administrative,
  'retire-route': administrative,
  'fixture-advance': administrative,
};

function isRole(value: unknown): value is OperationsOperatorRole {
  return roles.some((role) => value === role);
}

export function parseOperationsOperators(value: unknown): OperationsOperatorCredential[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 100) {
    throw new Error('Configure between 1 and 100 named Operations operators.');
  }
  const ids = new Set<string>();
  const tokens = new Set<string>();
  return Array.from(value, (entry: unknown) => {
    if (!isRecord(entry) || !hasExactKeys(entry, ['id', 'token', 'role']) ||
      typeof entry.id !== 'string' || !operatorId.test(entry.id) ||
      !isAccessToken(entry.token) || entry.token.length < 32 || !isRole(entry.role)) {
      throw new Error('Each named Operations operator requires a lowercase ID, a URL-safe secret of at least 32 characters, and a supported role.');
    }
    const { id, token, role } = entry;
    if (ids.has(id) || tokens.has(token)) throw new Error('Operations operator IDs and tokens must be unique.');
    ids.add(id);
    tokens.add(token);
    return { id, token, role };
  });
}

export function operationsOperatorIdentity({ id, role }: Pick<OperationsOperatorCredential, 'id' | 'role'>): OperationsOperatorIdentity {
  const allowedActions = (Object.keys(permissions) as OperationsPermission[]).filter((permission) => permissions[permission].includes(role));
  return { id, role, allowedActions };
}

export function mayPerformOperationsAction(role: OperationsOperatorRole, action: OpsAction): boolean {
  const permission = action.type === 'pause' && !action.paused ? 'resume' : action.type;
  return permissions[permission].includes(role);
}

export function requireDistinctSuccessorOperators(operators?: readonly OperationsOperatorCredential[]): void {
  const approvers = operators?.filter(({ role }) => permissions.approve.includes(role));
  const releasers = operators?.filter(({ role }) => permissions.release.includes(role));
  if (!approvers?.some(({ id }) => releasers?.some((releaser) => releaser.id !== id))) {
    throw new Error('Two-person handover requires named Operations operators with different IDs authorized for approval and release.');
  }
}
