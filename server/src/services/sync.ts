import { randomBytes } from 'crypto';
import axios from 'axios';
import { v4 as uuidv4 } from 'uuid';
import { AppError, ValidationError } from '../middleware/error-handler.js';
import { withKeyLock } from '../lib/key-lock.js';
import { IONOS_RIGHTS, toGroupRights, type RightName } from '../lib/rights.js';
import * as ionosAuth from './ionos-auth.js';
import * as ionosCloud from './ionos-cloud.js';
import { decryptWith } from './crypto.js';
import { userLockKey } from './user-lock.js';
import { MANAGED_GROUP_PREFIXES } from './adopt.js';
import {
  adminTokenFor, assertSoleMember, errMsg, giveOwnGroup, groupNameFor, isNotFound, mustGetActiveUser, parseJson,
  updateUserAccessLocked,
} from './users.js';
import * as q from '../workspace/queries.js';
import * as uq from '../workspace/users-queries.js';
import type { Workspace } from '../workspace/registry.js';
import type { CredentialRow, UserRow } from '../workspace/types.js';
import type { DriftItem, SharedResource } from '../types/app.js';

/**
 * Sync check (spec section 11): compare one user's DB row with IONOS. The check itself never changes IONOS;
 * only resolveDrift does, and only on an explicit "re-apply". Nothing is ever deleted in IONOS here.
 */

type Kind = DriftItem['kind'];
type Action = 'accept' | 'reapply';

const FOUND_LABEL = 'found in IONOS';

/** Where an accepted non-tm group name is kept, so the same name is not flagged again. */
const acceptedNameKey = (userId: string) => `sync.accepted-group-name:${userId}`;

function item(id: string, kind: Kind, message: string, canAccept: boolean, canReapply: boolean): DriftItem {
  return { id, kind, message, canAccept, canReapply };
}

function storedRights(user: UserRow): Record<RightName, boolean> {
  return toGroupRights(parseJson<Partial<Record<RightName, boolean>>>(user.permissions, {}));
}

function storedShares(user: UserRow): SharedResource[] {
  return parseJson<SharedResource[]>(user.shared_resources, []);
}

/** Credentials the tool still counts as live in IONOS. */
function liveCredentials(ws: Workspace, user: UserRow, kind: CredentialRow['kind']): CredentialRow[] {
  return uq.listCredentials(ws.db, user.id).filter((c) => c.kind === kind && c.status !== 'revoked');
}

function getAcceptedName(ws: Workspace, userId: string): string | undefined {
  const row = ws.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(acceptedNameKey(userId)) as { value: string } | undefined;
  return row?.value;
}

function setAcceptedName(ws: Workspace, userId: string, name: string | null): void {
  if (name === null) {
    ws.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(acceptedNameKey(userId));
  } else {
    ws.db.prepare('INSERT OR REPLACE INTO workspace_meta (key, value) VALUES (?, ?)').run(acceptedNameKey(userId), name);
  }
}

const onOff = (b: boolean) => (b ? 'on' : 'off');
const flags = (s: { editPrivilege: boolean; sharePrivilege: boolean }) => `edit ${onOff(s.editPrivilege)}, share ${onOff(s.sharePrivilege)}`;

// ── Check ──

const PASSWORD_FAILED = 'The stored password no longer works in IONOS, so token checks were skipped.';

/** The user's tokens, or null when IONOS refuses the stored password (401/403). Other errors are thrown. */
async function listTokensOrNull(user: UserRow, password: string) {
  try {
    return await ionosAuth.listTokensAsUser(user.email, password);
  } catch (err) {
    if (axios.isAxiosError(err) && (err.response?.status === 401 || err.response?.status === 403)) return null;
    throw err;
  }
}

