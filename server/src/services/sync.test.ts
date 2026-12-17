import '../test-setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mockIonos, addTestAccount } from '../test-helpers.js';

type Reply = { status: number; data?: unknown; headers?: Record<string, string> };

/** What IONOS holds for the one user under test. Tests change it, then sync. */
interface World {
  userExists: boolean;
  group: { name: string; rights: Record<string, boolean> } | null;
  members: string[];
  shares: Array<{ resourceId: string; editPrivilege: boolean; sharePrivilege: boolean }>;
  keys: Array<{ id: string; active: boolean }>;
  tokens: Array<{ id: string; expirationDate: string }>;
  shareable: Array<{ id: string; properties: { name: string } }>;
  /** Status IONOS answers the token list with (default 200). */
  tokensStatus?: number;
}

const FUTURE = new Date(Date.now() + 30 * 86400_000).toISOString();
let world: World;
/** Optional wait before a reply (for the lock test); gets the call. */
let delay: (call: string) => number = () => 0;
const bodies: Array<{ call: string; body: unknown }> = [];

const calls = mockIonos(async (method, url, body): Promise<Reply> => {
  const call = `${method} ${url}`;
  bodies.push({ call, body });
  const ms = delay(call);
  if (ms) await new Promise((r) => setTimeout(r, ms));
  const uid = 'U-u1';
  const gid = 'G-u1';
  if (method === 'GET' && url === `/um/users/${uid}?depth=1`) {
    return world.userExists ? { status: 200, data: { id: uid } } : { status: 404 };
  }
  if (method === 'GET' && url === `/um/groups/${gid}?depth=1`) {
    return world.group ? { status: 200, data: { id: gid, properties: { name: world.group.name, ...world.group.rights } } } : { status: 404 };
  }
  if (method === 'GET' && url === `/um/groups/${gid}/users`) return { status: 200, data: { items: world.members.map((id) => ({ id })) } };
  if (method === 'GET' && url === `/um/groups/${gid}/shares?depth=1`) {
    return { status: 200, data: { items: world.shares.map((s) => ({ id: s.resourceId, properties: s })) } };
  }
  if (method === 'GET' && url === `/um/users/${uid}/s3keys?depth=1`) {
    return { status: 200, data: { items: world.keys.map((k) => ({ id: k.id, properties: { active: k.active } })) } };
  }
  if (method === 'GET' && url === '/tokens') {
    return world.tokensStatus ? { status: world.tokensStatus } : { status: 200, data: { tokens: world.tokens } };
  }
  if (method === 'GET' && url === '/datacenters?depth=1') return { status: 200, data: { items: world.shareable } };
  if (method === 'GET' && /^\/(k8s|ipblocks|snapshots)\?depth=1$/.test(url)) return { status: 200, data: { items: [] } };
  if (method === 'PUT' && url === `/um/groups/${gid}`) {
    const { name, ...rights } = (body as { properties: Record<string, unknown> }).properties;
    world.group = { name: name as string, rights: rights as Record<string, boolean> };
    return { status: 200 };
  }
  if (method === 'POST' && url === `/um/groups/${gid}/users`) {
    world.members.push((body as { id: string }).id);
    return { status: 200 };
  }
  if (method === 'POST' && url.startsWith(`/um/groups/${gid}/shares/`)) {
    const p = (body as { properties: { editPrivilege: boolean; sharePrivilege: boolean } }).properties;
    world.shares.push({ resourceId: url.split('/').pop()!, ...p });
    return { status: 201 };
  }
  if (method === 'PUT' && url.startsWith(`/um/groups/${gid}/shares/`)) {
    const p = (body as { properties: { editPrivilege: boolean; sharePrivilege: boolean } }).properties;
    const id = url.split('/').pop()!;
    world.shares = world.shares.map((s) => (s.resourceId === id ? { resourceId: id, ...p } : s));
    return { status: 200 };
  }
  if (method === 'DELETE' && url.startsWith(`/um/groups/${gid}/shares/`)) {
    world.shares = world.shares.filter((s) => s.resourceId !== url.split('/').pop());
    return { status: 200 };
  }
  return { status: 500, data: { message: `unexpected ${call}` } };
});

