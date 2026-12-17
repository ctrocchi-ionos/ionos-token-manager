import Database from 'better-sqlite3';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { decryptWith, encryptWith } from './crypto.js';
import { AppError, ValidationError } from '../middleware/error-handler.js';
import { WORKSPACE_SCHEMA_VERSION } from '../workspace/schema.js';
import {
  assertKeyWorks, countLegacyRowsFor, countOwnerlessTokens, hasColumn, hasTable, legacyOwnerEmail, migrateOwner,
} from '../workspace/migrate-legacy.js';
import * as q from '../workspace/queries.js';
import { normalizeEmail, type Workspace } from '../workspace/registry.js';
import * as users from '../workspace/users-queries.js';
import type { AccountRow, AuditRow, CredentialRow, TemplateRow, TokenRow, UserRow } from '../workspace/types.js';
import { builtinTemplateIds, importV1TokenRow } from '../workspace/v1-convert.js';

export interface RestoreResult {
  format: 'workspace' | 'legacy';
  accounts: number;
  users: number;
  templates: number;
  skipped: number;
}

/** A consistent copy of the user's workspace file in a private temp folder. The caller deletes `dir`. */
export async function snapshotWorkspace(ws: Workspace): Promise<{ dir: string; file: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'tm-backup-'));
  const file = join(dir, 'workspace.db');
  await ws.db.backup(file);
  return { dir, file };
}

/** Remove everything the user owns (built-in templates and the legacy_migrated flag stay). Only called inside a restore transaction. */
function wipeWorkspace(ws: Workspace): void {
  ws.db.prepare('DELETE FROM user_credentials').run();
  ws.db.prepare('DELETE FROM managed_users').run();
  ws.db.prepare('DELETE FROM dcd_accounts').run();
  ws.db.prepare('DELETE FROM permission_templates WHERE is_builtin = 0').run();
  ws.db.prepare('DELETE FROM audit_log').run();
}

function countCustomTemplates(ws: Workspace): number {
  return (ws.db.prepare('SELECT COUNT(*) AS c FROM permission_templates WHERE is_builtin = 0').get() as { c: number }).c;
}

/** Only real tables are read from an uploaded file: a view with the same name could run an endless query. */
function requireTables(up: Database.Database, names: string[]): void {
  if (names.some((n) => !hasTable(up, n))) throw damaged();
}

const damaged = () => new ValidationError('This file is damaged or is not a Token Manager backup.');

/**
 * Run inside the restore transaction, after the import: a user who still exists in IONOS must not lose
 * its row, or nothing in the app could ever remove that IONOS user again. Throwing rolls the whole restore back.
 */
function refuseOrphans(ws: Workspace, live: LiveUsers): void {
  const lost = live.filter((u) => !users.getUser(ws.db, u.id));
  if (lost.length === 0) return;
  const names = lost.slice(0, 5).map((u) => u.name).join(', ') + (lost.length > 5 ? `, and ${lost.length - 5} more` : '');
  throw new AppError(
    `This backup does not contain ${lost.length} user(s) that still exist in IONOS (${names}). `
      + 'Delete them on the Users page first, otherwise their IONOS users would stay behind and could no longer be removed from this app. '
      + 'Nothing was changed.',
    'RESTORE_WOULD_ORPHAN', 409, { users: lost },
  );
}

const wrongKey = () => new ValidationError('This key does not match this backup. Use the key file downloaded together with it.');

const restoreFailed = (err: unknown) =>
  new ValidationError(`The backup could not be restored; nothing was changed. ${err instanceof Error ? err.message : ''}`.trim());

/** The import runs inside the caller's try/catch; the returned function builds the result after the commit, outside it. */
type Finish = () => RestoreResult;
type LiveUsers = Array<{ id: string; name: string }>;
type Reencrypt = (v: string) => string;

/** The users of a workspace backup, read up front; `insert` runs inside the restore transaction. */
interface UserImport { count: number; insert: (reencrypt: Reencrypt) => void }

/** Schema v2 backup: users and credentials are copied as they are (passwords re-encrypted). */
function readV2Users(ws: Workspace, up: Database.Database): UserImport {
  requireTables(up, ['managed_users', 'user_credentials']);
  const rows = up.prepare('SELECT * FROM managed_users').all() as UserRow[];
  const creds = up.prepare('SELECT * FROM user_credentials').all() as CredentialRow[];
  return {
    count: rows.length,
    insert: (reencrypt) => {
      for (const u of rows) users.insertUserRow(ws.db, { ...u, password_enc: u.password_enc ? reencrypt(u.password_enc) : null });
      for (const c of creds) users.insertCredentialRow(ws.db, c);
    },
  };
}

/** Schema v1 backup (app 2.0.0): each token row becomes a user plus its DCD token, as the v2 schema migration does. */
function readV1Users(ws: Workspace, up: Database.Database): UserImport {
  requireTables(up, ['managed_tokens']);
  const tokens = up.prepare('SELECT * FROM managed_tokens').all() as TokenRow[];
  const builtinTemplates = builtinTemplateIds(up);
  return {
    count: tokens.length,
    insert: (reencrypt) => {
      for (const t of tokens) {
        importV1TokenRow(ws.db, { ...t, sub_user_password_enc: reencrypt(t.sub_user_password_enc) }, { builtinTemplates });
      }
    },
  };
}