async function findDrift(ws: Workspace, user: UserRow, adminToken: string): Promise<DriftItem[]> {
  try {
    await ionosCloud.getUser(adminToken, user.ionos_user_id);
  } catch (err) {
    if (!isNotFound(err)) throw err;
    return [item('user-missing', 'user-missing',
      'This user no longer exists in IONOS. Accept to mark it deleted in the tool.', true, false)];
  }

  const items: DriftItem[] = [];
  const gid = user.ionos_group_id;
  let group: Awaited<ReturnType<typeof ionosCloud.getGroup>> | null = null;
  try {
    group = await ionosCloud.getGroup(adminToken, gid);
  } catch (err) {
    if (!isNotFound(err)) throw err;
    items.push(item('group-missing', 'group-missing',
      "This user's group no longer exists in IONOS. Re-apply creates a new group with the stored rights and shares.", false, true));
  }

  if (group) {
    const members = await ionosCloud.listGroupUsers(adminToken, gid);
    if (!members.includes(user.ionos_user_id)) {
      items.push(item('membership', 'not-in-group',
        `This user is not in its group "${group.properties.name}" in IONOS. Re-apply adds it back.`, false, true));
    }

    const name = group.properties.name ?? '';
    if (!MANAGED_GROUP_PREFIXES.some((p) => name.startsWith(p)) && getAcceptedName(ws, user.id) !== name) {
      items.push(item('group-name', 'group-name',
        `The group is named "${name}", without the "tm-" prefix. Re-apply renames it to "tm-…": this marks the user as ` +
        'managed by Token Manager, so other workspaces will not adopt or delete it. Accept keeps the name.', true, true));
    }

    const want = storedRights(user);
    const live = toGroupRights(group.properties as Partial<Record<RightName, boolean>>);
    const diff = IONOS_RIGHTS.filter((r) => want[r] !== live[r]);
    if (diff.length > 0) {
      const list = diff.map((r) => `${r} (IONOS ${onOff(live[r])}, tool ${onOff(want[r])})`).join(', ');
      items.push(item('rights', 'rights', `Group rights differ from the stored rights: ${list}.`, true, true));
    }

    const stored = storedShares(user);
    const liveShares = new Map((await ionosCloud.listGroupShares(adminToken, gid)).map((s) => [s.resourceId, s]));
    for (const s of stored) {
      const cur = liveShares.get(s.resourceId);
      if (!cur) {
        items.push(item(`share:${s.resourceId}`, 'share-missing', `"${s.name}" is no longer shared with the group in IONOS.`, true, true));
      } else if (cur.editPrivilege !== s.editPrivilege || cur.sharePrivilege !== s.sharePrivilege) {
        items.push(item(`share:${s.resourceId}`, 'share-flags',
          `"${s.name}" is shared with other privileges in IONOS (${flags(cur)}; tool: ${flags(s)}).`, true, true));
      }
    }
    const known = new Set(stored.map((s) => s.resourceId));
    for (const id of liveShares.keys()) {
      if (!known.has(id)) {
        items.push(item(`share:${id}`, 'share-extra', `Resource ${id} is shared with the group in IONOS but not in the tool.`, true, true));
      }
    }
  }

  const keys = await ionosCloud.listS3Keys(adminToken, user.ionos_user_id);
  const liveKeys = new Map(keys.map((k) => [k.id, k]));
  const storedKeys = liveCredentials(ws, user, 's3_key');
  for (const c of storedKeys) {
    const k = liveKeys.get(c.ionos_ref);
    if (!k) {
      items.push(item(`key:${c.ionos_ref}`, 'key-missing', `S3 key "${c.label}" no longer exists in IONOS. Accept marks it removed.`, true, false));
    } else if (k.active !== (c.status === 'active')) {
      items.push(item(`key:${c.ionos_ref}`, 'key-active',
        `S3 key "${c.label}" is ${k.active ? 'active' : 'paused'} in IONOS but ${c.status} in the tool.`, true, false));
    }
  }
  const knownKeys = new Set(storedKeys.map((c) => c.ionos_ref));
  for (const k of keys) {
    if (!knownKeys.has(k.id)) {
      items.push(item(`key:${k.id}`, 'key-unknown', `Unknown S3 key ${k.id} found in IONOS. Accept adds it to the tool.`, true, false));
    }
  }

  // Tokens can only be listed with the user's own password.
  if (user.password_enc) {
    const tokens = await listTokensOrNull(user, decryptWith(ws.key, user.password_enc));
    if (!tokens) {
      items.push(item('password', 'password', PASSWORD_FAILED, false, false));
      return items;
    }
    const liveIds = new Set(tokens.map((t) => t.id));
    const storedTokens = liveCredentials(ws, user, 'dcd_token');
    const now = Date.now();
    for (const c of storedTokens) {
      // An expired token may already be gone from IONOS; that is not drift.
      const expired = c.status === 'expired' || (c.expires_at !== null && Date.parse(c.expires_at) <= now);
      if (!expired && !liveIds.has(c.ionos_ref)) {
        items.push(item(`token:${c.ionos_ref}`, 'token-missing',
          `DCD token "${c.label}" is no longer listed in IONOS. Accept marks it removed.`, true, false));
      }
    }
    const knownTokens = new Set(storedTokens.map((c) => c.ionos_ref));
    for (const t of tokens) {
      if (!knownTokens.has(t.id)) {
        items.push(item(`token:${t.id}`, 'token-unknown', `Unknown DCD token ${t.id} found in IONOS. Accept adds it to the tool.`, true, false));
      }
    }
  }

  return items;
}

