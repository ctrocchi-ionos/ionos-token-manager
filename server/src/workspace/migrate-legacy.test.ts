import '../test-setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, rmSync } from 'fs';
import { join } from 'path';
import Database from 'better-sqlite3';
import { buildLegacyDb, LEGACY_ALICE_ADMIN } from '../test-helpers.js';

const { config } = await import('../config.js');
const { migrateLegacyDatabase } = await import('./migrate-legacy.js');
const { openWorkspace, closeAllWorkspaces } = await import('./registry.js');
const q = await import('./queries.js');
const u = await import('./users-queries.js');
const { getAccountAdminToken, toAccountResponse } = await import('../services/dcd-accounts.js');
const { decryptWith } = await import('../services/crypto.js');

const legacyPath = join(config.dataDir, 'tokenmanager.db');
const master = config.getEncryptionKey();
const aliceAdmin = LEGACY_ALICE_ADMIN;
const buildLegacy = (key: Buffer, opts: { ownerless?: boolean } = {}) => buildLegacyDb(legacyPath, key, opts);

function resetData() {
  closeAllWorkspaces();
  for (const f of readdirSync(config.dataDir)) if (f.startsWith('tokenmanager.db')) rmSync(join(config.dataDir, f));
  rmSync(join(config.dataDir, 'workspaces'), { recursive: true, force: true });
}

test('wrong master key: aborts and leaves the legacy file untouched', () => {
  buildLegacy(Buffer.alloc(32, 9)); // encrypted with a different key
  assert.throws(() => migrateLegacyDatabase(), /cannot be decrypted/);
  assert.ok(existsSync(legacyPath));
  assert.ok(!existsSync(join(config.dataDir, 'workspaces')));
  resetData();
});

test('ownerless tokens without LEGACY_OWNER_EMAIL: aborts before writing anything', () => {
  buildLegacy(master, { ownerless: true });
  assert.throws(() => migrateLegacyDatabase(), /LEGACY_OWNER_EMAIL/);
  assert.ok(existsSync(legacyPath));
  assert.ok(!existsSync(join(config.dataDir, 'workspaces')));
  resetData();
});

test('splits owners into private workspaces and re-encrypts secrets', () => {
  buildLegacy(master);
  // a1 used an old built-in template (gone in v2), a2 a custom one (kept); a2 had cleanup off
  const raw = new Database(legacyPath);
  raw.exec(`INSERT INTO permission_templates (id, name, permissions, is_builtin) VALUES ('lb', 'S3 Only', '{}', 1);
    UPDATE managed_tokens SET template_id = 'lb' WHERE id = 'a1';
    UPDATE managed_tokens SET template_id = 'tp1', cleanup_on_delete = 0, ionos_token_id = NULL WHERE id = 'a2';`);
  raw.close();
  const r = migrateLegacyDatabase();
  assert.deepEqual(r, { migrated: true, owners: 2, tokens: 3, skippedTokens: 1 });
  assert.ok(!existsSync(legacyPath));
  assert.ok(readdirSync(config.dataDir).some((f) => f.startsWith('tokenmanager.db.migrated-')));

  const alice = openWorkspace('alice@ionos.com');
  const bob = openWorkspace('bob@ionos.com');

  const main = q.getAccountByContract(alice.db, 10000001)!;
  assert.equal(getAccountAdminToken(alice, main.id), aliceAdmin);
  assert.equal(u.getUser(alice.db, 'a1')!.account_id, main.id);
  assert.equal(decryptWith(alice.key, u.getUser(alice.db, 'a1')!.password_enc!), 'pw-a1');

  // v2 rows: a user plus its DCD token credential, statuses and delete mode from the v1 rules
  const a1 = u.getUser(alice.db, 'a1')!;
  assert.equal(a1.origin, 'migrated');
  assert.equal(a1.status, 'active');
  assert.equal(a1.delete_mode, 'delete_in_ionos');
  assert.equal(a1.auto_cleanup, 1);
  assert.equal(a1.email, 'tkn-a1@c10000001.tokenmanager.internal');
  assert.equal(a1.preset_id, null, 'a built-in template link is dropped');
  const creds = u.listCredentials(alice.db, 'a1');
  assert.equal(creds.length, 1);
  assert.equal(creds[0].kind, 'dcd_token');
  assert.equal(creds[0].ionos_ref, 't');
  assert.equal(creds[0].status, 'active');
  const a2 = u.getUser(alice.db, 'a2')!;
  assert.equal(a2.delete_mode, 'keep_in_ionos');
  assert.equal(a2.auto_cleanup, 0);
  assert.equal(a2.preset_id, 'tp1');
  assert.equal(u.listCredentials(alice.db, 'a2').length, 0);

  const placeholder = q.getAccountByContract(alice.db, 777)!;
  assert.equal(toAccountResponse(alice, placeholder).hasToken, false);
  assert.equal(u.getUser(alice.db, 'a2')!.account_id, placeholder.id);

  assert.equal(u.getUser(alice.db, 'b1'), undefined);
  assert.ok(u.getUser(bob.db, 'b1'));
  assert.equal(u.getUser(alice.db, 'x1'), undefined);

  assert.ok(q.templateExistsByName(alice.db, 'Alice custom'));
  assert.equal(q.templateExistsByName(bob.db, 'Alice custom'), false);
  assert.equal(q.listAuditLog(bob.db, { action: 'token.create' }).total, 1);
});

test('running again is a no-op', () => {
  assert.deepEqual(migrateLegacyDatabase(), { migrated: false, owners: 0, tokens: 0, skippedTokens: 0 });
});

test('LEGACY_OWNER_EMAIL receives ownerless tokens; earlier backups are never overwritten', () => {
  const before = readdirSync(config.dataDir).filter((f) => f.startsWith('tokenmanager.db.migrated-')).length;
  process.env.LEGACY_OWNER_EMAIL = 'Legacy@IONOS.com';
  buildLegacy(master, { ownerless: true }); // e.g. a rollback + redeploy recreated the file
  const r = migrateLegacyDatabase();
  delete process.env.LEGACY_OWNER_EMAIL;
  // alice and bob are already marked migrated: nothing re-imported. x1 (no contract) is reported again as not in the workspace.
  assert.deepEqual(r, { migrated: true, owners: 3, tokens: 1, skippedTokens: 1 });
  const legacyWs = openWorkspace('legacy@ionos.com');
  assert.ok(u.getUser(legacyWs.db, 'o1'));
  // Audit entries from before actors were recorded go to the legacy owner too, like the ownerless tokens
  assert.equal(q.listAuditLog(legacyWs.db, { action: 'token.create.single-user-era' }).total, 1);
  assert.equal(q.listAuditLog(openWorkspace('alice@ionos.com').db, { action: 'token.create.single-user-era' }).total, 0);
  const after = readdirSync(config.dataDir).filter((f) => f.startsWith('tokenmanager.db.migrated-')).length;
  assert.equal(after, before + 1);
});