const uq = await import('../workspace/users-queries.js');
const q = await import('../workspace/queries.js');
const { openWorkspace } = await import('../workspace/registry.js');
const { encryptWith } = await import('./crypto.js');
const { toGroupRights } = await import('../lib/rights.js');
const users = await import('./users.js');
const sync = await import('./sync.js');

const ws = openWorkspace('sync-svc@ionos.com');
const acc = addTestAccount(ws, 400);

const STORED_RIGHTS = toGroupRights({ s3Privilege: true, createK8sCluster: true });
const DC = { resourceId: 'DC1', type: 'datacenter', name: 'dev dc', editPrivilege: true, sharePrivilege: false };

/** A fresh user u1 in the DB, and an IONOS that matches it exactly. */
function setup(opts: { password?: string | null; groupName?: string } = {}) {
  ws.db.prepare('DELETE FROM user_credentials').run();
  ws.db.prepare('DELETE FROM managed_users').run();
  ws.db.prepare("DELETE FROM workspace_meta WHERE key LIKE 'sync.%'").run();
  uq.insertUser(ws.db, {
    id: 'u1', account_id: acc, name: 'app dev', description: null, ionos_user_id: 'U-u1', ionos_group_id: 'G-u1',
    email: 'tkn-u1@c400.tokenmanager.internal',
    password_enc: opts.password === null ? null : encryptWith(ws.key, opts.password ?? 'pw'),
    permissions: JSON.stringify(STORED_RIGHTS), shared_resources: JSON.stringify([DC]),
    preset_id: null, origin: 'created', delete_mode: 'delete_in_ionos', auto_cleanup: 1, status: 'active',
  });
  uq.insertCredential(ws.db, {
    id: 'c-tok', user_id: 'u1', kind: 'dcd_token', label: 'app', ionos_ref: 'KID1', ttl_seconds: 3600, expires_at: FUTURE, status: 'active',
  });
  uq.insertCredential(ws.db, {
    id: 'c-key', user_id: 'u1', kind: 's3_key', label: 'backup', ionos_ref: 'AKID1', ttl_seconds: null, expires_at: null, status: 'active',
  });
  world = {
    userExists: true,
    group: { name: opts.groupName ?? 'tm-app dev-1234abcd', rights: { ...STORED_RIGHTS } },
    members: ['U-u1'],
    shares: [{ resourceId: 'DC1', editPrivilege: true, sharePrivilege: false }],
    keys: [{ id: 'AKID1', active: true }],
    tokens: [{ id: 'KID1', expirationDate: FUTURE }],
    shareable: [{ id: 'DC1', properties: { name: 'dev dc' } }, { id: 'DC2', properties: { name: 'test dc' } }],
  };
  calls.length = 0;
  bodies.length = 0;
  delay = () => 0;
}

const mutations = () => calls.filter((c) => !c.startsWith('GET '));

test('in sync: no drift, sync_state [] and last_sync_at stored, nothing changed in IONOS', async () => {
  setup();
  assert.deepEqual(await sync.syncUser(ws, 'u1'), []);
  const row = uq.getUser(ws.db, 'u1')!;
  assert.equal(row.sync_state, '[]');
  assert.ok(row.last_sync_at);
  assert.deepEqual(mutations(), []);
});

test('group rights changed in IONOS: one "rights" item with both actions, stored in sync_state', async () => {
  setup();
  world.group!.rights.createDataCenter = true;
  const items = await sync.syncUser(ws, 'u1');
  assert.equal(items.length, 1);
  assert.equal(items[0].id, 'rights');
  assert.equal(items[0].kind, 'rights');
  assert.equal(items[0].canAccept, true);
  assert.equal(items[0].canReapply, true);
  assert.match(items[0].message, /createDataCenter/);
  assert.deepEqual(JSON.parse(uq.getUser(ws.db, 'u1')!.sync_state), items);
  assert.deepEqual(mutations(), []);
});

