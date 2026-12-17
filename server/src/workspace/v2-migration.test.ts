import '../test-setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync } from 'fs';
import { join } from 'path';
import Database from 'better-sqlite3';

const reg = await import('./registry.js');
const { config } = await import('../config.js');
const { deriveWorkspaceKey, encryptWith, decryptWith } = await import('../services/crypto.js');
const u = await import('./users-queries.js');

// Schema v1 exactly as shipped in 2.0.0 (git 74cff56:server/src/workspace/schema.ts)
const V1_SQL = [
  `CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  `CREATE TABLE workspace_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE dcd_accounts (
    id TEXT PRIMARY KEY, label TEXT NOT NULL, contract_number INTEGER NOT NULL UNIQUE, admin_user_id TEXT, token_enc TEXT,
    token_id TEXT, issued_at TEXT, expires_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  `CREATE TABLE managed_tokens (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES dcd_accounts(id), name TEXT NOT NULL, description TEXT,
    ionos_token_id TEXT, ionos_user_id TEXT NOT NULL, ionos_group_id TEXT NOT NULL, sub_user_email TEXT NOT NULL,
    sub_user_password_enc TEXT NOT NULL, permissions TEXT NOT NULL, shared_resources TEXT NOT NULL DEFAULT '[]', template_id TEXT,
    ttl_seconds INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), expires_at TEXT NOT NULL,
    last_regenerated_at TEXT, cleaned_up_at TEXT, status TEXT NOT NULL DEFAULT 'active', cleanup_on_delete INTEGER NOT NULL DEFAULT 1)`,
  `CREATE INDEX idx_tokens_account ON managed_tokens(account_id, status)`,
  `CREATE INDEX idx_tokens_expires ON managed_tokens(expires_at)`,
  `CREATE TABLE permission_templates (
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, description TEXT, permissions TEXT NOT NULL,
    shared_resource_types TEXT NOT NULL DEFAULT '[]', is_builtin INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  `CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT, action TEXT NOT NULL, entity_type TEXT, entity_id TEXT, details TEXT,
    success INTEGER NOT NULL DEFAULT 1, error_message TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
  `CREATE INDEX idx_audit_created ON audit_log(created_at)`,
  `CREATE INDEX idx_audit_action ON audit_log(action)`,
];

const EMAIL = 'v1owner@ionos.com';
const id = reg.workspaceIdFor(EMAIL);
const dir = join(reg.workspacesRoot(), id);
const key = deriveWorkspaceKey(config.getEncryptionKey(), id);
const FUTURE = '2027-12-01 10:00:00';
const PAST = '2026-01-01 10:00:00';
const SHARES = JSON.stringify([
  { resourceId: 'dc-1', type: 'datacenter', name: 'DC one', editPrivilege: false, sharePrivilege: false },
  { resourceId: 'dc-2', type: 'datacenter', name: 'DC two', editPrivilege: false, sharePrivilege: false },
  { resourceId: 'dc-3', type: 'datacenter', name: 'DC three', editPrivilege: false, sharePrivilege: false },
]);

/** Build a v1 workspace file on disk, as the 2.0.0 app left it. */
function buildV1(): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new Database(join(dir, 'workspace.db'));
  db.pragma('journal_mode = WAL');
  for (const sql of V1_SQL) db.exec(sql);
  db.prepare('INSERT INTO schema_version (version) VALUES (1)').run();
  db.prepare("INSERT INTO workspace_meta (key, value) VALUES ('owner_email', ?)").run(EMAIL);
  db.prepare("INSERT INTO dcd_accounts (id, label, contract_number, token_enc) VALUES ('acc', 'Main', 31000000, ?)").run(encryptWith(key, 'admin-jwt'));
  const ins = db.prepare(`INSERT INTO managed_tokens (id, account_id, name, description, ionos_token_id, ionos_user_id, ionos_group_id,
      sub_user_email, sub_user_password_enc, permissions, shared_resources, template_id, ttl_seconds, created_at, expires_at,
      last_regenerated_at, cleaned_up_at, status, cleanup_on_delete)
    VALUES (@id, 'acc', @name, @description, @kid, @uid, @gid, @email, @pw, @perms, @shares, @tpl, 3600, '2026-06-01 08:00:00', @exp,
      @regen, @cleaned, @status, @cleanup)`);
  const row = (o: Record<string, unknown>) => ins.run({
    description: null, kid: `kid-${o.id}`, uid: `u-${o.id}`, gid: `g-${o.id}`, email: `tkn-${o.id}@c31000000.tokenmanager.internal`,
    pw: encryptWith(key, `pw-${o.id}`), perms: '{"createK8sCluster":true}', shares: '[]', tpl: null, exp: FUTURE,
    regen: null, cleaned: null, status: 'active', cleanup: 1, name: String(o.id), ...o,
  });
  row({ id: 'a-active', regen: '2026-09-01 09:00:00' });
  row({ id: 'b-imported', kid: null, name: 'imported-app', description: 'Imported by hand. S3 key AKIA… exists.', perms: '{}', shares: SHARES, cleanup: 0, email: 'someone@example.com' });
  row({ id: 'c-revoked-on', status: 'revoked' });
  row({ id: 'd-revoked-off', status: 'revoked', cleanup: 0 });
  row({ id: 'e-cleaned', status: 'expired', exp: PAST, cleaned: '2026-02-01 00:00:00' });
  row({ id: 'f-expired', status: 'expired', exp: PAST });
  db.prepare("INSERT INTO permission_templates (id, name, permissions, is_builtin) VALUES ('bt', 'S3 Only', '{}', 1)").run();
  db.prepare("INSERT INTO permission_templates (id, name, permissions, is_builtin) VALUES ('ct', 'My custom', '{\"s3Privilege\":true}', 0)").run();
  db.close();
}

