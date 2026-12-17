import '../test-setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';

const { openWorkspace } = await import('./registry.js');
const q = await import('./queries.js');
const users = await import('./users-queries.js');

const ws = openWorkspace('q@ionos.com');
const db = ws.db;

function account(id: string, contract: number) {
  q.insertAccount(db, { id, label: `L${contract}`, contract_number: contract, admin_user_id: 'u', token_enc: 'enc', token_id: 'k', issued_at: null, expires_at: null });
}
account('acc-1', 111);
account('acc-2', 222);

test('contract numbers are unique per workspace', () => {
  assert.throws(() => account('acc-dup', 111), /UNIQUE/);
  assert.equal(q.getAccountByContract(db, 222)?.id, 'acc-2');
});

const inDays = (days: number) => new Date(Date.now() + days * 86400_000).toISOString();
function scopedUser(id: string, accountId: string, tokenExpires: string) {
  users.insertUser(db, {
    id, account_id: accountId, name: id, description: null, ionos_user_id: `u-${id}`, ionos_group_id: `g-${id}`, email: `${id}@x`,
    password_enc: 'p', permissions: '{}', shared_resources: '[]', preset_id: null, origin: 'created',
    delete_mode: 'delete_in_ionos', auto_cleanup: 1, status: 'active',
  });
  users.insertCredential(db, {
    id: `c-${id}`, user_id: id, kind: 'dcd_token', label: '', ionos_ref: `k-${id}`, ttl_seconds: 60, expires_at: tokenExpires, status: 'active',
  });
}

test('user lists and stats are scoped to one account', () => {
  scopedUser('s1', 'acc-1', inDays(1));
  scopedUser('s2', 'acc-2', inDays(1));
  assert.deepEqual(users.listUsers(db, { accountId: 'acc-1' }).map((u) => u.id), ['s1']);
  assert.equal(users.getUserStats(db, 'acc-2').users, 1);
  assert.equal(users.getUserStats(db, 'acc-2').tokensExpiring7, 1);
});

test('markExpiredCredentials only touches the given account', () => {
  scopedUser('old1', 'acc-1', inDays(-1));
  scopedUser('old2', 'acc-2', inDays(-1));
  assert.equal(users.markExpiredCredentials(db, 'acc-1'), 1);
  assert.equal(users.getCredential(db, 'c-old1')!.status, 'expired');
  assert.equal(users.getCredential(db, 'c-old2')!.status, 'active');
});

test('deleteAccount removes the account and its users and credentials', () => {
  const user = (id: string, accountId: string) => users.insertUser(db, {
    id, account_id: accountId, name: id, description: null, ionos_user_id: `u-${id}`, ionos_group_id: `g-${id}`, email: `${id}@x`,
    password_enc: 'p', permissions: '{}', shared_resources: '[]', preset_id: null, origin: 'created',
    delete_mode: 'delete_in_ionos', auto_cleanup: 1, status: 'deleted',
  });
  user('du1', 'acc-1');
  user('du2', 'acc-2');
  users.insertCredential(db, { id: 'dc1', user_id: 'du1', kind: 's3_key', label: '', ionos_ref: 'AK', ttl_seconds: null, expires_at: null, status: 'active' });
  q.deleteAccount(db, 'acc-1');
  assert.equal(q.getAccount(db, 'acc-1'), undefined);
  assert.equal(users.getUser(db, 'du1'), undefined);
  assert.equal(users.getCredential(db, 'dc1'), undefined);
  assert.ok(users.getUser(db, 'du2'));
});

test('audit log filters by account', () => {
  q.insertAuditLog(db, { action: 'x', accountId: 'acc-2' });
  q.insertAuditLog(db, { action: 'y' });
  assert.equal(q.listAuditLog(db, { accountId: 'acc-2' }).total, 1);
  assert.equal(q.listAuditLog(db, {}).total, 2);
});

test('custom templates: create, update, delete; built-ins protected', () => {
  const t = q.insertPermissionTemplate(db, { name: 'Mine', permissions: { s3Privilege: true } });
  q.updatePermissionTemplate(db, t.id, { description: 'd' });
  assert.equal(q.getPermissionTemplateById(db, t.id)!.description, 'd');
  // No built-ins are seeded any more (presets live in code); a leftover one is still protected
  db.prepare("INSERT INTO permission_templates (id, name, permissions, is_builtin) VALUES ('old-builtin', 'Old', '{}', 1)").run();
  assert.equal(q.deletePermissionTemplate(db, 'old-builtin'), false);
  assert.equal(q.deletePermissionTemplate(db, t.id), true);
});