test('rights: accept copies the IONOS rights into the DB, IONOS untouched', async () => {
  setup();
  world.group!.rights.createDataCenter = true;
  await sync.syncUser(ws, 'u1');
  calls.length = 0;
  assert.deepEqual(await sync.resolveDrift(ws, 'u1', 'rights', 'accept'), []);
  assert.equal(JSON.parse(uq.getUser(ws.db, 'u1')!.permissions).createDataCenter, true);
  assert.deepEqual(mutations(), []);
  assert.equal(uq.getUser(ws.db, 'u1')!.sync_state, '[]');
});

test('rights: reapply pushes the stored rights (all 29) to IONOS, past the RIGHTS_DRIFT guard of the edit path', async () => {
  setup();
  world.group!.rights.createDataCenter = true;
  await sync.syncUser(ws, 'u1');
  bodies.length = 0;
  assert.deepEqual(await sync.resolveDrift(ws, 'u1', 'rights', 'reapply'), []);
  const put = bodies.find((b) => b.call === 'PUT /um/groups/G-u1')!.body as { properties: Record<string, unknown> };
  assert.equal(Object.keys(put.properties).length, 30); // name + 29 rights
  assert.equal(put.properties.createDataCenter, false);
  assert.equal(put.properties.name, 'tm-app dev-1234abcd');
});

test('rights: reapply on a group with other members is refused (same rule as editing)', async () => {
  setup();
  world.group!.rights.createDataCenter = true;
  world.members.push('U-colleague');
  await sync.syncUser(ws, 'u1');
  await assert.rejects(sync.resolveDrift(ws, 'u1', 'rights', 'reapply'), (e: { code?: string }) => e.code === 'GROUP_SHARED');
  assert.deepEqual(mutations(), []);
});

test('IONOS has an extra S3 key: "key-unknown"; accept inserts a credential with the IONOS status', async () => {
  setup();
  world.keys.push({ id: 'AKID-X', active: false });
  const items = await sync.syncUser(ws, 'u1');
  assert.deepEqual(items.map((i) => [i.id, i.kind, i.canAccept, i.canReapply]), [['key:AKID-X', 'key-unknown', true, false]]);
  assert.deepEqual(await sync.resolveDrift(ws, 'u1', 'key:AKID-X', 'accept'), []);
  const cred = uq.listCredentials(ws.db, 'u1').find((c) => c.ionos_ref === 'AKID-X')!;
  assert.equal(cred.kind, 's3_key');
  assert.equal(cred.status, 'paused');
  assert.equal(cred.label, 'found in IONOS');
  assert.deepEqual(mutations(), []);
});

test('stored S3 key gone, or its active flag differs: key-missing / key-active; accept updates the DB', async () => {
  setup();
  uq.insertCredential(ws.db, {
    id: 'c-key2', user_id: 'u1', kind: 's3_key', label: 'old', ionos_ref: 'AKID2', ttl_seconds: null, expires_at: null, status: 'active',
  });
  world.keys = [{ id: 'AKID1', active: false }];
  const items = await sync.syncUser(ws, 'u1');
  assert.deepEqual(items.map((i) => [i.id, i.kind]).sort(), [['key:AKID1', 'key-active'], ['key:AKID2', 'key-missing']]);
  await sync.resolveDrift(ws, 'u1', 'key:AKID1', 'accept');
  assert.deepEqual(await sync.resolveDrift(ws, 'u1', 'key:AKID2', 'accept'), []);
  assert.equal(uq.getCredential(ws.db, 'c-key')!.status, 'paused');
  assert.equal(uq.getCredential(ws.db, 'c-key2')!.status, 'revoked');
});

