import { randomBytes } from 'crypto';
import axios from 'axios';
import { v4 as uuidv4 } from 'uuid';
import { decodeJwtHeader, decodeJwtPayload } from '../config.js';
import { AppError, NotFoundError, ValidationError } from '../middleware/error-handler.js';
import { withKeyLock } from '../lib/key-lock.js';
import { Rollback } from '../lib/rollback.js';
import { IONOS_RIGHTS, toGroupRights, type RightName } from '../lib/rights.js';
import { isoUtc } from '../lib/time.js';
import * as ionosAuth from './ionos-auth.js';
import * as ionosCloud from './ionos-cloud.js';
import { decryptWith, encryptWith } from './crypto.js';
import { getAccountAdminToken } from './dcd-accounts.js';
import { getPreset } from './presets.js';
import { userLockKey } from './user-lock.js';
import * as q from '../workspace/queries.js';
import * as uq from '../workspace/users-queries.js';
import type { Workspace } from '../workspace/registry.js';
import type { CredentialRow, DeleteMode, UserRow } from '../workspace/types.js';
import {
  SHAREABLE_TYPES,
  type CreateUserRequest,
  type CreateUserResult,
  type CredentialResponse,
  type DriftItem,
  type SharedResource,
  type UpdateUserAccessRequest,
  type UpdateUserMetaRequest,
  type UserResponse,
} from '../types/app.js';

export const MAX_S3_KEYS = 5;
export const TTL_MIN = 60;
export const TTL_MAX = 31536000;

/** Waits the flows need; tests set them to 0. */
export const timing = {
  /** A new IONOS user is not accepted by the auth API right away. */
  tokenPropagationMs: 3000,
};

const DELETE_MODES: DeleteMode[] = ['delete_in_ionos', 'keep_in_ionos'];

const NO_PASSWORD_TOKENS = "This user's password is not known to the tool, so it cannot create DCD tokens.";
const NO_PASSWORD_REMOVE = "This user's password is not known to the tool, so it cannot remove DCD tokens.";
const GROUP_SHARED = 'This group has other members; give this user its own group first.';

// ── Small helpers ──

export function generatePassword(): string {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%&*';
  const bytes = randomBytes(32);
  return Array.from(bytes).map((b) => chars[b % chars.length]).join('');
}

/** `tm-<name, max 30 chars of [a-zA-Z0-9-_ ]>-<8 hex>` */
export function groupNameFor(name: string, shortId: string): string {
  return `tm-${name.replace(/[^a-zA-Z0-9-_ ]/g, '').slice(0, 30)}-${shortId}`;
}

export function isNotFound(err: unknown): boolean {
  return axios.isAxiosError(err) && err.response?.status === 404;
}

export function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : 'unknown';
}

