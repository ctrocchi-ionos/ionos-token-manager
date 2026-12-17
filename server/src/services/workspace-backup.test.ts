import '../test-setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Database from 'better-sqlite3';
import { addTestAccount, buildLegacyDb, buildSingleUserDb, LEGACY_SOLO_ADMIN, V1_WORKSPACE_SQL } from '../test-helpers.js';

const { openWorkspace } = await import('../workspace/registry.js');
const q = await import('../workspace/queries.js');
const users = await import('../workspace/users-queries.js');
const { encryptWith, decryptWith } = await import('./crypto.js');
const { getAccountAdminToken } = await import('./dcd-accounts.js');
const { snapshotWorkspace, restoreWorkspace } = await import('./workspace-backup.js');

const alice = openWorkspace('alice@ionos.com');
const aliceAcc = addTestAccount(alice, 4000);
const adminBefore = getAccountAdminToken(alice, aliceAcc);
users.insertUser(alice.db, {
  id: 'tok-1', account_id: aliceAcc, name: 'ci', description: null, ionos_user_id: 'u', ionos_group_id: 'g',
  email: 'tkn-x@c4000.tokenmanager.internal', password_enc: encryptWith(alice.key, 'pw-1'), permissions: '{}', shared_resources: '[]',
  preset_id: null, origin: 'created', delete_mode: 'delete_in_ionos', auto_cleanup: 1, status: 'active',
});
users.insertCredential(alice.db, {
  id: 'cred-1', user_id: 'tok-1', kind: 'dcd_token', label: 'prod', ionos_ref: 'kid-1', ttl_seconds: 3600,
  expires_at: '2027-12-01 10:00:00', status: 'active',
});
// Adopted without a password: password_enc stays null through a backup
users.insertUser(alice.db, {
  id: 'adp-1', account_id: aliceAcc, name: 'adopted', description: null, ionos_user_id: 'u-adp', ionos_group_id: 'g-adp',
  email: 'someone@example.com', password_enc: null, permissions: '{}', shared_resources: '[]',
  preset_id: null, origin: 'adopted', delete_mode: 'keep_in_ionos', auto_cleanup: 0, status: 'active',
});

/** A user row for tests that only need "some live user". */
function addUser(ws: typeof alice, id: string, accountId: string, name = id): void {
  users.insertUser(ws.db, {
    id, account_id: accountId, name, description: null, ionos_user_id: `u-${id}`, ionos_group_id: `g-${id}`,
    email: `tkn-${id}@c4000.tokenmanager.internal`, password_enc: encryptWith(ws.key, `pw-${id}`), permissions: '{}', shared_resources: '[]',
    preset_id: null, origin: 'created', delete_mode: 'delete_in_ionos', auto_cleanup: 1, status: 'active',
  });
}

/** A backup as if made on another copy of the app: same user, different master key (so a different "my key"). */
async function backupFromAnotherCopy(): Promise<{ file: Buffer; keyHex: string }> {
  const { dir, file } = await snapshotWorkspace(alice);
  const foreign = randomBytes(32);
  const db = new Database(file);
  for (const r of db.prepare('SELECT id, token_enc FROM dcd_accounts WHERE token_enc IS NOT NULL').all() as Array<{ id: string; token_enc: string }>) {
    db.prepare('UPDATE dcd_accounts SET token_enc = ? WHERE id = ?').run(encryptWith(foreign, decryptWith(alice.key, r.token_enc)), r.id);
  }
  for (const r of db.prepare('SELECT id, password_enc AS p FROM managed_users WHERE password_enc IS NOT NULL').all() as Array<{ id: string; p: string }>) {
    db.prepare('UPDATE managed_users SET password_enc = ? WHERE id = ?').run(encryptWith(foreign, decryptWith(alice.key, r.p)), r.id);
  }
  db.close();
  const bytes = readFileSync(file);
  rmSync(dir, { recursive: true, force: true });
  return { file: bytes, keyHex: foreign.toString('hex') };
}

