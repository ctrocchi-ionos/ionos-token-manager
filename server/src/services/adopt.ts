import { randomBytes } from 'crypto';
import axios from 'axios';
import { v4 as uuidv4 } from 'uuid';
import { decodeJwtPayload } from '../config.js';
import { AppError } from '../middleware/error-handler.js';
import { withKeyLock } from '../lib/key-lock.js';
import { Rollback } from '../lib/rollback.js';
import { IONOS_RIGHTS, toGroupRights, type RightName } from '../lib/rights.js';
import * as ionosAuth from './ionos-auth.js';
import * as ionosCloud from './ionos-cloud.js';
import { encryptWith } from './crypto.js';
import { cleanName, created, errMsg, gone, groupNameFor, userToResponse } from './users.js';
import * as q from '../workspace/queries.js';
import * as uq from '../workspace/users-queries.js';
import type { Workspace } from '../workspace/registry.js';
import type { SharedResource, UserResponse } from '../types/app.js';

/**
 * Adopt an existing IONOS user (spec section 11). Colleague protection: a user that a Token Manager
 * workspace manages (tkn- email or a tm-/tkn- group) can only be adopted or deleted by that workspace.
 */

export const MANAGED_GROUP_PREFIXES = ['tm-', 'tkn-'];
const TOOL_EMAIL = /^tkn-.*@c\d+\.tokenmanager\.internal$/;
const FOUND_LABEL = 'found in IONOS';

export const MANAGED_ELSEWHERE_MESSAGE =
  "This user is managed by a Token Manager workspace (possibly a colleague's). Only that workspace can adopt or delete it.";

/** True when a Token Manager workspace manages this IONOS user. The caller checks it is not this workspace. */
export function isManagedElsewhere(email: string, groupNames: string[]): boolean {
  return TOOL_EMAIL.test(email) || groupNames.some((n) => MANAGED_GROUP_PREFIXES.some((p) => n.startsWith(p)));
}

export interface AdoptRequest {
  ionosUserId: string;
  name: string;
  password?: string;
}

/** What the user effectively has in IONOS today, read before anything is changed. */
interface Found {
  email: string;
  /** Set when the user is the only member of its only group: that group is adopted. */
  adoptGroup: { id: string; name: string } | null;
  rights: Record<RightName, boolean>;
  /** Every live share (union over the groups, edit/share wins). */
  shares: Array<{ resourceId: string; editPrivilege: boolean; sharePrivilege: boolean }>;
  keys: Array<{ id: string; active: boolean }>;
  tokens: Array<{ id: string; expirationDate: string }>;
}

async function verifyPassword(email: string, password: string) {
  try {
    return await ionosAuth.listTokensAsUser(email, password);
  } catch (err) {
    if (axios.isAxiosError(err) && err.response?.status === 401) {
      throw new AppError('Password is not correct', 'WRONG_PASSWORD', 400);
    }
    throw err;
  }
}

/**
 * `formerHere`: this workspace once managed the user (a row with status deleted, e.g. after "stop managing").
 * Its tool markers then come from this workspace, so they do not block a re-adopt.
 */
async function readIonos(adminToken: string, ionosUserId: string, password: string | undefined, formerHere: boolean): Promise<Found> {
  const user = await ionosCloud.getUser(adminToken, ionosUserId);
  const email = user.properties.email;
  const groups = await ionosCloud.listUserGroups(adminToken, ionosUserId);
  if (!formerHere && isManagedElsewhere(email, groups.map((g) => g.name))) throw new AppError(MANAGED_ELSEWHERE_MESSAGE, 'MANAGED_ELSEWHERE', 403);

  const tokens = password ? await verifyPassword(email, password) : [];

  let adoptGroup: Found['adoptGroup'] = null;
  if (groups.length === 1) {
    const members = await ionosCloud.listGroupUsers(adminToken, groups[0].id);
    if (members.length === 1 && members[0] === ionosUserId) adoptGroup = groups[0];
  }

  const rights = toGroupRights({});
  const shares = new Map<string, Found['shares'][number]>();
  for (const g of groups) {
    const group = await ionosCloud.getGroup(adminToken, g.id);
    const live = toGroupRights(group.properties as Partial<Record<RightName, boolean>>);
    for (const r of IONOS_RIGHTS) rights[r] = rights[r] || live[r] === true;
    for (const s of await ionosCloud.listGroupShares(adminToken, g.id)) {
      const cur = shares.get(s.resourceId);
      shares.set(s.resourceId, {
        resourceId: s.resourceId,
        editPrivilege: (cur?.editPrivilege ?? false) || s.editPrivilege,
        sharePrivilege: (cur?.sharePrivilege ?? false) || s.sharePrivilege,
      });
    }
  }

  const keys = await ionosCloud.listS3Keys(adminToken, ionosUserId);
  return { email, adoptGroup, rights, shares: [...shares.values()], keys, tokens };
}

