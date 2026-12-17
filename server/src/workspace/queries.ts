import type Database from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';
import type { PermissionFlags } from '../types/app.js';
import type { AccountRow, AuditRow, TemplateRow } from './types.js';

type DB = Database.Database;

// ── DCD accounts ──

export type AccountTokenFields = Pick<AccountRow, 'admin_user_id' | 'token_enc' | 'token_id' | 'issued_at' | 'expires_at'>;

export function insertAccount(db: DB, a: Omit<AccountRow, 'created_at' | 'updated_at'>): void {
  db.prepare(`INSERT INTO dcd_accounts (id, label, contract_number, admin_user_id, token_enc, token_id, issued_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(a.id, a.label, a.contract_number, a.admin_user_id, a.token_enc, a.token_id, a.issued_at, a.expires_at);
}

/** Insert a complete account row, keeping its original timestamps (restore). */
export function insertAccountRow(db: DB, a: AccountRow): void {
  db.prepare(`INSERT INTO dcd_accounts (id, label, contract_number, admin_user_id, token_enc, token_id, issued_at, expires_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(a.id, a.label, a.contract_number, a.admin_user_id, a.token_enc, a.token_id, a.issued_at, a.expires_at, a.created_at, a.updated_at);
}

export function getAccount(db: DB, id: string): AccountRow | undefined {
  return db.prepare('SELECT * FROM dcd_accounts WHERE id = ?').get(id) as AccountRow | undefined;
}

export function getAccountByContract(db: DB, contractNumber: number): AccountRow | undefined {
  return db.prepare('SELECT * FROM dcd_accounts WHERE contract_number = ?').get(contractNumber) as AccountRow | undefined;
}

export function listAccounts(db: DB): AccountRow[] {
  return db.prepare('SELECT * FROM dcd_accounts ORDER BY label COLLATE NOCASE, contract_number').all() as AccountRow[];
}

export function updateAccountToken(db: DB, id: string, t: AccountTokenFields): void {
  db.prepare(`UPDATE dcd_accounts SET admin_user_id = ?, token_enc = ?, token_id = ?, issued_at = ?, expires_at = ?,
    updated_at = datetime('now') WHERE id = ?`)
    .run(t.admin_user_id, t.token_enc, t.token_id, t.issued_at, t.expires_at, id);
}

export function renameAccount(db: DB, id: string, label: string): void {
  db.prepare("UPDATE dcd_accounts SET label = ?, updated_at = datetime('now') WHERE id = ?").run(label, id);
}

export function deleteAccount(db: DB, id: string): void {
  db.transaction(() => {
    db.prepare('DELETE FROM user_credentials WHERE user_id IN (SELECT id FROM managed_users WHERE account_id = ?)').run(id);
    db.prepare('DELETE FROM managed_users WHERE account_id = ?').run(id);
    db.prepare('DELETE FROM dcd_accounts WHERE id = ?').run(id);
  })();
}

// ── Permission templates ──

export function insertPermissionTemplate(db: DB, t: {
  name: string;
  description?: string;
  permissions: PermissionFlags;
  sharedResourceTypes?: string[];
}): TemplateRow {
  const id = uuidv4();
  db.prepare(`INSERT INTO permission_templates (id, name, description, permissions, shared_resource_types, is_builtin)
    VALUES (?, ?, ?, ?, ?, 0)`)
    .run(id, t.name, t.description ?? null, JSON.stringify(t.permissions), JSON.stringify(t.sharedResourceTypes ?? []));
  return getPermissionTemplateById(db, id)!;
}

/** Insert a complete custom-template row, keeping its original timestamps (migration and restore). */
export function insertTemplateRow(db: DB, t: Omit<TemplateRow, 'is_builtin'>, opts: { orIgnore?: boolean } = {}): void {
  db.prepare(`INSERT ${opts.orIgnore ? 'OR IGNORE ' : ''}INTO permission_templates
      (id, name, description, permissions, shared_resource_types, is_builtin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)`)
    .run(t.id, t.name, t.description, t.permissions, t.shared_resource_types, t.created_at, t.updated_at);
}

export function getPermissionTemplateById(db: DB, id: string): TemplateRow | undefined {
  return db.prepare('SELECT * FROM permission_templates WHERE id = ?').get(id) as TemplateRow | undefined;
}

export function listPermissionTemplates(db: DB): TemplateRow[] {
  return db.prepare('SELECT * FROM permission_templates ORDER BY is_builtin DESC, name ASC').all() as TemplateRow[];
}

export function updatePermissionTemplate(db: DB, id: string, update: {
  name?: string;
  description?: string;
  permissions?: PermissionFlags;
  sharedResourceTypes?: string[];
}): void {
  const sets: string[] = [];
  const params: unknown[] = [];
  if (update.name !== undefined) { sets.push('name = ?'); params.push(update.name); }
  if (update.description !== undefined) { sets.push('description = ?'); params.push(update.description); }
  if (update.permissions !== undefined) { sets.push('permissions = ?'); params.push(JSON.stringify(update.permissions)); }
  if (update.sharedResourceTypes !== undefined) { sets.push('shared_resource_types = ?'); params.push(JSON.stringify(update.sharedResourceTypes)); }
  sets.push("updated_at = datetime('now')");
  db.prepare(`UPDATE permission_templates SET ${sets.join(', ')} WHERE id = ? AND is_builtin = 0`).run(...params, id);
}

export function deletePermissionTemplate(db: DB, id: string): boolean {
  return db.prepare('DELETE FROM permission_templates WHERE id = ? AND is_builtin = 0').run(id).changes > 0;
}

export function templateExistsByName(db: DB, name: string): boolean {
  return !!db.prepare('SELECT 1 FROM permission_templates WHERE name = ?').get(name);
}

// ── Audit log ──

/** A complete audit row, keeping its original timestamp (migration and restore). */
export type AuditRowInput = Omit<AuditRow, 'id'>;

export interface AuditInput {
  action: string;
  accountId?: string | null;
  entityType?: string;
  entityId?: string;
  details?: Record<string, unknown>;
  success?: boolean;
  errorMessage?: string;
}

export interface AuditFilters {
  action?: string;
  entityType?: string;
  accountId?: string;
  from?: string;
  to?: string;
  page?: number;
  limit?: number;
}

export function insertAuditLog(db: DB, e: AuditInput): void {
  db.prepare(`INSERT INTO audit_log (account_id, action, entity_type, entity_id, details, success, error_message)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(e.accountId ?? null, e.action, e.entityType ?? null, e.entityId ?? null,
      e.details ? JSON.stringify(e.details) : null, e.success === false ? 0 : 1, e.errorMessage ?? null);
}

export function insertAuditRow(db: DB, e: AuditRowInput): void {
  db.prepare(`INSERT INTO audit_log (account_id, action, entity_type, entity_id, details, success, error_message, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(e.account_id, e.action, e.entity_type, e.entity_id, e.details, e.success, e.error_message, e.created_at);
}

export function listAuditLog(db: DB, f: AuditFilters): { items: AuditRow[]; total: number } {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (f.accountId) { conditions.push('account_id = ?'); params.push(f.accountId); }
  if (f.action) { conditions.push('action = ?'); params.push(f.action); }
  if (f.entityType) { conditions.push('entity_type = ?'); params.push(f.entityType); }
  // datetime() on both sides: stored values are 'YYYY-MM-DD HH:MM:SS' (UTC), filters may be ISO 8601
  if (f.from) { conditions.push('datetime(created_at) >= datetime(?)'); params.push(f.from); }
  if (f.to) { conditions.push('datetime(created_at) <= datetime(?)'); params.push(f.to); }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const total = (db.prepare(`SELECT COUNT(*) AS c FROM audit_log ${where}`).get(...params) as { c: number }).c;
  const page = f.page ?? 1;
  const limit = f.limit ?? 50;
  const items = db.prepare(`SELECT * FROM audit_log ${where} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, (page - 1) * limit) as AuditRow[];
  return { items, total };
}

// ── Workspace file ──

/** The email recorded as the owner of a workspace file. */
export function readOwner(db: DB): string | undefined {
  return (db.prepare("SELECT value FROM workspace_meta WHERE key = 'owner_email'").get() as { value: string } | undefined)?.value;
}

const hasTable = (db: DB, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

/**
 * One encrypted secret from a workspace file (an admin token, else a sub-user password), to test a key against.
 * Reads v2 files and v1 files not converted yet (startup key check, uploaded backups).
 */
export function sampleSecret(db: DB): string | undefined {
  const row = (db.prepare('SELECT token_enc AS v FROM dcd_accounts WHERE token_enc IS NOT NULL LIMIT 1').get()
    ?? (hasTable(db, 'managed_users') ? db.prepare('SELECT password_enc AS v FROM managed_users WHERE password_enc IS NOT NULL LIMIT 1').get() : undefined)
    ?? (hasTable(db, 'managed_tokens') ? db.prepare('SELECT sub_user_password_enc AS v FROM managed_tokens LIMIT 1').get() : undefined)
  ) as { v: string } | undefined;
  return row?.v;
}