async function syncLocked(ws: Workspace, userId: string): Promise<DriftItem[]> {
  const user = mustGetActiveUser(ws, userId);
  const items = await findDrift(ws, user, adminTokenFor(ws, user));
  uq.updateUser(ws.db, user.id, { sync_state: JSON.stringify(items), last_sync_at: new Date().toISOString() });
  return items;
}

/** Check one user against IONOS; store and return the drift items. Never changes IONOS. */
export function syncUser(ws: Workspace, userId: string): Promise<DriftItem[]> {
  return withKeyLock(userLockKey(ws, userId), () => syncLocked(ws, userId));
}

/** Check every active user of the account, one after another. A user whose check fails is logged and skipped. */
export async function syncAll(ws: Workspace, accountId: string): Promise<{ checked: number; withDrift: number }> {
  let checked = 0;
  let withDrift = 0;
  for (const u of uq.listUsers(ws.db, { accountId, status: 'active' })) {
    try {
      const items = await syncUser(ws, u.id);
      checked++;
      if (items.length > 0) withDrift++;
    } catch (err) {
      console.warn(`[Sync] Check of user ${u.id} failed: ${errMsg(err)}`);
    }
  }
  return { checked, withDrift };
}

// ── Resolve ──

/** What to run after the locked part: giveOwnGroup takes the user lock itself (and reads the row fresh under it). */
type FollowUp = (() => Promise<unknown>) | null;