test('stored token kid not in the user\'s IONOS token list: "token-missing"; accept marks it revoked', async () => {
  setup();
  world.tokens = [];
  const items = await sync.syncUser(ws, 'u1');
  assert.deepEqual(items.map((i) => [i.id, i.kind, i.canAccept, i.canReapply]), [['token:KID1', 'token-missing', true, false]]);
  assert.deepEqual(await sync.resolveDrift(ws, 'u1', 'token:KID1', 'accept'), []);
  assert.equal(uq.getCredential(ws.db, 'c-tok')!.status, 'revoked');
});

test('extra token in IONOS: "token-unknown"; accept inserts it with its expiry', async () => {
  setup();
  world.tokens.push({ id: 'KID-X', expirationDate: FUTURE });
  const items = await sync.syncUser(ws, 'u1');
  assert.deepEqual(items.map((i) => [i.id, i.kind]), [['token:KID-X', 'token-unknown']]);
  assert.deepEqual(await sync.resolveDrift(ws, 'u1', 'token:KID-X', 'accept'), []);
  const cred = uq.listCredentials(ws.db, 'u1').find((c) => c.ionos_ref === 'KID-X')!;
  assert.equal(cred.kind, 'dcd_token');
  assert.equal(cred.status, 'active');
  assert.equal(cred.expires_at, FUTURE);
});

test('no password: token checks are skipped (no call with Basic auth)', async () => {
  setup({ password: null });
  world.tokens = [];
  assert.deepEqual(await sync.syncUser(ws, 'u1'), []);
  assert.ok(!calls.includes('GET /tokens'));
});

test('shares: missing, extra and changed flags are separate items; accept updates the stored list', async () => {
  setup();
  uq.updateUser(ws.db, 'u1', {
    shared_resources: JSON.stringify([DC, { resourceId: 'IP1', type: 'ipblock', name: 'ip', editPrivilege: false, sharePrivilege: false }]),
  });
  world.shares = [{ resourceId: 'DC1', editPrivilege: false, sharePrivilege: false }, { resourceId: 'DC2', editPrivilege: true, sharePrivilege: true }];
  const items = await sync.syncUser(ws, 'u1');
  assert.deepEqual(items.map((i) => [i.id, i.kind, i.canAccept, i.canReapply]).sort(), [
    ['share:DC1', 'share-flags', true, true],
    ['share:DC2', 'share-extra', true, true],
    ['share:IP1', 'share-missing', true, true],
  ]);
  await sync.resolveDrift(ws, 'u1', 'share:DC1', 'accept');
  await sync.resolveDrift(ws, 'u1', 'share:DC2', 'accept');
  assert.deepEqual(await sync.resolveDrift(ws, 'u1', 'share:IP1', 'accept'), []);
  assert.deepEqual(JSON.parse(uq.getUser(ws.db, 'u1')!.shared_resources), [
    { ...DC, editPrivilege: false },
    { resourceId: 'DC2', type: 'datacenter', name: 'test dc', editPrivilege: true, sharePrivilege: true },
  ]);
  assert.deepEqual(mutations(), []);
});

test('shares: reapply acts only on the one resource of the item', async () => {
  setup();
  uq.updateUser(ws.db, 'u1', {
    shared_resources: JSON.stringify([DC, { resourceId: 'IP1', type: 'ipblock', name: 'ip', editPrivilege: false, sharePrivilege: false }]),
  });
  // DC1 missing, IP1 with other flags, DC2 shared by hand.
  world.shares = [{ resourceId: 'IP1', editPrivilege: true, sharePrivilege: true }, { resourceId: 'DC2', editPrivilege: true, sharePrivilege: true }];
  await sync.syncUser(ws, 'u1');

  calls.length = 0;
  await sync.resolveDrift(ws, 'u1', 'share:DC1', 'reapply');
  assert.deepEqual(mutations(), ['POST /um/groups/G-u1/shares/DC1']);
  assert.deepEqual(bodies.find((b) => b.call === 'POST /um/groups/G-u1/shares/DC1')!.body, { properties: { editPrivilege: true, sharePrivilege: false } });

  calls.length = 0;
  await sync.resolveDrift(ws, 'u1', 'share:IP1', 'reapply');
  assert.deepEqual(mutations(), ['PUT /um/groups/G-u1/shares/IP1']);

  calls.length = 0;
  assert.deepEqual(await sync.resolveDrift(ws, 'u1', 'share:DC2', 'reapply'), []);
  assert.deepEqual(mutations(), ['DELETE /um/groups/G-u1/shares/DC2']);
  assert.deepEqual(world.shares.map((s) => [s.resourceId, s.editPrivilege, s.sharePrivilege]).sort(), [
    ['DC1', true, false], ['IP1', false, false],
  ]);
});