/**
 * Shares with the name and type the tool stores. A resource whose type the tool cannot share is left out of the
 * stored list; it stays shared in IONOS and the sync check lists it. If a resource type failed to load, an unmatched
 * share may be one of those, and leaving it out would let the next share edit remove it: refuse instead.
 */
async function describeShares(adminToken: string, shares: Found['shares']): Promise<SharedResource[]> {
  if (shares.length === 0) return [];
  const { items, warnings } = await ionosCloud.listShareable(adminToken);
  const byId = new Map(items.map((r) => [r.id, r]));
  if (warnings.length > 0 && shares.some((s) => !byId.has(s.resourceId))) {
    throw new AppError(
      `${warnings.join('; ')} from IONOS, so this user's shares cannot all be read. Nothing was changed. Try again.`,
      'RESOURCES_NOT_LOADED', 502,
    );
  }
  return shares.flatMap((s) => {
    const r = byId.get(s.resourceId);
    return r ? [{ resourceId: s.resourceId, type: r.type, name: r.name, editPrivilege: s.editPrivilege, sharePrivilege: s.sharePrivilege }] : [];
  });
}

/**
 * Take an existing IONOS user into this workspace. Refused (before any change) when it is already here (409),
 * managed by another Token Manager workspace or the admin (403), or the given password is wrong (400).
 * Existing groups are never changed, except a group whose only member is this user and which is its only group:
 * that one is adopted and renamed to `tm-…`. A user this workspace stopped managing can be adopted again: the old
 * deleted row stays as history and the new one gets a new id.
 */
export function adoptUser(ws: Workspace, accountId: string, adminToken: string, req: AdoptRequest): Promise<UserResponse> {
  const name = cleanName(req.name);
  const password = typeof req.password === 'string' && req.password !== '' ? req.password : undefined;
  const ionosUserId = req.ionosUserId;
  // Keyed on the IONOS user, not the workspace: two workspaces of one process cannot adopt the same user at once.
  return withKeyLock(`adopt:${ionosUserId}`, async () => {
    const rows = uq.listUsers(ws.db, { accountId }).filter((u) => u.ionos_user_id === ionosUserId);
    if (rows.some((u) => u.status !== 'deleted')) {
      throw new AppError('This user is already managed in this workspace.', 'ALREADY_MANAGED', 409);
    }
    if (decodeJwtPayload(adminToken).identity.uuid === ionosUserId) {
      throw new AppError('Cannot adopt the admin user', 'FORBIDDEN', 403);
    }
    const found = await readIonos(adminToken, ionosUserId, password, rows.length > 0);
    const shares = await describeShares(adminToken, found.shares);
    return adoptLocked(ws, accountId, adminToken, { id: uuidv4(), name, password, ionosUserId, found, shares });
  });
}