async function acceptLocked(ws: Workspace, user: UserRow, it: DriftItem, adminToken: string): Promise<void> {
  const ref = it.id.slice(it.id.indexOf(':') + 1);
  switch (it.kind) {
    case 'user-missing':
      ws.db.transaction(() => {
        uq.updateUser(ws.db, user.id, { status: 'deleted', deleted_at: new Date().toISOString(), sync_state: '[]' });
        for (const c of uq.listCredentials(ws.db, user.id)) {
          if (c.status !== 'revoked') uq.setCredentialStatus(ws.db, c.id, 'revoked');
        }
      })();
      return;
    case 'group-name': {
      const group = await ionosCloud.getGroup(adminToken, user.ionos_group_id);
      setAcceptedName(ws, user.id, group.properties.name);
      return;
    }
    case 'rights': {
      const group = await ionosCloud.getGroup(adminToken, user.ionos_group_id);
      const rights = toGroupRights(group.properties as Partial<Record<RightName, boolean>>);
      uq.updateUser(ws.db, user.id, { permissions: JSON.stringify(rights) });
      return;
    }
    case 'share-missing':
    case 'share-flags':
    case 'share-extra': {
      const live = (await ionosCloud.listGroupShares(adminToken, user.ionos_group_id)).find((s) => s.resourceId === ref);
      let shares = storedShares(user).filter((s) => s.resourceId !== ref || live);
      if (live) {
        const cur = shares.find((s) => s.resourceId === ref);
        if (cur) {
          shares = shares.map((s) => (s.resourceId === ref ? { ...s, editPrivilege: live.editPrivilege, sharePrivilege: live.sharePrivilege } : s));
        } else {
          const { items } = await ionosCloud.listShareable(adminToken);
          const res = items.find((r) => r.id === ref);
          if (!res) throw new AppError('Could not find this resource in IONOS to add it. Try the sync check again.', 'RESOURCE_UNKNOWN', 409);
          shares.push({ resourceId: ref, type: res.type, name: res.name, editPrivilege: live.editPrivilege, sharePrivilege: live.sharePrivilege });
        }
      }
      uq.updateUser(ws.db, user.id, { shared_resources: JSON.stringify(shares) });
      return;
    }
    case 'key-missing':
    case 'token-missing': {
      const credKind = it.kind === 'key-missing' ? 's3_key' : 'dcd_token';
      for (const c of uq.listCredentials(ws.db, user.id)) {
        if (c.ionos_ref === ref && c.kind === credKind && c.status !== 'revoked') uq.setCredentialStatus(ws.db, c.id, 'revoked');
      }
      return;
    }
    case 'key-active': {
      const key = (await ionosCloud.listS3Keys(adminToken, user.ionos_user_id)).find((k) => k.id === ref);
      if (!key) throw new AppError('This S3 key is gone from IONOS now. Run the sync check again.', 'DRIFT_CHANGED', 409);
      for (const c of uq.listCredentials(ws.db, user.id)) {
        if (c.ionos_ref === ref && c.kind === 's3_key' && c.status !== 'revoked') uq.setCredentialStatus(ws.db, c.id, key.active ? 'active' : 'paused');
      }
      return;
    }
    case 'key-unknown': {
      const key = (await ionosCloud.listS3Keys(adminToken, user.ionos_user_id)).find((k) => k.id === ref);
      if (!key) throw new AppError('This S3 key is gone from IONOS now. Run the sync check again.', 'DRIFT_CHANGED', 409);
      uq.insertCredential(ws.db, {
        id: uuidv4(), user_id: user.id, kind: 's3_key', label: FOUND_LABEL, ionos_ref: key.id,
        ttl_seconds: null, expires_at: null, status: key.active ? 'active' : 'paused',
      });
      return;
    }
    case 'token-unknown': {
      if (!user.password_enc) throw new AppError("This user's password is not known to the tool.", 'NO_PASSWORD', 400);
      const tokens = await ionosAuth.listTokensAsUser(user.email, decryptWith(ws.key, user.password_enc));
      const token = tokens.find((t) => t.id === ref);
      if (!token) throw new AppError('This token is gone from IONOS now. Run the sync check again.', 'DRIFT_CHANGED', 409);
      const exp = Date.parse(token.expirationDate);
      uq.insertCredential(ws.db, {
        id: uuidv4(), user_id: user.id, kind: 'dcd_token', label: FOUND_LABEL, ionos_ref: token.id,
        ttl_seconds: null, expires_at: Number.isNaN(exp) ? null : new Date(exp).toISOString(), status: 'active',
      });
      return;
    }
    default:
      throw new ValidationError('This item cannot be accepted.');
  }
}