function restoreFromWorkspaceBackup(ws: Workspace, up: Database.Database, key: Buffer, live: LiveUsers): Finish {
  requireTables(up, ['workspace_meta', 'schema_version', 'dcd_accounts', 'permission_templates', 'audit_log']);
  const owner = q.readOwner(up);
  if (!owner || normalizeEmail(owner) !== ws.email) throw new AppError('This backup belongs to another user.', 'FORBIDDEN', 403);
  const version = (up.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number | null }).v ?? 0;
  if (version > WORKSPACE_SCHEMA_VERSION) {
    throw new ValidationError('This backup comes from a newer version of the app. Update this copy first.');
  }
  // One reader per schema version; a new version adds its own and maps older backups here.
  if (version < 1) throw damaged(); // no version recorded
  const userImport = version === 1 ? readV1Users(ws, up) : readV2Users(ws, up);

  const sample = q.sampleSecret(up);
  if (sample) {
    try { decryptWith(key, sample); } catch { throw wrongKey(); }
  }

  const reencrypt: Reencrypt = (v) => encryptWith(ws.key, decryptWith(key, v));
  const accounts = up.prepare('SELECT * FROM dcd_accounts').all() as AccountRow[];
  const templates = up.prepare('SELECT * FROM permission_templates WHERE is_builtin = 0').all() as TemplateRow[];
  const audit = up.prepare('SELECT * FROM audit_log ORDER BY id').all() as AuditRow[];

  try {
    ws.db.transaction(() => {
      wipeWorkspace(ws);
      for (const a of accounts) q.insertAccountRow(ws.db, { ...a, token_enc: a.token_enc ? reencrypt(a.token_enc) : null });
      userImport.insert(reencrypt);
      for (const t of templates) q.insertTemplateRow(ws.db, t, { orIgnore: true });
      for (const e of audit) q.insertAuditRow(ws.db, e);
      refuseOrphans(ws, live);
    })();
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw restoreFailed(err);
  }
  return () => ({ format: 'workspace', accounts: accounts.length, users: userImport.count, templates: templates.length, skipped: 0 });
}

/** A backup made by the old single-database app (whole database + master key): import only the caller's rows. */
function restoreFromLegacyBackup(ws: Workspace, up: Database.Database, key: Buffer, live: LiveUsers): Finish {
  requireTables(up, ['managed_tokens', 'permission_templates']);
  if (!hasColumn(up, 'managed_tokens', 'owner_email')) {
    throw new ValidationError('This backup is from a very old version and cannot be restored.');
  }
  // Rows with no owner come from a single-user install and belong to LEGACY_OWNER_EMAIL, as in the startup migration
  const isLegacyOwner = ws.email === legacyOwnerEmail();
  if (countLegacyRowsFor(up, ws.email, isLegacyOwner) === 0) {
    const ownerless = isLegacyOwner ? 0 : countOwnerlessTokens(up);
    throw new AppError(ownerless > 0
      ? `This backup has no data for your account. Its ${ownerless} token(s) have no owner (a single-user install): `
        + 'the administrator can set LEGACY_OWNER_EMAIL to your email so you can restore them.'
      : 'This backup has no data for your account.', 'FORBIDDEN', 403);
  }
  try { assertKeyWorks(up, key); } catch { throw wrongKey(); }

  let counts = { tokens: 0, skipped: 0 }; // migrateOwner counts v1 token rows: each became one user
  try {
    ws.db.transaction(() => {
      wipeWorkspace(ws);
      // Clear the flag so migrateOwner imports; it sets the flag again itself.
      ws.db.prepare("DELETE FROM workspace_meta WHERE key = 'legacy_migrated'").run();
      counts = migrateOwner(up, ws, key, isLegacyOwner); // nested transaction = savepoint
      refuseOrphans(ws, live);
    })();
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw restoreFailed(err);
  }
  return () => ({ format: 'legacy', accounts: q.listAccounts(ws.db).length, users: counts.tokens, templates: countCustomTemplates(ws), skipped: counts.skipped });
}

/** Replace the user's data with a backup (made on any copy of the app). Refuses, changing nothing, when anything is off. */
export function restoreWorkspace(ws: Workspace, file: Buffer, keyHex: string): RestoreResult {
  const hex = keyHex.trim();
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new ValidationError('The key file must contain 64 hex characters.');
  const key = Buffer.from(hex, 'hex');

  const dir = mkdtempSync(join(tmpdir(), 'tm-restore-'));
  let up: Database.Database | undefined;
  try {
    const path = join(dir, 'upload.db');
    writeFileSync(path, file);
    try {
      up = new Database(path, { readonly: true, fileMustExist: true });
      up.pragma('trusted_schema = OFF'); // the file is untrusted: no side-effect functions from its schema
      up.prepare('SELECT COUNT(*) FROM sqlite_master').get();
    } catch {
      throw new ValidationError('This is not a Token Manager backup file.');
    }

    // Users who still exist in IONOS right now: the restore must keep a row for each of them
    const live = users.listUsersHoldingIonosAccess(ws.db);
    let finish: Finish;
    try {
      if (hasTable(up, 'workspace_meta')) finish = restoreFromWorkspaceBackup(ws, up, key, live);
      else if (hasTable(up, 'managed_tokens')) finish = restoreFromLegacyBackup(ws, up, key, live);
      else throw new ValidationError('This is not a Token Manager backup file.');
    } catch (err) {
      if (err instanceof AppError) throw err;
      console.warn('[Restore] Unexpected error while reading or importing a backup:', err);
      // A database that looks like ours but is missing tables or columns (damaged or hand-made)
      throw damaged();
    }

    const result = finish();
    q.insertAuditLog(ws.db, { action: 'workspace.restore', details: { ...result } });
    return result;
  } finally {
    up?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