test('a v2 backup made on another copy of the app round-trips, replacing current data', async () => {
  const b = await backupFromAnotherCopy();
  const usersBefore = alice.db.prepare('SELECT * FROM managed_users ORDER BY id').all();
  const credsBefore = alice.db.prepare('SELECT * FROM user_credentials ORDER BY id').all();
  users.updateUser(alice.db, 'tok-1', { name: 'renamed' }); // changes made after the backup...
  users.setCredentialStatus(alice.db, 'cred-1', 'revoked');
  q.insertPermissionTemplate(alice.db, { name: 'after-backup', permissions: {} });

  const r = restoreWorkspace(alice, b.file, b.keyHex);
  assert.deepEqual(r, { format: 'workspace', accounts: 1, users: 2, templates: 0, skipped: 0 });
  assert.equal(users.getUser(alice.db, 'tok-1')!.name, 'ci'); // ...are gone
  assert.equal(users.getCredential(alice.db, 'cred-1')!.status, 'active');
  assert.equal(q.templateExistsByName(alice.db, 'after-backup'), false);
  assert.equal(getAccountAdminToken(alice, aliceAcc), adminBefore); // secrets readable with this app's key
  assert.equal(decryptWith(alice.key, users.getUser(alice.db, 'tok-1')!.password_enc!), 'pw-1');
  assert.equal(users.getUser(alice.db, 'adp-1')!.password_enc, null);
  // Every other column comes back exactly as it was (the password differs only by its random IV)
  const strip = (rows: unknown[]) => (rows as Array<Record<string, unknown>>).map(({ password_enc: _p, ...rest }) => rest);
  assert.deepEqual(strip(alice.db.prepare('SELECT * FROM managed_users ORDER BY id').all()), strip(usersBefore));
  assert.deepEqual(alice.db.prepare('SELECT * FROM user_credentials ORDER BY id').all(), credsBefore);
  assert.equal(q.listAuditLog(alice.db, { action: 'workspace.restore' }).total, 1);
});

test('a wrong key is refused and nothing changes', async () => {
  const b = await backupFromAnotherCopy();
  q.insertPermissionTemplate(alice.db, { name: 'keep-me', permissions: {} });
  assert.throws(() => restoreWorkspace(alice, b.file, randomBytes(32).toString('hex')), /does not match/);
  assert.ok(q.templateExistsByName(alice.db, 'keep-me'));
});

test("another user's backup is refused", async () => {
  const bob = openWorkspace('bob@ionos.com');
  addTestAccount(bob, 5000);
  const { dir, file } = await snapshotWorkspace(bob);
  assert.throws(() => restoreWorkspace(alice, readFileSync(file), bob.key.toString('hex')), (e: any) => e.code === 'FORBIDDEN');
  rmSync(dir, { recursive: true, force: true });
  assert.ok(q.getAccount(alice.db, aliceAcc));
});

test('garbage files and malformed keys are refused', () => {
  assert.throws(() => restoreWorkspace(alice, Buffer.from('hello'), 'a'.repeat(64)), /not a Token Manager backup/);
  assert.throws(() => restoreWorkspace(alice, Buffer.from('hello'), 'not-hex'), /64 hex/);
});

test('an old whole-app backup restores only my own rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-'));
  const path = join(dir, 'old.db');
  const legacyKey = randomBytes(32);
  buildLegacyDb(path, legacyKey);
  // Every pre-upgrade user has this flag; the restore must still import (it clears and re-sets the flag)
  alice.db.prepare("INSERT OR REPLACE INTO workspace_meta (key, value) VALUES ('legacy_migrated', 'then')").run();
  // Alice's users still exist in IONOS and are not in the old backup: refused until they are deleted
  assert.throws(() => restoreWorkspace(alice, readFileSync(path), legacyKey.toString('hex')),
    (e: any) => e.code === 'RESTORE_WOULD_ORPHAN' && e.statusCode === 409);
  assert.equal(users.getUser(alice.db, 'tok-1')!.status, 'active'); // nothing changed
  for (const u of users.listUsersHoldingIonosAccess(alice.db)) users.updateUser(alice.db, u.id, { status: 'deleted' });
  const r = restoreWorkspace(alice, readFileSync(path), legacyKey.toString('hex'));
  assert.equal(r.format, 'legacy');
  assert.ok(alice.db.prepare("SELECT 1 FROM workspace_meta WHERE key = 'legacy_migrated'").get()); // set again afterwards
  assert.equal(r.users, 2); // a1, a2 (x1 skipped: unknown contract)
  assert.equal(r.skipped, 1);
  assert.equal(decryptWith(alice.key, users.getUser(alice.db, 'a1')!.password_enc!), 'pw-a1');
  assert.equal(users.listCredentials(alice.db, 'a1')[0].kind, 'dcd_token');
  assert.equal(users.getUser(alice.db, 'b1'), undefined); // bob's row stays out
  assert.equal(users.getUser(alice.db, 'tok-1'), undefined); // replaced, not merged

  const carol = openWorkspace('carol@ionos.com');
  assert.throws(() => restoreWorkspace(carol, readFileSync(path), legacyKey.toString('hex')), /no data for your account/);
  rmSync(dir, { recursive: true, force: true });
});