/** Push the tool's setting for the one resource named by a share item; no other share is touched. */
async function reapplyShare(user: UserRow, it: DriftItem, adminToken: string): Promise<void> {
  await assertSoleMember(adminToken, user);
  const ref = it.id.slice(it.id.indexOf(':') + 1);
  const gid = user.ionos_group_id;
  const want = storedShares(user).find((s) => s.resourceId === ref);
  if (!want) { // share-extra: the tool does not share it
    try {
      await ionosCloud.unshareResource(adminToken, gid, ref);
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  } else if (it.kind === 'share-missing') {
    await ionosCloud.shareResourceWithGroup(adminToken, gid, ref, want.editPrivilege, want.sharePrivilege);
  } else {
    await ionosCloud.updateShare(adminToken, gid, ref, want.editPrivilege, want.sharePrivilege);
  }
}

async function reapplyLocked(ws: Workspace, user: UserRow, it: DriftItem, adminToken: string): Promise<FollowUp> {
  switch (it.kind) {
    // `user` was read under the lock we hold, so a queued edit cannot be overwritten with older values.
    case 'rights':
      // Re-apply means "push the tool's rights", so the edit path's drift guard is skipped on purpose.
      await updateUserAccessLocked(ws, user, { permissions: storedRights(user) }, { overwriteRightsDrift: true });
      return null;
    case 'share-missing':
    case 'share-flags':
    case 'share-extra':
      await reapplyShare(user, it, adminToken);
      return null;
    case 'group-missing':
      return () => giveOwnGroup(ws, user.id);
    case 'not-in-group':
      await ionosCloud.addUserToGroup(adminToken, user.ionos_group_id, user.ionos_user_id);
      return null;
    case 'group-name': {
      // Rename only; the 29 rights stay as they are in IONOS. Same single-member rule as editing.
      await assertSoleMember(adminToken, user);
      const group = await ionosCloud.getGroup(adminToken, user.ionos_group_id);
      const rights = toGroupRights(group.properties as Partial<Record<RightName, boolean>>);
      await ionosCloud.updateGroup(adminToken, user.ionos_group_id, groupNameFor(user.name, randomBytes(4).toString('hex')), rights);
      setAcceptedName(ws, user.id, null);
      return null;
    }
    default:
      throw new ValidationError('This item cannot be re-applied.');
  }
}

/**
 * Accept IONOS (update the DB) or re-apply the tool's settings (push the DB to IONOS) for one drift item
 * from the last check, then check again and return the fresh items.
 */
export async function resolveDrift(ws: Workspace, userId: string, driftId: string, action: Action): Promise<DriftItem[]> {
  if (action !== 'accept' && action !== 'reapply') throw new ValidationError('Unknown action');

  let accountId: string | null = null;
  let kind: Kind | undefined;
  const audit = (err?: unknown) => q.insertAuditLog(ws.db, {
    action: 'user.sync_resolve', accountId, entityType: 'user', entityId: userId, details: { driftId, kind, action },
    ...(err === undefined ? {} : { success: false, errorMessage: errMsg(err) }),
  });

  try {
    const followUp = await withKeyLock(userLockKey(ws, userId), async (): Promise<FollowUp> => {
      const user = mustGetActiveUser(ws, userId);
      const it = parseJson<DriftItem[]>(user.sync_state, []).find((i) => i.id === driftId);
      if (!it) throw new AppError('This item is no longer listed. Run the sync check again.', 'DRIFT_CHANGED', 409);
      if (action === 'accept' && !it.canAccept) throw new ValidationError('This item cannot be accepted.');
      if (action === 'reapply' && !it.canReapply) throw new ValidationError('This item cannot be re-applied.');
      accountId = user.account_id;
      kind = it.kind;
      const adminToken = adminTokenFor(ws, user);
      if (action === 'reapply') return reapplyLocked(ws, user, it, adminToken);
      await acceptLocked(ws, user, it, adminToken);
      return null;
    });
    if (followUp) await followUp();
  } catch (err) {
    if (kind) audit(err); // refusals before an item was found are not audited
    throw err;
  }
  audit();

  if (uq.getUser(ws.db, userId)?.status === 'deleted') return [];
  return syncUser(ws, userId);
}
