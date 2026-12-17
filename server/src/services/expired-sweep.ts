import * as uq from '../workspace/users-queries.js';
import { acquireWorkspace, closeWorkspaceIfUnused, isWorkspaceOpen, listWorkspaceEmails, type Workspace } from '../workspace/registry.js';
import type { CredentialRow, UserRow } from '../workspace/types.js';
import { withKeyLock } from '../lib/key-lock.js';
import { listS3Keys } from './ionos-cloud.js';
import { checkUserBuckets } from './bucket-check.js';
import { deleteInIonosLocked, timing } from './user-delete.js';
import { adminTokenFor, errMsg } from './users.js';
import { userLockKey } from './user-lock.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Marks DCD tokens past their expiry as expired. Then deletes a user in IONOS only when every rule of the
 * expiry sweep holds (auto cleanup on, every token expired for longer than EXPIRED_CLEANUP_GRACE_DAYS (default 7),
 * no S3 key in the tool or live in IONOS, no buckets per a verified bucket check). Anything else: skip and log why.
 * In every workspace, with the admin token of the user's DCD account. Set the variable to -1 to turn this off.
 */
export async function runExpiredSweep(): Promise<{ cleaned: number; failed: number; skipped: number }> {
  const raw = process.env.EXPIRED_CLEANUP_GRACE_DAYS;
  const graceDays = raw === undefined || raw === '' ? 7 : Number(raw);
  const result = { cleaned: 0, failed: 0, skipped: 0 };
  if (!Number.isFinite(graceDays) || graceDays < 0) return result;

  for (const email of listWorkspaceEmails()) {
    const wasOpen = isWorkspaceOpen(email);
    let hold: ReturnType<typeof acquireWorkspace> | undefined;
    try {
      hold = acquireWorkspace(email);
      await sweepWorkspace(hold.ws, graceDays, result);
    } catch (err) {
      // One unreadable workspace must not stop the sweep for everyone else
      result.failed++;
      console.error(`[Sweep] A workspace could not be swept: ${err instanceof Error ? err.message : err}`);
    } finally {
      hold?.release();
      if (!wasOpen) closeWorkspaceIfUnused(email); // do not keep every user's file open after the sweep
    }
  }
  return result;
}

type SweepResult = { cleaned: number; failed: number; skipped: number };

async function sweepWorkspace(ws: Workspace, graceDays: number, result: SweepResult): Promise<void> {
  uq.markExpiredCredentials(ws.db); // for every user, also those the sweep never deletes
  for (const { id } of uq.listUsersDueForSweep(ws.db, graceDays)) {
    // Same lock as every other change to this user; the row is read again inside it
    await withKeyLock(userLockKey(ws, id), () => sweepUser(ws, id, graceDays, result));
  }
}

/** Why the user must be kept, from the tool's own data; null when the sweep may go on to check IONOS. */
function keepReason(user: UserRow | undefined, creds: CredentialRow[], graceDays: number): string | null {
  if (!user || user.status !== 'active') return 'not active';
  if (user.auto_cleanup !== 1 || user.delete_mode !== 'delete_in_ionos') return 'auto cleanup is off';
  const tokens = creds.filter((c) => c.kind === 'dcd_token');
  if (tokens.length === 0) return 'no DCD token';
  if (tokens.some((c) => c.status === 'revoked')) return 'a token was revoked by hand';
  const cutoff = Date.now() - graceDays * DAY_MS;
  if (!tokens.every((c) => c.status === 'expired' && c.expires_at !== null && Date.parse(c.expires_at) <= cutoff)) {
    return `not every token has been expired for more than ${graceDays} day(s)`;
  }
  if (creds.some((c) => c.kind === 's3_key' && c.status !== 'revoked')) return 'has an S3 key in the tool';
  return null;
}

async function sweepUser(ws: Workspace, id: string, graceDays: number, result: SweepResult): Promise<void> {
  const user = uq.getUser(ws.db, id);
  const skip = (why: string) => {
    result.skipped++;
    console.log(`[Sweep] Kept user ${user ? `"${user.name}" ` : ''}(${id}): ${why}`);
  };

  const reason = keepReason(user, uq.listCredentials(ws.db, id), graceDays);
  if (reason || !user) return skip(reason ?? 'not found');

  let adminToken: string;
  try {
    adminToken = adminTokenFor(ws, user);
  } catch {
    return skip('the DCD account has no usable admin token');
  }

  try {
    const keys = await listS3Keys(adminToken, user.ionos_user_id);
    if (keys.length > 0) return skip(`has ${keys.length} S3 key(s) in IONOS`);
  } catch (err) {
    return skip(`S3 keys could not be listed: ${errMsg(err)}`);
  }

  const check = await checkUserBuckets(adminToken, user.ionos_user_id, timing.sleep);
  if (!check.verified) return skip(`buckets could not be verified: ${check.reason ?? 'unknown'}`);
  if (check.buckets.length > 0) return skip(`owns ${check.buckets.length} bucket(s)`);

  try {
    await deleteInIonosLocked(ws, user, adminToken, { action: 'user.auto_cleanup', details: { reason: 'expired', graceDays } });
    result.cleaned++;
  } catch (err) {
    result.failed++; // deleteInIonosLocked wrote the failed audit entry
    console.error(`[Sweep] User ${id} could not be deleted: ${errMsg(err)}`);
  }
}

export function startExpiredSweep(): void {
  const run = () => runExpiredSweep()
    .then((r) => { if (r.cleaned || r.failed) console.log(`[Sweep] cleaned=${r.cleaned} failed=${r.failed} skipped=${r.skipped}`); })
    .catch((err) => console.error('[Sweep] failed:', err instanceof Error ? err.message : err));
  setTimeout(run, 30_000).unref();
  setInterval(run, HOUR_MS).unref();
}
