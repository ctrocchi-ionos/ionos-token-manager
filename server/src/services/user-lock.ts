import type { Workspace } from '../workspace/registry.js';

/**
 * Every operation that changes one managed user (create, credentials, rights/shares, own group, meta,
 * sync, expiry sweep, delete) runs inside withKeyLock(userLockKey(...)), so they never interleave.
 */
export function userLockKey(ws: Workspace, userId: string): string {
  return `user:${ws.id}:${userId}`;
}