test('shares: reapply of one item leaves a hand-made share alone', async () => {
  setup();
  world.shares = [{ resourceId: 'DC2', editPrivilege: true, sharePrivilege: true }];
  await sync.syncUser(ws, 'u1');
  calls.length = 0;
  await sync.resolveDrift(ws, 'u1', 'share:DC1', 'reapply');
  assert.deepEqual(mutations(), ['POST /um/groups/G-u1/shares/DC1']);
  assert.ok(world.shares.some((s) => s.resourceId === 'DC2'));
});

test('migrated group "Dev Cert Platform": "group-name" item; reapply renames it to tm-… keeping the IONOS rights', async () => {
  setup({ groupName: 'Dev Cert Platform' });
  world.group!.rights.createDataCenter = true; // differs from the DB: the rename must keep the IONOS rights
  const items = await sync.syncUser(ws, 'u1');
  const item = items.find((i) => i.id === 'group-name')!;
  assert.equal(item.kind, 'group-name');
  assert.equal(item.canAccept, true);
  assert.equal(item.canReapply, true);
  assert.match(item.message, /Dev Cert Platform/);
  assert.match(item.message, /managed by Token Manager/);
  assert.deepEqual(mutations(), []);

  bodies.length = 0;
  const after = await sync.resolveDrift(ws, 'u1', 'group-name', 'reapply');
  assert.deepEqual(after.map((i) => i.id), ['rights']);
  assert.match(world.group!.name, /^tm-app dev-[0-9a-f]{8}$/);
  const put = bodies.find((b) => b.call === 'PUT /um/groups/G-u1')!.body as { properties: Record<string, unknown> };
  assert.equal(Object.keys(put.properties).length, 30);
  assert.equal(put.properties.createDataCenter, true);
});

test('group-name: accept keeps the name and it is not flagged again; a tkn- name is never flagged', async () => {
  setup({ groupName: 'Dev Cert Platform' });
  await sync.syncUser(ws, 'u1');
  assert.deepEqual(await sync.resolveDrift(ws, 'u1', 'group-name', 'accept'), []);
  assert.deepEqual(await sync.syncUser(ws, 'u1'), []);
  assert.deepEqual(mutations(), []);
  // A different non-tm name is flagged again.
  world.group!.name = 'Renamed by hand';
  assert.deepEqual((await sync.syncUser(ws, 'u1')).map((i) => i.id), ['group-name']);

  setup({ groupName: 'tkn-legacy-group' });
  assert.deepEqual(await sync.syncUser(ws, 'u1'), []);
});

test('user gone in IONOS: only "user-missing"; group gone: "group-missing"; not a member: "membership"', async () => {
  setup();
  world.userExists = false;
  assert.deepEqual((await sync.syncUser(ws, 'u1')).map((i) => [i.id, i.kind]), [['user-missing', 'user-missing']]);

  setup();
  world.group = null;
  assert.deepEqual((await sync.syncUser(ws, 'u1')).map((i) => [i.id, i.kind, i.canAccept, i.canReapply]), [
    ['group-missing', 'group-missing', false, true],
  ]);

  setup();
  world.members = [];
  assert.deepEqual((await sync.syncUser(ws, 'u1')).map((i) => [i.id, i.kind, i.canAccept, i.canReapply]), [
    ['membership', 'not-in-group', false, true],
  ]);
  assert.deepEqual(mutations(), []);
  assert.deepEqual(await sync.resolveDrift(ws, 'u1', 'membership', 'reapply'), []);
  assert.deepEqual(mutations(), ['POST /um/groups/G-u1/users']);
});