buildV1();
const ws = reg.openWorkspace(EMAIL);
const db = ws.db;
const cred = (userId: string) => u.listCredentials(db, userId);

test('(a) active, cleanup on: user active, delete_in_ionos, auto_cleanup 1, origin migrated, one active token credential', () => {
  const user = u.getUser(db, 'a-active')!;
  assert.equal(user.status, 'active');
  assert.equal(user.delete_mode, 'delete_in_ionos');
  assert.equal(user.auto_cleanup, 1);
  assert.equal(user.origin, 'migrated');
  assert.equal(user.account_id, 'acc');
  assert.equal(user.ionos_user_id, 'u-a-active');
  assert.equal(user.ionos_group_id, 'g-a-active');
  assert.equal(user.email, 'tkn-a-active@c31000000.tokenmanager.internal');
  assert.equal(user.permissions, '{"createK8sCluster":true}');
  assert.equal(user.created_at, '2026-06-01 08:00:00');
  const c = cred('a-active');
  assert.equal(c.length, 1);
  assert.equal(c[0].kind, 'dcd_token');
  assert.equal(c[0].status, 'active');
  assert.equal(c[0].ionos_ref, 'kid-a-active');
  assert.equal(c[0].expires_at, FUTURE);
  assert.equal(c[0].ttl_seconds, 3600);
  assert.equal(c[0].created_at, '2026-09-01 09:00:00'); // the current kid was made at the last regenerate
});

test('(b) hand-imported, cleanup off: keep_in_ionos, auto_cleanup 0, shares and description kept, password decryptable', () => {
  const user = u.getUser(db, 'b-imported')!;
  assert.equal(user.status, 'active');
  assert.equal(user.delete_mode, 'keep_in_ionos');
  assert.equal(user.auto_cleanup, 0);
  assert.equal(user.permissions, '{}');
  assert.deepEqual(JSON.parse(user.shared_resources), JSON.parse(SHARES));
  assert.equal(user.description, 'Imported by hand. S3 key AKIA… exists.');
  assert.equal(user.email, 'someone@example.com');
  assert.equal(decryptWith(ws.key, user.password_enc!), 'pw-b-imported');
  assert.equal(cred('b-imported').length, 0, 'no IONOS token id: no credential');
});