test('a workspace-format restore keeps the legacy_migrated flag, so a redeploy never re-runs the migration', async () => {
  alice.db.prepare("INSERT OR REPLACE INTO workspace_meta (key, value) VALUES ('legacy_migrated', 'then')").run();
  const b = await backupFromAnotherCopy();
  restoreWorkspace(alice, b.file, b.keyHex);
  assert.ok(alice.db.prepare("SELECT 1 FROM workspace_meta WHERE key = 'legacy_migrated'").get());
});

test('a backup from a newer app version is refused and nothing changes', async () => {
  const b = await backupFromAnotherCopy();
  const dir = mkdtempSync(join(tmpdir(), 'newer-'));
  const path = join(dir, 'newer.db');
  writeFileSync(path, b.file);
  const db = new Database(path);
  db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(999);
  db.close();
  q.insertPermissionTemplate(alice.db, { name: 'still-here', permissions: {} });
  assert.throws(() => restoreWorkspace(alice, readFileSync(path), b.keyHex), /newer version/);
  assert.ok(q.templateExistsByName(alice.db, 'still-here'));
  rmSync(dir, { recursive: true, force: true });
});

test('a failed restore rolls back completely', async () => {
  addUser(alice, 'tok-rb', addTestAccount(alice, 4100));
  const b = await backupFromAnotherCopy();
  const dir = mkdtempSync(join(tmpdir(), 'broken-'));
  const path = join(dir, 'broken.db');
  writeFileSync(path, b.file);
  const db = new Database(path);
  db.prepare("UPDATE managed_users SET password_enc = 'garbage' WHERE id = 'tok-rb'").run();
  db.close();
  q.insertPermissionTemplate(alice.db, { name: 'survivor', permissions: {} });
  assert.throws(() => restoreWorkspace(alice, readFileSync(path), b.keyHex), /could not be restored; nothing was changed/);
  assert.ok(q.templateExistsByName(alice.db, 'survivor'));
  assert.ok(users.getUser(alice.db, 'tok-rb'));
  rmSync(dir, { recursive: true, force: true });
});

test('a database that only looks like a backup is refused cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fake-'));
  const path = join(dir, 'fake.db');
  const db = new Database(path);
  db.exec("CREATE TABLE workspace_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO workspace_meta VALUES ('owner_email', 'alice@ionos.com')");
  db.close();
  const warn = console.warn;
  console.warn = () => {}; // the unexpected-error warning is expected here
  try {
    assert.throws(() => restoreWorkspace(alice, readFileSync(path), 'a'.repeat(64)), /damaged or is not a Token Manager backup/);
  } finally { console.warn = warn; }
  rmSync(dir, { recursive: true, force: true });
});

test("the backup's owner email is compared after normalising it", async () => {
  const { dir, file } = await snapshotWorkspace(alice);
  const db = new Database(file);
  db.prepare("UPDATE workspace_meta SET value = ' Alice@IONOS.com ' WHERE key = 'owner_email'").run();
  db.close();
  const bytes = readFileSync(file);
  rmSync(dir, { recursive: true, force: true });
  assert.equal(restoreWorkspace(alice, bytes, alice.key.toString('hex')).format, 'workspace');
});

test('a restore that would drop a user who still exists in IONOS is refused, naming users; allowed once deleted', async () => {
  const b = await backupFromAnotherCopy(); // made before 'usr-new' existed
  addUser(alice, 'usr-new', q.listAccounts(alice.db)[0].id, 'newer');
  q.insertPermissionTemplate(alice.db, { name: 'made-after-backup', permissions: {} });
  const auditBefore = q.listAuditLog(alice.db, {}).total;

  assert.throws(() => restoreWorkspace(alice, b.file, b.keyHex), (e: any) =>
    e.code === 'RESTORE_WOULD_ORPHAN' && e.statusCode === 409 && /1 user\(s\)/.test(e.message) && /newer/.test(e.message)
    && !/token/.test(e.message) && e.details.users[0].id === 'usr-new');
  assert.equal(users.getUser(alice.db, 'usr-new')!.status, 'active'); // nothing changed
  assert.ok(q.templateExistsByName(alice.db, 'made-after-backup'));
  assert.equal(q.listAuditLog(alice.db, {}).total, auditBefore);

  users.updateUser(alice.db, 'usr-new', { status: 'deleted' });
  assert.equal(restoreWorkspace(alice, b.file, b.keyHex).format, 'workspace');
  assert.equal(users.getUser(alice.db, 'usr-new'), undefined);
});

