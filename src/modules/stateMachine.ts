import { Role } from '../lib/auth';

export const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type Status = (typeof STATUSES)[number];

// from -> to -> who may do it (admin may do any legal move)
const rules: Record<Status, Partial<Record<Status, Role[]>>> = {
  PLACED: { ACCEPTED: ['restaurant'], CANCELLED: ['customer', 'restaurant'] },
  ACCEPTED: { READY: ['restaurant'], CANCELLED: ['restaurant'] },
  READY: { PICKED_UP: ['rider'], CANCELLED: [] },
  PICKED_UP: { DELIVERED: ['rider'] },
  DELIVERED: {},
  CANCELLED: {},
};

export function canMove(from: Status, to: Status, role: Role): 'ok' | 'illegal' | 'forbidden' {
  const allowed = rules[from][to];
  if (!allowed) return 'illegal';
  return role === 'admin' || allowed.includes(role) ? 'ok' : 'forbidden';
}