test('(c) revoked with cleanup on: user deleted', () => {
  assert.equal(u.getUser(db, 'c-revoked-on')!.status, 'deleted');
  assert.equal(cred('c-revoked-on')[0].status, 'revoked');
});

test('(d) revoked with cleanup off: user active, credential revoked', () => {
  assert.equal(u.getUser(db, 'd-revoked-off')!.status, 'active');
  assert.equal(cred('d-revoked-off')[0].status, 'revoked');
});

test('(e) cleaned up: user deleted at the cleanup time', () => {
  const user = u.getUser(db, 'e-cleaned')!;
  assert.equal(user.status, 'deleted');
  assert.equal(user.deleted_at, '2026-02-01 00:00:00');
});

test('(f) expired: user active, credential expired', () => {
  assert.equal(u.getUser(db, 'f-expired')!.status, 'active');
  assert.equal(cred('f-expired')[0].status, 'expired');
});

test('every password survives the migration', () => {
  for (const row of db.prepare('SELECT id, password_enc FROM managed_users').all() as Array<{ id: string; password_enc: string }>) {
    assert.equal(decryptWith(ws.key, row.password_enc), `pw-${row.id}`);
  }
  assert.equal((db.prepare('SELECT COUNT(*) AS c FROM managed_users').get() as { c: number }).c, 6);
});