test('user-missing: accept marks the user deleted in the DB and its credentials revoked, nothing called in IONOS', async () => {
  setup();
  world.userExists = false;
  await sync.syncUser(ws, 'u1');
  calls.length = 0;
  assert.deepEqual(await sync.resolveDrift(ws, 'u1', 'user-missing', 'accept'), []);
  const row = uq.getUser(ws.db, 'u1')!;
  assert.equal(row.status, 'deleted');
  assert.ok(row.deleted_at);
  assert.ok(uq.listCredentials(ws.db, 'u1').every((c) => c.status === 'revoked'));
  assert.deepEqual(calls, []);
});

test('resolve refuses an unknown item or an action the item does not offer', async () => {
  setup();
  world.tokens = [];
  await sync.syncUser(ws, 'u1');
  await assert.rejects(sync.resolveDrift(ws, 'u1', 'rights', 'accept'), /no longer/i);
  await assert.rejects(sync.resolveDrift(ws, 'u1', 'token:KID1', 'reapply'), /cannot be re-applied/i);
  assert.equal(uq.getCredential(ws.db, 'c-tok')!.status, 'active');
});

test('resolve writes an audit entry without secrets', async () => {
  setup();
  world.keys.push({ id: 'AKID-X', active: true });
  await sync.syncUser(ws, 'u1');
  await sync.resolveDrift(ws, 'u1', 'key:AKID-X', 'accept');
  const entry = q.listAuditLog(ws.db, { action: 'user.sync_resolve', limit: 1 }).items[0];
  assert.ok(entry);
  assert.deepEqual(JSON.parse(entry.details!), { driftId: 'key:AKID-X', kind: 'key-unknown', action: 'accept' });
});

test('syncAll checks every active user of the account one after another', async () => {
  setup();
  world.keys.push({ id: 'AKID-X', active: true });
  uq.insertUser(ws.db, {
    id: 'gone', account_id: acc, name: 'gone', description: null, ionos_user_id: 'U-gone', ionos_group_id: 'G-gone',
    email: 'tkn-gone@c400.tokenmanager.internal', password_enc: null, permissions: '{}', shared_resources: '[]',
    preset_id: null, origin: 'created', delete_mode: 'delete_in_ionos', auto_cleanup: 1, status: 'deleted',
  });
  assert.deepEqual(await sync.syncAll(ws, acc), { checked: 1, withDrift: 1 });
});

test('sync while the user page edits rights: one waits for the other, no lost update', async () => {
  // Edit first: its IONOS calls are slow; the sync starts meanwhile and must wait for the edit to finish.
  setup();
  const order: string[] = [];
  delay = (call) => (call === 'GET /um/groups/G-u1/users' && !order.includes('edit-done') ? 30 : 0);
  const edit = users.updateUserAccess(ws, 'u1', { permissions: { ...STORED_RIGHTS, createDataCenter: true } })
    .then(() => order.push('edit-done'));
  const check = sync.syncUser(ws, 'u1').then((items) => {
    order.push('sync-done');
    return items;
  });
  const [, items] = await Promise.all([edit, check]);
  assert.deepEqual(order, ['edit-done', 'sync-done']);
  assert.deepEqual(items, []); // the sync saw the edited rights in both the DB and IONOS
  const putAt = calls.indexOf('PUT /um/groups/G-u1');
  const syncStart = calls.indexOf('GET /um/users/U-u1?depth=1');
  assert.ok(putAt >= 0 && syncStart > putAt, `sync started before the edit finished: ${calls.join(', ')}`);

  // Sync first, slow: the edit must wait, and the sync must not overwrite the edited rights afterwards.
  setup();
  order.length = 0;
  delay = (call) => (call === 'GET /um/users/U-u1?depth=1' ? 30 : 0);
  const check2 = sync.syncUser(ws, 'u1').then(() => order.push('sync-done'));
  const edit2 = users.updateUserAccess(ws, 'u1', { permissions: { ...STORED_RIGHTS, createDataCenter: true } })
    .then(() => order.push('edit-done'));
  await Promise.all([check2, edit2]);
  assert.deepEqual(order, ['sync-done', 'edit-done']);
  const lastSyncCall = calls.lastIndexOf('GET /tokens');
  const editStart = calls.lastIndexOf('GET /um/groups/G-u1/users');
  assert.ok(editStart > lastSyncCall, `edit started before the sync finished: ${calls.join(', ')}`);
  assert.equal(JSON.parse(uq.getUser(ws.db, 'u1')!.permissions).createDataCenter, true);
  assert.equal(world.group!.rights.createDataCenter, true);
});