async function adoptLocked(
  ws: Workspace,
  accountId: string,
  adminToken: string,
  v: { id: string; name: string; password?: string; ionosUserId: string; found: Found; shares: SharedResource[] },
): Promise<UserResponse> {
  const { found } = v;
  const rollback = new Rollback();
  const groupName = groupNameFor(v.name, randomBytes(4).toString('hex'));
  let step = 'group';
  let ionosGroupId = '';

  try {
    if (found.adoptGroup) {
      const old = found.adoptGroup;
      ionosGroupId = old.id;
      // Registered first: a rename that IONOS accepted but did not confirm is put back too.
      rollback.add('restore-group-name', () => ionosCloud.updateGroup(adminToken, old.id, old.name, found.rights));
      await ionosCloud.updateGroup(adminToken, old.id, groupName, found.rights);
    } else {
      const group = await created(
        () => ionosCloud.createGroup(adminToken, groupName, found.rights),
        rollback, 'delete-new-group', (gid) => ionosCloud.deleteGroup(adminToken, gid),
      );
      ionosGroupId = group.id;
      rollback.add('delete-new-group', gone(() => ionosCloud.deleteGroup(adminToken, ionosGroupId)));
      step = 'shares';
      for (const s of found.shares) {
        await ionosCloud.shareResourceWithGroup(adminToken, ionosGroupId, s.resourceId, s.editPrivilege, s.sharePrivilege);
      }
      step = 'membership';
      await ionosCloud.addUserToGroup(adminToken, ionosGroupId, v.ionosUserId);
    }

    step = 'database';
    const now = Date.now();
    const credentials: uq.NewCredentialRow[] = [
      ...found.keys.map((k): uq.NewCredentialRow => ({
        id: uuidv4(), user_id: v.id, kind: 's3_key', label: FOUND_LABEL, ionos_ref: k.id,
        ttl_seconds: null, expires_at: null, status: k.active ? 'active' : 'paused',
      })),
      ...found.tokens.map((t): uq.NewCredentialRow => {
        const exp = Date.parse(t.expirationDate);
        return {
          id: uuidv4(), user_id: v.id, kind: 'dcd_token', label: FOUND_LABEL, ionos_ref: t.id, ttl_seconds: null,
          expires_at: Number.isNaN(exp) ? null : new Date(exp).toISOString(), status: !Number.isNaN(exp) && exp <= now ? 'expired' : 'active',
        };
      }),
    ];
    ws.db.transaction(() => {
      uq.insertUser(ws.db, {
        id: v.id, account_id: accountId, name: v.name, description: null, ionos_user_id: v.ionosUserId, ionos_group_id: ionosGroupId,
        email: found.email, password_enc: v.password ? encryptWith(ws.key, v.password) : null,
        permissions: JSON.stringify(found.rights), shared_resources: JSON.stringify(v.shares),
        preset_id: null, origin: 'adopted', delete_mode: 'keep_in_ionos', auto_cleanup: 0, status: 'active',
      });
      for (const c of credentials) uq.insertCredential(ws.db, c);
      q.insertAuditLog(ws.db, {
        action: 'user.adopt', accountId, entityType: 'user', entityId: v.id,
        details: {
          name: v.name, ionosUserId: v.ionosUserId, ionosGroupId, groupAdopted: found.adoptGroup !== null,
          permissions: found.rights, sharedResources: found.shares.length, passwordStored: v.password !== undefined,
          credentials: credentials.map((c) => ({ kind: c.kind, ionosRef: c.ionos_ref })),
        },
      });
    })();
  } catch (err) {
    const message = errMsg(err);
    console.error(`[Adopt] Adopt of IONOS user ${v.ionosUserId} failed at step "${step}": ${message}`);
    const rollbackResults = await rollback.execute();
    q.insertAuditLog(ws.db, {
      action: 'user.adopt', accountId, entityType: 'user', entityId: v.id,
      details: { name: v.name, ionosUserId: v.ionosUserId, step, rollbackResults }, success: false, errorMessage: message,
    });
    throw new AppError(`Could not adopt the user (step: ${step}): ${message}`, 'ADOPT_FAILED', 502, { step, rollbackResults });
  }

  console.log(`[Adopt] IONOS user ${v.ionosUserId} adopted as "${v.name}" (ID: ${v.id})`);
  return userToResponse(ws, uq.getUser(ws.db, v.id)!);
}