/** A rollback delete: 404 means it is already gone, which is what we want. */
export function gone(fn: () => Promise<void>): () => Promise<void> {
  return async () => {
    try {
      await fn();
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  };
}

/**
 * Run an IONOS create. If IONOS accepted it but did not confirm it (202 that failed or timed out),
 * register the delete anyway, so nothing is left behind.
 */
export async function created<T>(create: () => Promise<T>, rollback: Rollback, name: string, del: (id: string) => Promise<void>): Promise<T> {
  try {
    return await create();
  } catch (err) {
    if (err instanceof ionosCloud.UnconfirmedCreateError) {
      const id = err.resourceId;
      rollback.add(name, gone(() => del(id)));
    }
    throw err;
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The admin token of the DCD account this user belongs to (the one place user functions get it). */
export function adminTokenFor(ws: Workspace, user: UserRow): string {
  return getAccountAdminToken(ws, user.account_id);
}

function mustGetUser(ws: Workspace, id: string): UserRow {
  const user = uq.getUser(ws.db, id);
  if (!user) throw new NotFoundError('User', id);
  return user;
}

export function mustGetActiveUser(ws: Workspace, id: string): UserRow {
  const user = mustGetUser(ws, id);
  if (user.status === 'deleted') throw new AppError('This user was deleted and cannot be changed.', 'USER_DELETED', 400);
  return user;
}

function mustGetCredential(ws: Workspace, user: UserRow, credId: string): CredentialRow {
  const cred = uq.getCredential(ws.db, credId);
  if (!cred || cred.user_id !== user.id) throw new NotFoundError('Credential', credId);
  return cred;
}

export function cleanName(name: unknown): string {
  const s = typeof name === 'string' ? name.trim() : '';
  if (!s) throw new ValidationError('Name is required');
  return s;
}

function cleanLabel(label: unknown, fallback: string): string {
  const s = typeof label === 'string' ? label.trim() : '';
  return s || fallback;
}

function checkTtl(ttlSeconds: number): void {
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < TTL_MIN || ttlSeconds > TTL_MAX) {
    throw new ValidationError(`Token lifetime must be between ${TTL_MIN} and ${TTL_MAX} seconds`);
  }
}

function checkDeleteMode(mode: DeleteMode): void {
  if (!DELETE_MODES.includes(mode)) throw new ValidationError('Unknown delete mode');
}

/** Checks types and duplicates; a preset with view-only shares forces both privileges off. */
function normalizeShares(shares: SharedResource[], presetId: string | null | undefined): SharedResource[] {
  const viewOnly = presetId ? getPreset(presetId)?.viewOnlyShares === true : false;
  const seen = new Set<string>();
  return shares.map((s) => {
    if (!(SHAREABLE_TYPES as readonly string[]).includes(s.type)) {
      throw new ValidationError(`Resources of type "${s.type}" cannot be shared`);
    }
    if (!s.resourceId || seen.has(s.resourceId)) throw new ValidationError('Each shared resource must be listed once');
    seen.add(s.resourceId);
    return {
      resourceId: s.resourceId,
      type: s.type,
      name: s.name,
      editPrivilege: viewOnly ? false : s.editPrivilege === true,
      sharePrivilege: viewOnly ? false : s.sharePrivilege === true,
    };
  });
}

export function parseJson<T>(text: string | null, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/** Token expiry and kid, read from the JWT (the token itself is never stored). */
function tokenFacts(jwt: string): { kid: string; expiresAt: string } {
  return { kid: decodeJwtHeader(jwt).kid, expiresAt: new Date(decodeJwtPayload(jwt).exp * 1000).toISOString() };
}

// ── Responses ──

export function credentialToResponse(c: CredentialRow): CredentialResponse {
  return {
    id: c.id,
    kind: c.kind,
    label: c.label,
    ionosRef: c.ionos_ref,
    expiresAt: isoUtc(c.expires_at),
    status: c.status,
    createdAt: isoUtc(c.created_at),
    revokedAt: isoUtc(c.revoked_at),
    secretHeld: false,
  };
}

export function userToResponse(ws: Workspace, u: UserRow): UserResponse {
  return {
    id: u.id,
    accountId: u.account_id,
    name: u.name,
    description: u.description,
    email: u.email,
    ionosUserId: u.ionos_user_id,
    ionosGroupId: u.ionos_group_id,
    permissions: parseJson<Partial<Record<RightName, boolean>>>(u.permissions, {}),
    sharedResources: parseJson<SharedResource[]>(u.shared_resources, []),
    presetId: u.preset_id,
    origin: u.origin,
    deleteMode: u.delete_mode,
    autoCleanup: u.auto_cleanup === 1,
    status: u.status,
    createdAt: isoUtc(u.created_at),
    deletedAt: isoUtc(u.deleted_at),
    hasPassword: u.password_enc !== null,
    lastSyncAt: isoUtc(u.last_sync_at),
    drift: parseJson<DriftItem[]>(u.sync_state, []),
    credentials: uq.listCredentials(ws.db, u.id).map(credentialToResponse),
  };
}

// ── Create ──

export async function createUser(
  ws: Workspace,
  accountId: string,
  adminToken: string,
  req: CreateUserRequest,
): Promise<CreateUserResult> {
  // Everything that can be refused is checked before the first IONOS call.
  const name = cleanName(req.name);
  const permissions = toGroupRights(req.permissions ?? {});
  const shares = normalizeShares(req.sharedResources ?? [], req.presetId);
  if (req.dcdToken) checkTtl(req.dcdToken.ttlSeconds);
  if (req.deleteMode !== undefined) checkDeleteMode(req.deleteMode);
  const id = uuidv4();
  return withKeyLock(userLockKey(ws, id), () => createLocked(ws, accountId, adminToken, req, { id, name, permissions, shares }));
}

async function createLocked(
  ws: Workspace,
  accountId: string,
  adminToken: string,
  req: CreateUserRequest,
  v: { id: string; name: string; permissions: Record<RightName, boolean>; shares: SharedResource[] },
): Promise<CreateUserResult> {
  const rollback = new Rollback();
  const shortId = v.id.slice(0, 8);
  const contractNumber = decodeJwtPayload(adminToken).identity.contractNumber;
  const email = `tkn-${shortId}@c${contractNumber}.tokenmanager.internal`;
  const password = generatePassword();
  const secrets: CreateUserResult['secrets'] = {};
  const credentials: uq.NewCredentialRow[] = [];
  let step = 'user';
  let ionosUserId = '';
  let ionosGroupId = '';

  try {
    console.log(`[Users] Creating IONOS user ${email}`);
    const user = await created(
      () => ionosCloud.createUser(adminToken, { firstname: 'TokenMgr', lastname: v.name.slice(0, 50), email, password }),
      rollback, 'delete-user', (uid) => ionosCloud.deleteUser(adminToken, uid),
    );
    ionosUserId = user.id;
    rollback.add('delete-user', gone(() => ionosCloud.deleteUser(adminToken, ionosUserId)));

    step = 'group';
    const group = await created(
      () => ionosCloud.createGroup(adminToken, groupNameFor(v.name, shortId), v.permissions),
      rollback, 'delete-group', (gid) => ionosCloud.deleteGroup(adminToken, gid),
    );
    ionosGroupId = group.id;
    rollback.add('delete-group', gone(() => ionosCloud.deleteGroup(adminToken, ionosGroupId)));

    step = 'membership';
    await ionosCloud.addUserToGroup(adminToken, ionosGroupId, ionosUserId);

    step = 'shares';
    for (const s of v.shares) {
      await ionosCloud.shareResourceWithGroup(adminToken, ionosGroupId, s.resourceId, s.editPrivilege, s.sharePrivilege);
    }

    if (req.dcdToken) {
      step = 'dcd-token';
      await sleep(timing.tokenPropagationMs); // the new user is not accepted by the auth API right away
      const jwt = await ionosAuth.generateTokenAsUser(email, password, req.dcdToken.ttlSeconds);
      const { kid, expiresAt } = tokenFacts(jwt);
      rollback.add('delete-token', gone(() => ionosAuth.deleteTokenAsUser(email, password, kid)));
      secrets.dcdToken = jwt;
      credentials.push({
        id: uuidv4(), user_id: v.id, kind: 'dcd_token', label: cleanLabel(req.dcdToken.label, 'DCD token'), ionos_ref: kid,
        ttl_seconds: req.dcdToken.ttlSeconds, expires_at: expiresAt, status: 'active',
      });
    }

    if (req.s3Key) {
      step = 's3-key';
      const key = await createS3KeyWithRollback(adminToken, ionosUserId, rollback);
      secrets.s3AccessKey = key.id;
      secrets.s3SecretKey = key.secretKey;
      credentials.push({
        id: uuidv4(), user_id: v.id, kind: 's3_key', label: cleanLabel(req.s3Key.label, 'S3 key'), ionos_ref: key.id,
        ttl_seconds: null, expires_at: null, status: 'active',
      });
    }

    step = 'database';
    ws.db.transaction(() => {
      uq.insertUser(ws.db, {
        id: v.id, account_id: accountId, name: v.name, description: req.description?.trim() || null,
        ionos_user_id: ionosUserId, ionos_group_id: ionosGroupId, email, password_enc: encryptWith(ws.key, password),
        permissions: JSON.stringify(v.permissions), shared_resources: JSON.stringify(v.shares),
        preset_id: req.presetId ?? null, origin: 'created', delete_mode: req.deleteMode ?? 'delete_in_ionos',
        auto_cleanup: req.autoCleanup === false ? 0 : 1, status: 'active',
      });
      for (const c of credentials) uq.insertCredential(ws.db, c);
      q.insertAuditLog(ws.db, {
        action: 'user.create', accountId, entityType: 'user', entityId: v.id,
        details: {
          name: v.name, presetId: req.presetId ?? null, permissions: v.permissions, sharedResources: v.shares.length,
          ionosUserId, ionosGroupId, credentials: credentials.map((c) => ({ kind: c.kind, label: c.label, ionosRef: c.ionos_ref })),
        },
      });
    })();
  } catch (err) {
    const message = errMsg(err);
    console.error(`[Users] Create failed at step "${step}": ${message}`);
    const rollbackResults = await rollback.execute();
    q.insertAuditLog(ws.db, {
      action: 'user.create', accountId, entityType: 'user', entityId: v.id,
      details: { name: v.name, step, rollbackResults }, success: false, errorMessage: message,
    });
    throw new AppError(`Could not create the user (step: ${step}): ${message}`, 'USER_CREATION_FAILED', 502, { step, rollbackResults });
  }

  console.log(`[Users] User "${v.name}" created (ID: ${v.id})`);
  return { user: userToResponse(ws, mustGetUser(ws, v.id)), secrets };
}

/** Create an S3 key; the delete is registered on `rollback` as soon as IONOS has made a key, even one without a secret. */
async function createS3KeyWithRollback(adminToken: string, ionosUserId: string, rollback: Rollback) {
  const del = (keyId: string) => ionosCloud.deleteS3Key(adminToken, ionosUserId, keyId);
  try {
    const key = await created(() => ionosCloud.createS3Key(adminToken, ionosUserId), rollback, 'delete-s3-key', del);
    rollback.add('delete-s3-key', gone(() => del(key.id)));
    return key;
  } catch (err) {
    if (err instanceof ionosCloud.S3KeyIncompleteError) {
      const keyId = err.keyId;
      rollback.add('delete-s3-key', gone(() => del(keyId)));
    }
    throw err;
  }
}

// ── Credentials ──

export function addToken(
  ws: Workspace,
  userId: string,
  req: { label: string; ttlSeconds: number },
): Promise<{ credential: CredentialResponse; token: string }> {
  return withKeyLock(userLockKey(ws, userId), async () => {
    const user = mustGetActiveUser(ws, userId);
    if (!user.password_enc) throw new AppError(NO_PASSWORD_TOKENS, 'NO_PASSWORD', 400);
    checkTtl(req.ttlSeconds);
    const password = decryptWith(ws.key, user.password_enc);
    const jwt = await ionosAuth.generateTokenAsUser(user.email, password, req.ttlSeconds);
    const { kid, expiresAt } = tokenFacts(jwt);
    const row: uq.NewCredentialRow = {
      id: uuidv4(), user_id: user.id, kind: 'dcd_token', label: cleanLabel(req.label, 'DCD token'), ionos_ref: kid,
      ttl_seconds: req.ttlSeconds, expires_at: expiresAt, status: 'active',
    };
    try {
      ws.db.transaction(() => {
        uq.insertCredential(ws.db, row);
        q.insertAuditLog(ws.db, {
          action: 'credential.create', accountId: user.account_id, entityType: 'user', entityId: user.id,
          details: { kind: row.kind, label: row.label, ionosRef: kid, expiresAt },
        });
      })();
    } catch (err) {
      // Not recorded, so it must not stay live in IONOS either.
      await ionosAuth.deleteTokenAsUser(user.email, password, kid).catch((e) =>
        console.warn(`[Users] Could not delete unrecorded token ${kid}: ${errMsg(e)}`));
      throw err;
    }
    return { credential: credentialToResponse(uq.getCredential(ws.db, row.id)!), token: jwt };
  });
}

export function addS3Key(
  ws: Workspace,
  userId: string,
  req: { label: string },
): Promise<{ credential: CredentialResponse; accessKey: string; secretKey: string }> {
  return withKeyLock(userLockKey(ws, userId), async () => {
    const user = mustGetActiveUser(ws, userId);
    const adminToken = adminTokenFor(ws, user);
    const live = await ionosCloud.listS3Keys(adminToken, user.ionos_user_id);
    if (live.length >= MAX_S3_KEYS) {
      throw new AppError(`This user already has ${MAX_S3_KEYS} S3 keys in IONOS, the most allowed. Remove one first.`, 'S3_KEY_LIMIT', 400);
    }
    const rollback = new Rollback();
    let key: { id: string; secretKey: string };
    try {
      key = await createS3KeyWithRollback(adminToken, user.ionos_user_id, rollback);
      const row: uq.NewCredentialRow = {
        id: uuidv4(), user_id: user.id, kind: 's3_key', label: cleanLabel(req.label, 'S3 key'), ionos_ref: key.id,
        ttl_seconds: null, expires_at: null, status: 'active',
      };
      ws.db.transaction(() => {
        uq.insertCredential(ws.db, row);
        q.insertAuditLog(ws.db, {
          action: 'credential.create', accountId: user.account_id, entityType: 'user', entityId: user.id,
          details: { kind: row.kind, label: row.label, ionosRef: key.id },
        });
      })();
      return { credential: credentialToResponse(uq.getCredential(ws.db, row.id)!), accessKey: key.id, secretKey: key.secretKey };
    } catch (err) {
      const rollbackResults = await rollback.execute();
      if (err instanceof ionosCloud.S3KeyIncompleteError) {
        throw new AppError(`IONOS did not return the secret of the new S3 key. ${rollbackResults.join('; ')}`, 'S3_KEY_INCOMPLETE', 502);
      }
      throw err;
    }
  });
}

export function setS3KeyPaused(ws: Workspace, userId: string, credId: string, paused: boolean): Promise<CredentialResponse> {
  return withKeyLock(userLockKey(ws, userId), async () => {
    const user = mustGetActiveUser(ws, userId);
    const cred = mustGetCredential(ws, user, credId);
    if (cred.kind !== 's3_key') throw new ValidationError('Only S3 keys can be paused');
    if (cred.status !== 'active' && cred.status !== 'paused') throw new ValidationError('This S3 key was removed');
    await ionosCloud.setS3KeyActive(adminTokenFor(ws, user), user.ionos_user_id, cred.ionos_ref, !paused);
    uq.setCredentialStatus(ws.db, cred.id, paused ? 'paused' : 'active');
    q.insertAuditLog(ws.db, {
      action: paused ? 'credential.pause' : 'credential.resume', accountId: user.account_id, entityType: 'user', entityId: user.id,
      details: { kind: cred.kind, label: cred.label, ionosRef: cred.ionos_ref },
    });
    return credentialToResponse(uq.getCredential(ws.db, cred.id)!);
  });
}

/** Delete in IONOS first; mark revoked only when that worked (a 404 means it is already gone). */
export function removeCredential(ws: Workspace, userId: string, credId: string): Promise<void> {
  return withKeyLock(userLockKey(ws, userId), async () => {
    const user = mustGetUser(ws, userId);
    const cred = mustGetCredential(ws, user, credId);
    if (cred.status === 'revoked') return;
    try {
      if (cred.kind === 'dcd_token') {
        if (!user.password_enc) throw new AppError(NO_PASSWORD_REMOVE, 'NO_PASSWORD', 400);
        await ionosAuth.deleteTokenAsUser(user.email, decryptWith(ws.key, user.password_enc), cred.ionos_ref);
      } else {
        await ionosCloud.deleteS3Key(adminTokenFor(ws, user), user.ionos_user_id, cred.ionos_ref);
      }
    } catch (err) {
      if (err instanceof AppError) throw err;
      if (!isNotFound(err)) {
        const message = errMsg(err);
        q.insertAuditLog(ws.db, {
          action: 'credential.remove', accountId: user.account_id, entityType: 'user', entityId: user.id,
          details: { kind: cred.kind, label: cred.label, ionosRef: cred.ionos_ref }, success: false, errorMessage: message,
        });
        throw new AppError(`Could not remove it in IONOS, so it may still work: ${message}`, 'REMOVE_INCOMPLETE', 502);
      }
    }
    uq.setCredentialStatus(ws.db, cred.id, 'revoked');
    q.insertAuditLog(ws.db, {
      action: 'credential.remove', accountId: user.account_id, entityType: 'user', entityId: user.id,
      details: { kind: cred.kind, label: cred.label, ionosRef: cred.ionos_ref },
    });
  });
}

// ── Rights and shares ──

/** The tool edits a group only when its live member list is exactly this user. */
export async function assertSoleMember(adminToken: string, user: UserRow): Promise<void> {
  const members = await ionosCloud.listGroupUsers(adminToken, user.ionos_group_id);
  if (members.length !== 1 || members[0] !== user.ionos_user_id) throw new AppError(GROUP_SHARED, 'GROUP_SHARED', 409);
}

export function updateUserAccess(ws: Workspace, userId: string, req: UpdateUserAccessRequest): Promise<UserResponse> {
  return withKeyLock(userLockKey(ws, userId), () => updateUserAccessLocked(ws, mustGetActiveUser(ws, userId), req));
}

const RIGHTS_DRIFT = 'Rights were changed in IONOS. Run Check now and resolve the rights difference first.';

/**
 * The body of updateUserAccess; the caller must hold the user lock and pass a row read under it.
 * A rights edit is refused (409 RIGHTS_DRIFT) when the live group rights differ from the stored ones, so a change
 * made in IONOS is never overwritten unseen. `overwriteRightsDrift` (sync re-apply) pushes the stored rights anyway.
 * Shares: only resources in the stored list that are no longer wanted are unshared; other live shares stay.
 */
export async function updateUserAccessLocked(
  ws: Workspace, user: UserRow, req: UpdateUserAccessRequest, opts: { overwriteRightsDrift?: boolean } = {},
): Promise<UserResponse> {
  const rights = req.permissions !== undefined ? toGroupRights(req.permissions) : undefined;
  const wanted = req.sharedResources !== undefined ? normalizeShares(req.sharedResources, user.preset_id) : undefined;
  const adminToken = adminTokenFor(ws, user);
  await assertSoleMember(adminToken, user);
  const gid = user.ionos_group_id;
  const done = { rights: false, added: 0, changed: 0, removed: 0 };

  try {
    if (rights) {
      const group = await ionosCloud.getGroup(adminToken, gid);
      if (!opts.overwriteRightsDrift) {
        const stored = toGroupRights(parseJson<Partial<Record<RightName, boolean>>>(user.permissions, {}));
        const live = toGroupRights(group.properties as Partial<Record<RightName, boolean>>);
        if (IONOS_RIGHTS.some((r) => stored[r] !== live[r])) throw new AppError(RIGHTS_DRIFT, 'RIGHTS_DRIFT', 409);
      }
      await ionosCloud.updateGroup(adminToken, gid, group.properties.name, rights);
      uq.updateUser(ws.db, user.id, { permissions: JSON.stringify(rights) });
      done.rights = true;
    }
    if (wanted) {
      const live = new Map((await ionosCloud.listGroupShares(adminToken, gid)).map((s) => [s.resourceId, s]));
      for (const s of wanted) {
        const cur = live.get(s.resourceId);
        if (!cur) {
          await ionosCloud.shareResourceWithGroup(adminToken, gid, s.resourceId, s.editPrivilege, s.sharePrivilege);
          done.added++;
        } else if (cur.editPrivilege !== s.editPrivilege || cur.sharePrivilege !== s.sharePrivilege) {
          await ionosCloud.updateShare(adminToken, gid, s.resourceId, s.editPrivilege, s.sharePrivilege);
          done.changed++;
        }
      }
      const keep = new Set(wanted.map((s) => s.resourceId));
      for (const { resourceId } of parseJson<SharedResource[]>(user.shared_resources, [])) {
        if (keep.has(resourceId) || !live.has(resourceId)) continue;
        try {
          await ionosCloud.unshareResource(adminToken, gid, resourceId);
        } catch (err) {
          if (!isNotFound(err)) throw err;
        }
        done.removed++;
      }
      uq.updateUser(ws.db, user.id, { shared_resources: JSON.stringify(wanted) });
    }
  } catch (err) {
    if (err instanceof AppError && err.code === 'RIGHTS_DRIFT') throw err; // refused before anything was written
    const message = errMsg(err);
    q.insertAuditLog(ws.db, {
      action: 'user.update_access', accountId: user.account_id, entityType: 'user', entityId: user.id,
      details: done, success: false, errorMessage: message,
    });
    throw new AppError(`Could not finish the change in IONOS: ${message}. Run a sync check to see what changed.`, 'UPDATE_INCOMPLETE', 502, done);
  }

  q.insertAuditLog(ws.db, {
    action: 'user.update_access', accountId: user.account_id, entityType: 'user', entityId: user.id,
    details: { ...done, ...(rights ? { permissions: rights } : {}) },
  });
  return userToResponse(ws, mustGetUser(ws, user.id));
}

/** New `tm-` group with the stored rights and shares; the user moves to it. The old group is left as it is. */
export function giveOwnGroup(ws: Workspace, userId: string): Promise<UserResponse> {
  return withKeyLock(userLockKey(ws, userId), async () => {
    const user = mustGetActiveUser(ws, userId);
    const adminToken = adminTokenFor(ws, user);
    const rights = toGroupRights(parseJson<Partial<Record<RightName, boolean>>>(user.permissions, {}));
    const shares = parseJson<SharedResource[]>(user.shared_resources, []);
    const oldGroupId = user.ionos_group_id;
    const rollback = new Rollback();
    let newGroupId = '';

    try {
      const group = await created(
        () => ionosCloud.createGroup(adminToken, groupNameFor(user.name, randomBytes(4).toString('hex')), rights),
        rollback, 'delete-new-group', (gid) => ionosCloud.deleteGroup(adminToken, gid),
      );
      newGroupId = group.id;
      rollback.add('delete-new-group', gone(() => ionosCloud.deleteGroup(adminToken, newGroupId)));
      for (const s of shares) {
        await ionosCloud.shareResourceWithGroup(adminToken, newGroupId, s.resourceId, s.editPrivilege, s.sharePrivilege);
      }
      await ionosCloud.addUserToGroup(adminToken, newGroupId, user.ionos_user_id);
      rollback.add('remove-from-new-group', gone(() => ionosCloud.removeUserFromGroup(adminToken, newGroupId, user.ionos_user_id)));
      try {
        await ionosCloud.removeUserFromGroup(adminToken, oldGroupId, user.ionos_user_id);
      } catch (err) {
        if (!isNotFound(err)) throw err; // not in the old group any more: fine
      }
      uq.updateUser(ws.db, user.id, { ionos_group_id: newGroupId });
    } catch (err) {
      const message = errMsg(err);
      const rollbackResults = await rollback.execute();
      q.insertAuditLog(ws.db, {
        action: 'user.own_group', accountId: user.account_id, entityType: 'user', entityId: user.id,
        details: { oldGroupId, rollbackResults }, success: false, errorMessage: message,
      });
      throw new AppError(`Could not give this user its own group: ${message}`, 'OWN_GROUP_FAILED', 502, { rollbackResults });
    }

    q.insertAuditLog(ws.db, {
      action: 'user.own_group', accountId: user.account_id, entityType: 'user', entityId: user.id,
      details: { oldGroupId, newGroupId },
    });
    return userToResponse(ws, mustGetUser(ws, user.id));
  });
}

// ── Meta ──

/** Name, description, delete mode, auto cleanup: stored in the DB only. */
export function updateUserMeta(ws: Workspace, userId: string, req: UpdateUserMetaRequest): Promise<UserResponse> {
  return withKeyLock(userLockKey(ws, userId), async () => {
    const user = mustGetUser(ws, userId);
    const update: uq.UserUpdate = {};
    if (req.name !== undefined) update.name = cleanName(req.name);
    if (req.description !== undefined) update.description = req.description?.trim() || null;
    if (req.deleteMode !== undefined) {
      checkDeleteMode(req.deleteMode);
      update.delete_mode = req.deleteMode;
    }
    if (req.autoCleanup !== undefined) update.auto_cleanup = req.autoCleanup ? 1 : 0;
    ws.db.transaction(() => {
      uq.updateUser(ws.db, user.id, update);
      q.insertAuditLog(ws.db, {
        action: 'user.update', accountId: user.account_id, entityType: 'user', entityId: user.id,
        details: { ...req },
      });
    })();
    return userToResponse(ws, mustGetUser(ws, user.id));
  });
}