test('reapply rights while the user page edits rights: the edit is not overwritten with older values', async () => {
  setup();
  world.group!.rights.createDataCenter = true;
  await sync.syncUser(ws, 'u1');
  bodies.length = 0;
  delay = (call) => (call === 'GET /um/groups/G-u1/users' ? 20 : 0);
  const edited = { ...STORED_RIGHTS, accessActivityLog: true };
  await Promise.all([
    sync.resolveDrift(ws, 'u1', 'rights', 'reapply'),
    users.updateUserAccess(ws, 'u1', { permissions: edited }),
  ]);
  assert.equal(JSON.parse(uq.getUser(ws.db, 'u1')!.permissions).accessActivityLog, true);
  const puts = bodies.filter((b) => b.call === 'PUT /um/groups/G-u1');
  const last = puts[puts.length - 1].body as { properties: Record<string, unknown> };
  assert.equal(last.properties.accessActivityLog, true);
  assert.equal(last.properties.createDataCenter, false);
  assert.equal(world.group!.rights.accessActivityLog, true);
});

test('stored password refused by IONOS (401/403): a "password" item, other checks still run, password kept', async () => {
  for (const status of [401, 403]) {
    setup();
    world.tokensStatus = status;
    world.tokens = []; // would be token-missing, but tokens cannot be checked
    world.keys.push({ id: 'AKID-X', active: true });
    const items = await sync.syncUser(ws, 'u1');
    assert.deepEqual(items.map((i) => [i.id, i.kind, i.canAccept, i.canReapply]), [
      ['key:AKID-X', 'key-unknown', true, false],
      ['password', 'password', false, false],
    ]);
    assert.equal(items[1].message, 'The stored password no longer works in IONOS, so token checks were skipped.');
    assert.deepEqual(JSON.parse(uq.getUser(ws.db, 'u1')!.sync_state), items);
    assert.ok(uq.getUser(ws.db, 'u1')!.password_enc);
  }
  setup();
  world.tokensStatus = 500;
  await assert.rejects(sync.syncUser(ws, 'u1'), /500/);
});

test('accepting key-missing revokes only the S3 key, not a token with the same id', async () => {
  setup();
  uq.insertCredential(ws.db, {
    id: 'c-tok-same', user_id: 'u1', kind: 'dcd_token', label: 'same ref', ionos_ref: 'AKID1', ttl_seconds: 3600, expires_at: FUTURE, status: 'active',
  });
  world.tokens.push({ id: 'AKID1', expirationDate: FUTURE });
  world.keys = [];
  assert.deepEqual((await sync.syncUser(ws, 'u1')).map((i) => i.id), ['key:AKID1']);
  await sync.resolveDrift(ws, 'u1', 'key:AKID1', 'accept');
  assert.equal(uq.getCredential(ws.db, 'c-key')!.status, 'revoked');
  assert.equal(uq.getCredential(ws.db, 'c-tok-same')!.status, 'active');
});