test('a backup whose dcd_accounts is a VIEW is refused cleanly and nothing changes', async () => {
  const { dir, file } = await snapshotWorkspace(alice);
  const db = new Database(file);
  db.exec('ALTER TABLE dcd_accounts RENAME TO real_accounts; CREATE VIEW dcd_accounts AS SELECT * FROM real_accounts;');
  db.close();
  const bytes = readFileSync(file);
  rmSync(dir, { recursive: true, force: true });
  q.insertPermissionTemplate(alice.db, { name: 'view-survivor', permissions: {} });
  assert.throws(() => restoreWorkspace(alice, bytes, alice.key.toString('hex')),
    (e: any) => e.statusCode === 400 && /damaged or is not a Token Manager backup/.test(e.message));
  assert.ok(q.templateExistsByName(alice.db, 'view-survivor'));
});

test('an old single-user backup (no owners) restores for LEGACY_OWNER_EMAIL, with its admin token and audit history', () => {
  const dir = mkdtempSync(join(tmpdir(), 'solo-'));
  const path = join(dir, 'solo.db');
  const legacyKey = randomBytes(32);
  buildSingleUserDb(path, legacyKey);
  const solo = openWorkspace('solo@ionos.com');
  try {
    // Without LEGACY_OWNER_EMAIL nobody owns these rows: refused, and the message says what to do
    assert.throws(() => restoreWorkspace(solo, readFileSync(path), legacyKey.toString('hex')),
      (e: any) => e.code === 'FORBIDDEN' && /LEGACY_OWNER_EMAIL/.test(e.message));

    process.env.LEGACY_OWNER_EMAIL = ' Solo@IONOS.com ';
    const r = restoreWorkspace(solo, readFileSync(path), legacyKey.toString('hex'));
    assert.equal(r.format, 'legacy');
    assert.equal(r.users, 1);
    assert.equal(users.getUser(solo.db, 'o1')!.origin, 'migrated');
    const acc = q.getAccountByContract(solo.db, 10000001)!;
    assert.equal(getAccountAdminToken(solo, acc.id), LEGACY_SOLO_ADMIN);
    assert.equal(q.listAuditLog(solo.db, { action: 'token.create.single-user-era' }).total, 1);

    // Someone else still gets nothing from it
    const other = openWorkspace('not-the-owner@ionos.com');
    assert.throws(() => restoreWorkspace(other, readFileSync(path), legacyKey.toString('hex')), (e: any) => e.code === 'FORBIDDEN');
  } finally {
    delete process.env.LEGACY_OWNER_EMAIL;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an old backup holding only an admin token is still checked against the key before anything is replaced', () => {
  const dir = mkdtempSync(join(tmpdir(), 'admin-only-'));
  const path = join(dir, 'admin-only.db');
  const legacyKey = randomBytes(32);
  buildSingleUserDb(path, legacyKey);
  const db = new Database(path);
  db.exec('DELETE FROM managed_tokens');
  db.close();
  const solo = openWorkspace('solo2@ionos.com');
  q.insertPermissionTemplate(solo.db, { name: 'solo2-keep', permissions: {} });
  process.env.LEGACY_OWNER_EMAIL = 'solo2@ionos.com';
  try {
    assert.throws(() => restoreWorkspace(solo, readFileSync(path), randomBytes(32).toString('hex')), /does not match/);
    assert.ok(q.templateExistsByName(solo.db, 'solo2-keep'));
  } finally {
    delete process.env.LEGACY_OWNER_EMAIL;
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * A backup made by the 2.0.0 app (workspace schema v1), secrets encrypted with `key`. One account (contract 4200),
 * three tokens and two templates: built-in 'bt' and custom 'ct-v1'.
 */
function buildV1Backup(owner: string, key: Buffer): Buffer {
  const dir = mkdtempSync(join(tmpdir(), 'v1-backup-'));
  const path = join(dir, 'workspace.db');
  const db = new Database(path);
  for (const sql of V1_WORKSPACE_SQL) db.exec(sql);
  db.prepare('INSERT INTO schema_version (version) VALUES (1)').run();
  db.prepare("INSERT INTO workspace_meta (key, value) VALUES ('owner_email', ?), ('legacy_migrated', 'then')").run(owner);
  db.prepare("INSERT INTO dcd_accounts (id, label, contract_number, token_enc) VALUES ('v1-acc', 'Main', 4200, ?)").run(encryptWith(key, 'admin-jwt'));
  const ins = db.prepare(`INSERT INTO managed_tokens (id, account_id, name, ionos_token_id, ionos_user_id, ionos_group_id, sub_user_email,
      sub_user_password_enc, permissions, template_id, ttl_seconds, expires_at, status, cleanup_on_delete)
    VALUES (?, 'v1-acc', ?, ?, ?, ?, ?, ?, '{}', ?, 3600, '2027-12-01 10:00:00', ?, ?)`);
  ins.run('v1-a', 'app-a', 'kid-a', 'u-a', 'g-a', 'tkn-a@c4200.tokenmanager.internal', encryptWith(key, 'pw-v1-a'), 'bt', 'active', 1);
  ins.run('v1-b', 'imported', null, 'u-b', 'g-b', 'someone@example.com', encryptWith(key, 'pw-v1-b'), 'ct-v1', 'active', 0);
  ins.run('v1-c', 'gone', 'kid-c', 'u-c', 'g-c', 'tkn-c@c4200.tokenmanager.internal', encryptWith(key, 'pw-v1-c'), null, 'revoked', 1);
  db.prepare("INSERT INTO permission_templates (id, name, permissions, is_builtin) VALUES ('bt', 'S3 Only', '{}', 1), ('ct-v1', 'Mine', '{}', 0)").run();
  db.prepare("INSERT INTO audit_log (action) VALUES ('token.create')").run();
  db.close();
  const bytes = readFileSync(path);
  rmSync(dir, { recursive: true, force: true });
  return bytes;
}

test('a v1 backup restores as users and credentials, with passwords readable by this app', () => {
  const carl = openWorkspace('carl@ionos.com');
  const key = randomBytes(32);
  const file = buildV1Backup('carl@ionos.com', key);
  assert.throws(() => restoreWorkspace(carl, file, randomBytes(32).toString('hex')), /does not match/);

  const r = restoreWorkspace(carl, file, key.toString('hex'));
  assert.deepEqual(r, { format: 'workspace', accounts: 1, users: 3, templates: 1, skipped: 0 });
  for (const id of ['v1-a', 'v1-b', 'v1-c']) assert.equal(decryptWith(carl.key, users.getUser(carl.db, id)!.password_enc!), `pw-${id}`);

  const a = users.getUser(carl.db, 'v1-a')!;
  assert.equal(a.status, 'active');
  assert.equal(a.origin, 'migrated');
  assert.equal(a.delete_mode, 'delete_in_ionos');
  assert.equal(a.preset_id, null); // pointed at a built-in template, which v2 no longer has
  const [cred] = users.listCredentials(carl.db, 'v1-a');
  assert.equal(cred.kind, 'dcd_token');
  assert.equal(cred.ionos_ref, 'kid-a');
  assert.equal(cred.status, 'active');

  const b = users.getUser(carl.db, 'v1-b')!;
  assert.equal(b.delete_mode, 'keep_in_ionos');
  assert.equal(b.auto_cleanup, 0);
  assert.equal(b.preset_id, 'ct-v1'); // custom template kept, and the link to it
  assert.equal(users.listCredentials(carl.db, 'v1-b').length, 0);
  assert.equal(users.getUser(carl.db, 'v1-c')!.status, 'deleted');

  assert.ok(q.getPermissionTemplateById(carl.db, 'ct-v1'));
  assert.equal(q.getPermissionTemplateById(carl.db, 'bt'), undefined);
  assert.equal(q.listAuditLog(carl.db, { action: 'token.create' }).total, 1);
  const acc = q.getAccountByContract(carl.db, 4200)!;
  assert.equal(getAccountAdminToken(carl, acc.id), 'admin-jwt');
});

test('a v1 backup is refused when it would orphan a live user', () => {
  const dora = openWorkspace('dora@ionos.com');
  addUser(dora, 'dora-live', addTestAccount(dora, 4300), 'still-live');
  const key = randomBytes(32);
  assert.throws(() => restoreWorkspace(dora, buildV1Backup('dora@ionos.com', key), key.toString('hex')),
    (e: any) => e.code === 'RESTORE_WOULD_ORPHAN' && /1 user\(s\)/.test(e.message) && /still-live/.test(e.message));
  assert.equal(users.getUser(dora.db, 'v1-a'), undefined); // nothing changed
  assert.ok(users.getUser(dora.db, 'dora-live'));
});
