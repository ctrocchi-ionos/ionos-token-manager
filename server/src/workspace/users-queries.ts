import type Database from 'better-sqlite3';
import type { CredentialRow, CredentialStatus, UserRow, UserStatus } from './types.js';

type DB = Database.Database;

// ── Users ──

export type NewUserRow = Omit<UserRow, 'created_at' | 'deleted_at' | 'last_sync_at' | 'sync_state'>;
export type UserUpdate = Partial<Omit<UserRow, 'id' | 'account_id' | 'created_at'>>;

export interface UserFilters {
  accountId: string;
  status?: UserStatus | 'all';
  search?: string;
  /** Only users whose last sync check found drift. */
  drift?: boolean;
  /** Only users with an active DCD token expiring within this many days. */
  expiringDays?: number;
}

/** Columns updateUser may set (keys are checked against this list, never put into SQL as given). */
const UPDATABLE: ReadonlyArray<keyof UserUpdate> = [
  'name', 'description', 'ionos_user_id', 'ionos_group_id', 'email', 'password_enc', 'permissions', 'shared_resources',
  'preset_id', 'origin', 'delete_mode', 'auto_cleanup', 'status', 'deleted_at', 'last_sync_at', 'sync_state',
];

export function insertUser(db: DB, u: NewUserRow): void {
  db.prepare(`INSERT INTO managed_users (id, account_id, name, description, ionos_user_id, ionos_group_id, email, password_enc,
      permissions, shared_resources, preset_id, origin, delete_mode, auto_cleanup, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(u.id, u.account_id, u.name, u.description, u.ionos_user_id, u.ionos_group_id, u.email, u.password_enc,
      u.permissions, u.shared_resources, u.preset_id, u.origin, u.delete_mode, u.auto_cleanup, u.status);
}

/** Insert a complete user row, keeping its original timestamps and sync state (restore). */
export function insertUserRow(db: DB, u: UserRow): void {
  db.prepare(`INSERT INTO managed_users (id, account_id, name, description, ionos_user_id, ionos_group_id, email, password_enc,
      permissions, shared_resources, preset_id, origin, delete_mode, auto_cleanup, status, created_at, deleted_at, last_sync_at, sync_state)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(u.id, u.account_id, u.name, u.description, u.ionos_user_id, u.ionos_group_id, u.email, u.password_enc,
      u.permissions, u.shared_resources, u.preset_id, u.origin, u.delete_mode, u.auto_cleanup, u.status,
      u.created_at, u.deleted_at, u.last_sync_at, u.sync_state);
}

export function getUser(db: DB, id: string): UserRow | undefined {
  return db.prepare('SELECT * FROM managed_users WHERE id = ?').get(id) as UserRow | undefined;
}

export function listUsers(db: DB, f: UserFilters): UserRow[] {
  const conditions = ['account_id = ?'];
  const params: unknown[] = [f.accountId];
  if (f.status && f.status !== 'all') { conditions.push('status = ?'); params.push(f.status); }
  if (f.search) {
    conditions.push('(name LIKE ? OR description LIKE ? OR email LIKE ?)');
    params.push(`%${f.search}%`, `%${f.search}%`, `%${f.search}%`);
  }
  if (f.drift) conditions.push("sync_state != '[]'");
  if (f.expiringDays !== undefined) {
    conditions.push(`EXISTS (SELECT 1 FROM user_credentials c WHERE c.user_id = managed_users.id AND c.kind = 'dcd_token'
      AND c.status = 'active' AND datetime(c.expires_at) <= datetime('now', ?))`);
    params.push(`+${Math.max(0, Math.floor(f.expiringDays))} days`);
  }
  return db.prepare(`SELECT * FROM managed_users WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC, name`)
    .all(...params) as UserRow[];
}

/** Set the given fields. Returns false when the user does not exist. */
export function updateUser(db: DB, id: string, update: UserUpdate): boolean {
  const keys = UPDATABLE.filter((k) => update[k] !== undefined);
  if (keys.length === 0) return !!getUser(db, id);
  const sets = keys.map((k) => `${k} = ?`).join(', ');
  return db.prepare(`UPDATE managed_users SET ${sets} WHERE id = ?`).run(...keys.map((k) => update[k]), id).changes > 0;
}

/** Users whose IONOS user still exists (status active), so the app must keep their row. */
export function listUsersHoldingIonosAccess(db: DB): Array<{ id: string; name: string }> {
  return db.prepare("SELECT id, name FROM managed_users WHERE status = 'active' ORDER BY created_at").all() as Array<{ id: string; name: string }>;
}

export function countUsersHoldingIonosAccess(db: DB, accountId: string): number {
  return (db.prepare("SELECT COUNT(*) AS c FROM managed_users WHERE account_id = ? AND status = 'active'")
    .get(accountId) as { c: number }).c;
}

// ── Credentials ──

export type NewCredentialRow = Omit<CredentialRow, 'created_at' | 'revoked_at'>;

export function insertCredential(db: DB, c: NewCredentialRow): void {
  db.prepare(`INSERT INTO user_credentials (id, user_id, kind, label, ionos_ref, ttl_seconds, expires_at, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(c.id, c.user_id, c.kind, c.label, c.ionos_ref, c.ttl_seconds, c.expires_at, c.status);
}

/** Insert a complete credential row, keeping its original timestamps (restore). */
export function insertCredentialRow(db: DB, c: CredentialRow): void {
  db.prepare(`INSERT INTO user_credentials (id, user_id, kind, label, ionos_ref, ttl_seconds, expires_at, status, created_at, revoked_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(c.id, c.user_id, c.kind, c.label, c.ionos_ref, c.ttl_seconds, c.expires_at, c.status, c.created_at, c.revoked_at);
}

export function listCredentials(db: DB, userId: string): CredentialRow[] {
  return db.prepare('SELECT * FROM user_credentials WHERE user_id = ? ORDER BY created_at, id').all(userId) as CredentialRow[];
}

export function getCredential(db: DB, id: string): CredentialRow | undefined {
  return db.prepare('SELECT * FROM user_credentials WHERE id = ?').get(id) as CredentialRow | undefined;
}

/** Change a credential's status; revoking also records when. Returns false when it does not exist. */
export function setCredentialStatus(db: DB, id: string, status: CredentialStatus): boolean {
  const revokedAt = status === 'revoked' ? ", revoked_at = datetime('now')" : '';
  return db.prepare(`UPDATE user_credentials SET status = ?${revokedAt} WHERE id = ?`).run(status, id).changes > 0;
}

/** Flip active DCD tokens past their expiry to 'expired'. Returns how many changed. */
export function markExpiredCredentials(db: DB, accountId?: string): number {
  const sql = `UPDATE user_credentials SET status = 'expired'
    WHERE kind = 'dcd_token' AND status = 'active' AND expires_at IS NOT NULL AND datetime(expires_at) <= datetime('now')
    ${accountId ? 'AND user_id IN (SELECT id FROM managed_users WHERE account_id = ?)' : ''}`;
  return (accountId ? db.prepare(sql).run(accountId) : db.prepare(sql).run()).changes;
}

/**
 * Users the expiry sweep should look at: active, auto_cleanup 1, delete_in_ionos, with at least one DCD token
 * marked expired more than `graceDays` ago. The sweep then checks every rule again inside the per-user lock.
 */
export function listUsersDueForSweep(db: DB, graceDays: number): Array<{ id: string }> {
  return db.prepare(`SELECT id FROM managed_users u
    WHERE u.status = 'active' AND u.auto_cleanup = 1 AND u.delete_mode = 'delete_in_ionos'
      AND EXISTS (SELECT 1 FROM user_credentials c WHERE c.user_id = u.id AND c.kind = 'dcd_token' AND c.status = 'expired'
        AND datetime(c.expires_at) <= datetime('now', ?))
    ORDER BY u.created_at, u.id`).all(`-${graceDays} days`) as Array<{ id: string }>;
}

export interface UserStats {
  users: number;
  tokensActive: number;
  tokensExpiring30: number;
  tokensExpiring7: number;
  s3Active: number;
  s3Paused: number;
  drift: number;
}

/** Counts for one DCD account. Deleted users and their credentials are left out. */
export function getUserStats(db: DB, accountId: string): UserStats {
  const users = (cond: string) => (db.prepare(`SELECT COUNT(*) AS c FROM managed_users
    WHERE account_id = ? AND status != 'deleted' ${cond}`).get(accountId) as { c: number }).c;
  const creds = (cond: string) => (db.prepare(`SELECT COUNT(*) AS c FROM user_credentials c
    JOIN managed_users u ON u.id = c.user_id WHERE u.account_id = ? AND u.status != 'deleted' AND ${cond}`).get(accountId) as { c: number }).c;
  const tokenLive = "c.kind = 'dcd_token' AND c.status = 'active' AND datetime(c.expires_at) > datetime('now')";
  return {
    users: users(''),
    tokensActive: creds(tokenLive),
    tokensExpiring30: creds(`${tokenLive} AND datetime(c.expires_at) <= datetime('now', '+30 days')`),
    tokensExpiring7: creds(`${tokenLive} AND datetime(c.expires_at) <= datetime('now', '+7 days')`),
    s3Active: creds("c.kind = 's3_key' AND c.status = 'active'"),
    s3Paused: creds("c.kind = 's3_key' AND c.status = 'paused'"),
    drift: users("AND sync_state != '[]'"),
  };
}
