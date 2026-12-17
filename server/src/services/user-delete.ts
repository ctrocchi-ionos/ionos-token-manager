import { AppError, ValidationError } from '../middleware/error-handler.js';
import { withKeyLock } from '../lib/key-lock.js';
import * as ionosCloud from './ionos-cloud.js';
import { checkUserBuckets, type BucketCheck } from './bucket-check.js';
import { adminTokenFor, errMsg, isNotFound, mustGetActiveUser } from './users.js';
import { userLockKey } from './user-lock.js';
import * as q from '../workspace/queries.js';
import * as uq from '../workspace/users-queries.js';
import type { Workspace } from '../workspace/registry.js';
import type { UserRow } from '../workspace/types.js';

/** Typed by the user when buckets were found or could not be verified. */
export const BUCKET_RISK_PHRASE = 'I ACCEPT THE RISK OF LOSING THE BUCKETS';

/** The wait after creating the temporary S3 key; tests replace it. */
export const timing = {
  sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
};

export type DeleteUserMode = 'stop_managing' | 'delete_in_ionos';
const MODES: DeleteUserMode[] = ['stop_managing', 'delete_in_ionos'];

export interface DeletePreview {
  bucketCheck: BucketCheck;
  groupWillBeDeleted: boolean;
  tokens: number;
  s3Keys: number;
  needsPhrase: boolean;
}

function needsPhrase(check: BucketCheck): boolean {
  return !check.verified || check.buckets.length > 0;
}

/** Live members of the user's group; null when the group is already gone. */
async function groupMembers(adminToken: string, user: UserRow): Promise<string[] | null> {
  try {
    return await ionosCloud.listGroupUsers(adminToken, user.ionos_group_id);
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

function isSoleMember(members: string[] | null, user: UserRow): boolean {
  return members !== null && members.length === 1 && members[0] === user.ionos_user_id;
}

/** Run an IONOS delete; 404 means it is already gone, which is what we want. */
async function gone(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
}

/** What "delete in IONOS" would remove, for the confirmation dialog. Runs the bucket check. */
export function previewDelete(ws: Workspace, userId: string): Promise<DeletePreview> {
  return withKeyLock(userLockKey(ws, userId), async () => {
    const user = mustGetActiveUser(ws, userId);
    const adminToken = adminTokenFor(ws, user);
    let members: string[] | null;
    try {
      members = await groupMembers(adminToken, user);
    } catch (err) {
      throw new AppError(`Could not read the user's group in IONOS: ${errMsg(err)}`, 'DELETE_PREVIEW_FAILED', 502);
    }
    const bucketCheck = await checkUserBuckets(adminToken, user.ionos_user_id, timing.sleep);
    const creds = uq.listCredentials(ws.db, user.id);
    return {
      bucketCheck,
      groupWillBeDeleted: isSoleMember(members, user),
      tokens: creds.filter((c) => c.kind === 'dcd_token' && c.status === 'active').length,
      s3Keys: creds.filter((c) => c.kind === 's3_key' && (c.status === 'active' || c.status === 'paused')).length,
      needsPhrase: needsPhrase(bucketCheck),
    };
  });
}

/**
 * Delete the user in IONOS, then mark it deleted here. The caller must hold the per-user lock.
 * Group step first: its own group is deleted (only when the live member list is exactly this user), otherwise
 * the user is only removed from it. Then the user (IONOS removes its tokens and S3 keys with it). 404 = already gone.
 * Any other IONOS error → 502 and the DB is left unchanged.
 */
export async function deleteInIonosLocked(
  ws: Workspace,
  user: UserRow,
  adminToken: string,
  audit: { action?: string; details?: Record<string, unknown> } = {},
): Promise<void> {
  const action = audit.action ?? 'user.delete';
  try {
    const members = await groupMembers(adminToken, user);
    if (isSoleMember(members, user)) {
      await gone(() => ionosCloud.deleteGroup(adminToken, user.ionos_group_id));
    } else if (members?.includes(user.ionos_user_id)) {
      await gone(() => ionosCloud.removeUserFromGroup(adminToken, user.ionos_group_id, user.ionos_user_id));
    }
    await gone(() => ionosCloud.deleteUser(adminToken, user.ionos_user_id));
  } catch (err) {
    const message = errMsg(err);
    q.insertAuditLog(ws.db, {
      action, accountId: user.account_id, entityType: 'user', entityId: user.id,
      details: audit.details, success: false, errorMessage: message,
    });
    throw new AppError(`Could not delete the user in IONOS: ${message}. Nothing was changed in the tool.`, 'DELETE_FAILED', 502);
  }

  ws.db.transaction(() => {
    uq.updateUser(ws.db, user.id, { status: 'deleted', deleted_at: new Date().toISOString() });
    for (const c of uq.listCredentials(ws.db, user.id)) {
      if (c.status !== 'revoked') uq.setCredentialStatus(ws.db, c.id, 'revoked');
    }
    q.insertAuditLog(ws.db, {
      action, accountId: user.account_id, entityType: 'user', entityId: user.id, details: audit.details,
    });
  })();
}

/**
 * `stop_managing`: remove from the tool only, nothing in IONOS changes.
 * `delete_in_ionos`: bucket check again here; if buckets were found or could not be verified, the exact phrase is required.
 */
export function deleteUser(
  ws: Workspace,
  userId: string,
  opts: { mode: DeleteUserMode; phrase?: string },
): Promise<void> {
  if (!MODES.includes(opts.mode)) return Promise.reject(new ValidationError('Unknown delete mode'));
  return withKeyLock(userLockKey(ws, userId), async () => {
    const user = mustGetActiveUser(ws, userId);

    if (opts.mode === 'stop_managing') {
      ws.db.transaction(() => {
        uq.updateUser(ws.db, user.id, { status: 'deleted', deleted_at: new Date().toISOString() });
        q.insertAuditLog(ws.db, {
          action: 'user.delete', accountId: user.account_id, entityType: 'user', entityId: user.id, details: { mode: opts.mode },
        });
      })();
      return;
    }

    const adminToken = adminTokenFor(ws, user);
    const check = await checkUserBuckets(adminToken, user.ionos_user_id, timing.sleep);
    if (needsPhrase(check) && opts.phrase !== BUCKET_RISK_PHRASE) {
      const why = check.verified ? `The user owns ${check.buckets.length} bucket(s).` : 'Buckets could not be verified.';
      throw new AppError(
        `${why} Buckets are NOT deleted with the user: they stay in IONOS without an owner, nobody can reach them with ` +
        "this user's keys, and they may still cost money. Empty or move them first, or type the phrase to confirm the delete.",
        'PHRASE_REQUIRED', 400, { bucketCheck: check },
      );
    }
    await deleteInIonosLocked(ws, user, adminToken, {
      details: { mode: opts.mode, buckets: check.buckets.map((b) => b.name) },
    });
  });
}