test('(g) managed_tokens gone, built-in templates gone, custom template kept', () => {
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'managed_tokens'").get(), undefined);
  const tpls = db.prepare('SELECT id FROM permission_templates ORDER BY id').all() as Array<{ id: string }>;
  assert.deepEqual(tpls.map((t) => t.id), ['ct']);
  assert.equal((db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v, 2);
});

test('(h) the v1 file was copied before migrating, and the copy still holds the v1 data', () => {
  const backups = readdirSync(dir).filter((f) => /^workspace\.db\.pre-v2-\d+$/.test(f));
  assert.equal(backups.length, 1);
  const copy = new Database(join(dir, backups[0]), { readonly: true });
  assert.equal((copy.prepare('SELECT COUNT(*) AS c FROM managed_tokens').get() as { c: number }).c, 6);
  copy.close();
});

test('(i) opening a v2 workspace again changes nothing', () => {
  const dump = (d: Database.Database) => JSON.stringify([
    d.prepare('SELECT * FROM managed_users ORDER BY id').all(),
    d.prepare('SELECT * FROM user_credentials ORDER BY id').all(),
    d.prepare('SELECT * FROM permission_templates ORDER BY id').all(),
  ]);
  const before = dump(db);
  const files = readdirSync(dir).filter((f) => f.includes('pre-v2')).length;
  reg.closeAllWorkspaces();
  const again = reg.openWorkspace(EMAIL);
  assert.equal(dump(again.db), before);
  assert.equal(readdirSync(dir).filter((f) => f.includes('pre-v2')).length, files);
});

test('a fresh workspace gets v2 tables, no built-in templates and no backup file', () => {
  const fresh = reg.openWorkspace('fresh-v2@ionos.com');
  assert.ok(fresh.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'managed_users'").get());
  assert.equal((fresh.db.prepare('SELECT COUNT(*) AS c FROM permission_templates').get() as { c: number }).c, 0);
  assert.equal(readdirSync(join(reg.workspacesRoot(), fresh.id)).filter((f) => f.includes('pre-v2')).length, 0);
});

test('a conversion that fails changes nothing: the file stays v1 with all its tokens', () => {
  const email = 'broken-v1@ionos.com';
  const bdir = join(reg.workspacesRoot(), reg.workspaceIdFor(email));
  mkdirSync(bdir, { recursive: true, mode: 0o700 });
  const raw = new Database(join(bdir, 'workspace.db'));
  raw.pragma('foreign_keys = OFF');
  for (const sql of V1_SQL) raw.exec(sql);
  raw.prepare('INSERT INTO schema_version (version) VALUES (1)').run();
  raw.prepare("INSERT INTO workspace_meta (key, value) VALUES ('owner_email', ?)").run(email);
  // A token whose account row is missing: the v2 foreign key refuses it, so the whole conversion must roll back
  raw.prepare(`INSERT INTO managed_tokens (id, account_id, name, ionos_user_id, ionos_group_id, sub_user_email, sub_user_password_enc,
    permissions, ttl_seconds, expires_at) VALUES ('t', 'no-such-account', 'n', 'u', 'g', 'e', 'p', '{}', 60, ?)`).run(FUTURE);
  raw.close();

  assert.throws(() => reg.openWorkspace(email), /FOREIGN KEY/);
  const after = new Database(join(bdir, 'workspace.db'), { readonly: true });
  assert.equal((after.prepare('SELECT COUNT(*) AS c FROM managed_tokens').get() as { c: number }).c, 1);
  assert.equal((after.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v, 1);
  assert.equal(after.prepare("SELECT 1 FROM sqlite_master WHERE name = 'managed_users'").get(), undefined);
  after.close();
});

// ── user queries ──

test('user queries: list filters, credentials, stats, expiry, access holders', () => {
  const w = reg.openWorkspace('uq@ionos.com');
  const d = w.db;
  d.prepare("INSERT INTO dcd_accounts (id, label, contract_number) VALUES ('A', 'A', 1), ('B', 'B', 2)").run();
  const base = {
    description: null, ionos_group_id: 'g', password_enc: null, permissions: '{}', shared_resources: '[]', preset_id: null,
    origin: 'created' as const, delete_mode: 'delete_in_ionos' as const, auto_cleanup: 1, status: 'active' as const,
  };
  u.insertUser(d, { ...base, id: 'u1', account_id: 'A', name: 'billing-prod', ionos_user_id: 'i1', email: 'tkn-1@c1.tokenmanager.internal' });
  u.insertUser(d, { ...base, id: 'u2', account_id: 'A', name: 'shop-dev', ionos_user_id: 'i2', email: 'tkn-2@c1.tokenmanager.internal' });
  u.insertUser(d, { ...base, id: 'u3', account_id: 'A', name: 'gone', ionos_user_id: 'i3', email: 'x', status: 'deleted' });
  u.insertUser(d, { ...base, id: 'u4', account_id: 'B', name: 'other', ionos_user_id: 'i4', email: 'y' });

  const inDays = (n: number) => new Date(Date.now() + n * 86400_000).toISOString();
  u.insertCredential(d, { id: 'c1', user_id: 'u1', kind: 'dcd_token', label: 'prod', ionos_ref: 'k1', ttl_seconds: 100, expires_at: inDays(5), status: 'active' });
  u.insertCredential(d, { id: 'c2', user_id: 'u1', kind: 'dcd_token', label: '', ionos_ref: 'k2', ttl_seconds: 100, expires_at: inDays(20), status: 'active' });
  u.insertCredential(d, { id: 'c3', user_id: 'u2', kind: 'dcd_token', label: '', ionos_ref: 'k3', ttl_seconds: 100, expires_at: inDays(200), status: 'active' });
  u.insertCredential(d, { id: 'c4', user_id: 'u2', kind: 's3_key', label: '', ionos_ref: 'AK1', ttl_seconds: null, expires_at: null, status: 'active' });
  u.insertCredential(d, { id: 'c5', user_id: 'u2', kind: 's3_key', label: '', ionos_ref: 'AK2', ttl_seconds: null, expires_at: null, status: 'paused' });
  u.insertCredential(d, { id: 'c6', user_id: 'u4', kind: 'dcd_token', label: '', ionos_ref: 'k6', ttl_seconds: 100, expires_at: inDays(-1), status: 'active' });

  assert.deepEqual(u.listUsers(d, { accountId: 'A' }).map((x) => x.id).sort(), ['u1', 'u2', 'u3']);
  assert.deepEqual(u.listUsers(d, { accountId: 'A', status: 'active' }).map((x) => x.id).sort(), ['u1', 'u2']);
  assert.deepEqual(u.listUsers(d, { accountId: 'A', search: 'billing' }).map((x) => x.id), ['u1']);
  assert.deepEqual(u.listUsers(d, { accountId: 'A', expiringDays: 30 }).map((x) => x.id), ['u1']);

  assert.equal(u.updateUser(d, 'u2', { sync_state: '[{"kind":"rights"}]', last_sync_at: '2026-12-17 10:00:00', name: 'shop-dev2' }), true);
  assert.equal(u.getUser(d, 'u2')!.name, 'shop-dev2');
  assert.deepEqual(u.listUsers(d, { accountId: 'A', drift: true }).map((x) => x.id), ['u2']);

  assert.deepEqual(u.listCredentials(d, 'u1').map((c) => c.id).sort(), ['c1', 'c2']);
  assert.deepEqual(u.getUserStats(d, 'A'), { users: 2, tokensActive: 3, tokensExpiring30: 2, tokensExpiring7: 1, s3Active: 1, s3Paused: 1, drift: 1 });

  assert.equal(u.markExpiredCredentials(d, 'A'), 0);
  assert.equal(u.markExpiredCredentials(d), 1);
  assert.equal(u.getCredential(d, 'c6')!.status, 'expired');

  assert.equal(u.setCredentialStatus(d, 'c1', 'revoked'), true);
  const c1 = u.getCredential(d, 'c1')!;
  assert.equal(c1.status, 'revoked');
  assert.ok(c1.revoked_at);

  assert.equal(u.countUsersHoldingIonosAccess(d, 'A'), 2);
  assert.deepEqual(u.listUsersHoldingIonosAccess(d).map((x) => x.id).sort(), ['u1', 'u2', 'u4']);
});

test('migration clears preset_id that pointed at a deleted built-in template, keeps custom ones', () => {
  const email = 'preset-v1@ionos.com';
  const pdir = join(reg.workspacesRoot(), reg.workspaceIdFor(email));
  mkdirSync(pdir, { recursive: true, mode: 0o700 });
  const raw = new Database(join(pdir, 'workspace.db'));
  for (const sql of V1_SQL) raw.exec(sql);
  raw.prepare('INSERT INTO schema_version (version) VALUES (1)').run();
  raw.prepare("INSERT INTO workspace_meta (key, value) VALUES ('owner_email', ?)").run(email);
  raw.prepare("INSERT INTO dcd_accounts (id, label, contract_number) VALUES ('acc', 'Main', 32000000)").run();
  raw.prepare("INSERT INTO permission_templates (id, name, permissions, is_builtin) VALUES ('bt', 'S3 Only', '{}', 1)").run();
  raw.prepare("INSERT INTO permission_templates (id, name, permissions, is_builtin) VALUES ('ct', 'My custom', '{}', 0)").run();
  const ins = raw.prepare(`INSERT INTO managed_tokens (id, account_id, name, ionos_user_id, ionos_group_id, sub_user_email,
    sub_user_password_enc, permissions, template_id, ttl_seconds, expires_at) VALUES (?, 'acc', ?, 'u', 'g', ?, 'p', '{}', ?, 60, ?)`);
  ins.run('t-builtin', 'n1', 'tkn-1@c32000000.tokenmanager.internal', 'bt', FUTURE);
  ins.run('t-custom', 'n2', 'tkn-2@c32000000.tokenmanager.internal', 'ct', FUTURE);
  ins.run('t-none', 'n3', 'tkn-3@c32000000.tokenmanager.internal', null, FUTURE);
  raw.close();

  const w = reg.openWorkspace(email);
  assert.equal(u.getUser(w.db, 't-builtin')!.preset_id, null);
  assert.equal(u.getUser(w.db, 't-custom')!.preset_id, 'ct');
  assert.equal(u.getUser(w.db, 't-none')!.preset_id, null);
  assert.equal(w.db.prepare("SELECT 1 FROM permission_templates WHERE id = 'bt'").get(), undefined);
});
