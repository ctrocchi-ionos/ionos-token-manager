import type Database from 'better-sqlite3';
import { importV1TokenRow } from './v1-convert.js';
import type { TokenRow } from './types.js';

export const WORKSPACE_SCHEMA_VERSION = 2;

/** A migration step: SQL to run, or code (it runs inside the same transaction). */
type Step = string | ((db: Database.Database) => void);

const MIGRATIONS: Record<number, Step[]> = {
  1: [
    `CREATE TABLE workspace_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
    `CREATE TABLE dcd_accounts (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      contract_number INTEGER NOT NULL UNIQUE,
      admin_user_id TEXT,
      token_enc TEXT,
      token_id TEXT,
      issued_at TEXT,
      expires_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE managed_tokens (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES dcd_accounts(id),
      name TEXT NOT NULL,
      description TEXT,
      ionos_token_id TEXT,
      ionos_user_id TEXT NOT NULL,
      ionos_group_id TEXT NOT NULL,
      sub_user_email TEXT NOT NULL,
      sub_user_password_enc TEXT NOT NULL,
      permissions TEXT NOT NULL,
      shared_resources TEXT NOT NULL DEFAULT '[]',
      template_id TEXT,
      ttl_seconds INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL,
      last_regenerated_at TEXT,
      cleaned_up_at TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      cleanup_on_delete INTEGER NOT NULL DEFAULT 1
    )`,
    `CREATE INDEX idx_tokens_account ON managed_tokens(account_id, status)`,
    `CREATE INDEX idx_tokens_expires ON managed_tokens(expires_at)`,
    `CREATE TABLE permission_templates (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      description TEXT,
      permissions TEXT NOT NULL,
      shared_resource_types TEXT NOT NULL DEFAULT '[]',
      is_builtin INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT,
      action TEXT NOT NULL,
      entity_type TEXT,
      entity_id TEXT,
      details TEXT,
      success INTEGER NOT NULL DEFAULT 1,
      error_message TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE INDEX idx_audit_created ON audit_log(created_at)`,
    `CREATE INDEX idx_audit_action ON audit_log(action)`,
  ],
  // v2: users at the centre. Every v1 token row becomes a user (same id) plus its DCD token credential.
  2: [
    `CREATE TABLE managed_users (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES dcd_accounts(id),
      name TEXT NOT NULL,
      description TEXT,
      ionos_user_id TEXT NOT NULL,
      ionos_group_id TEXT NOT NULL,
      email TEXT NOT NULL,
      password_enc TEXT,
      permissions TEXT NOT NULL DEFAULT '{}',
      shared_resources TEXT NOT NULL DEFAULT '[]',
      preset_id TEXT,
      origin TEXT NOT NULL,
      delete_mode TEXT NOT NULL,
      auto_cleanup INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      deleted_at TEXT,
      last_sync_at TEXT,
      sync_state TEXT NOT NULL DEFAULT '[]'
    )`,
    `CREATE INDEX idx_users_account ON managed_users(account_id, status)`,
    `CREATE TABLE user_credentials (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES managed_users(id),
      kind TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      ionos_ref TEXT NOT NULL,
      ttl_seconds INTEGER,
      expires_at TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      revoked_at TEXT
    )`,
    `CREATE INDEX idx_credentials_user ON user_credentials(user_id)`,
    `CREATE INDEX idx_credentials_expires ON user_credentials(expires_at)`,
    (db) => {
      for (const row of db.prepare('SELECT * FROM managed_tokens').all() as TokenRow[]) importV1TokenRow(db, row);
    },
    `DROP TABLE managed_tokens`,
    // A migrated user must not point at a template that is about to be deleted
    `UPDATE managed_users SET preset_id = NULL WHERE preset_id IN (SELECT id FROM permission_templates WHERE is_builtin = 1)`,
    // The old built-in templates are replaced by presets defined in code; custom templates stay
    `DELETE FROM permission_templates WHERE is_builtin = 1`,
  ],
};

/** True when opening this file would convert v1 token rows to v2 (the caller copies the file first). */
export function needsPreV2Backup(db: Database.Database): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'managed_tokens'").get();
}

export function initializeWorkspaceSchema(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_version (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  const row = db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number | null };
  for (let v = (row.v ?? 0) + 1; v <= WORKSPACE_SCHEMA_VERSION; v++) {
    db.transaction(() => {
      for (const step of MIGRATIONS[v]) {
        if (typeof step === 'string') db.exec(step);
        else step(db);
      }
      db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(v);
    })();
  }
}
