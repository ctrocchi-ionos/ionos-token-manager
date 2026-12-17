import '../test-setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mockIonos, addTestAccount, fakeJwt } from '../test-helpers.js';

type Reply = { status: number; data?: unknown; headers?: Record<string, string> };

/** What IONOS holds for the contract. Each test sets it up. */
interface World {
  users: Record<string, { email: string; groups: string[]; keys: Array<{ id: string; active: boolean }> }>;
  groups: Record<string, { name: string; rights: Record<string, boolean>; members: string[]; shares: Array<{ id: string; edit: boolean; share: boolean }> }>;
  /** How IONOS answers the user's own token list (basic auth; the mock cannot see the password): 200 or 401. */
  tokensStatus: number;
  tokens: Array<{ id: string; createdDate: string; expirationDate: string }>;
  shareable: Array<{ id: string; properties: { name: string } }>;
  /** Make one call fail: "METHOD url" → status. */
  fail: Record<string, number>;
}

const FUTURE = new Date(Date.now() + 30 * 86400_000).toISOString();
let world: World;
const bodies: Array<{ call: string; body: unknown }> = [];

const calls = mockIonos((method, url, body): Reply => {
  const call = `${method} ${url}`;
  bodies.push({ call, body });
  if (world.fail[call]) return { status: world.fail[call] };
  let m: RegExpMatchArray | null;
  if (method === 'GET' && (m = url.match(/^\/um\/users\/([^/?]+)\?depth=1$/))) {
    const u = world.users[m[1]];
    return u ? { status: 200, data: { id: m[1], properties: { email: u.email } } } : { status: 404 };
  }
  if (method === 'GET' && (m = url.match(/^\/um\/users\/([^/?]+)\/groups\?depth=1$/))) {
    const u = world.users[m[1]];
    return { status: 200, data: { items: (u?.groups ?? []).map((g) => ({ id: g, properties: { name: world.groups[g].name } })) } };
  }
  if (method === 'GET' && (m = url.match(/^\/um\/users\/([^/?]+)\/s3keys\?depth=1$/))) {
    const u = world.users[m[1]];
    return { status: 200, data: { items: (u?.keys ?? []).map((k) => ({ id: k.id, properties: { active: k.active } })) } };
  }
  if (method === 'GET' && (m = url.match(/^\/um\/groups\/([^/?]+)\?depth=1$/))) {
    const g = world.groups[m[1]];
    return g ? { status: 200, data: { id: m[1], properties: { name: g.name, ...g.rights } } } : { status: 404 };
  }
  if (method === 'GET' && (m = url.match(/^\/um\/groups\/([^/?]+)\/users$/))) {
    return { status: 200, data: { items: world.groups[m[1]].members.map((id) => ({ id })) } };
  }
  if (method === 'GET' && (m = url.match(/^\/um\/groups\/([^/?]+)\/shares\?depth=1$/))) {
    const g = world.groups[m[1]];
    return { status: 200, data: { items: g.shares.map((s) => ({ id: s.id, properties: { editPrivilege: s.edit, sharePrivilege: s.share } })) } };
  }
  if (method === 'GET' && url === '/datacenters?depth=1') return { status: 200, data: { items: world.shareable } };
  if (method === 'GET' && /^\/(k8s|ipblocks|snapshots)\?depth=1$/.test(url)) return { status: 200, data: { items: [] } };
  if (method === 'GET' && url === '/tokens') {
    return world.tokensStatus === 200 ? { status: 200, data: { tokens: world.tokens } } : { status: world.tokensStatus };
  }
  if (method === 'POST' && url === '/um/groups') return { status: 201, data: { id: 'G-NEW' } };
  return { status: method === 'POST' ? 201 : 200 };
});

const { openWorkspace } = await import('../workspace/registry.js');
const q = await import('../workspace/queries.js');
const uq = await import('../workspace/users-queries.js');
const { decryptWith } = await import('./crypto.js');
const adopt = await import('./adopt.js');

const ws = openWorkspace('adopt-svc@ionos.com');
const acc = addTestAccount(ws, 400);
const ADMIN_UUID = 'ADMIN-1';
const admin = fakeJwt({ contractNumber: 400, uuid: ADMIN_UUID });

/** A second workspace (a colleague) on the same contract. */
const colleague = openWorkspace('colleague@ionos.com');
const colleagueAcc = addTestAccount(colleague, 400);

const ALL_FALSE = {};

function reset(w: Partial<World>) {
  world = { users: {}, groups: {}, tokensStatus: 200, tokens: [], shareable: [], fail: {}, ...w };
  calls.length = 0;
  bodies.length = 0;
}

/** Writes to IONOS made since reset (anything but GET). */
const writes = () => calls.filter((c) => !c.startsWith('GET '));

function rowsFor(w: typeof ws, ionosUserId: string) {
  return w.db.prepare('SELECT * FROM managed_users WHERE ionos_user_id = ?').all(ionosUserId);
}

async function refused(p: Promise<unknown>, status: number, message?: RegExp) {
  await assert.rejects(p, (err: { statusCode?: number; message: string }) => {
    assert.equal(err.statusCode, status);
    if (message) assert.match(err.message, message);
    return true;
  });
}

test('isManagedElsewhere: tkn- email or a tm-/tkn- group', () => {
  assert.equal(adopt.isManagedElsewhere('tkn-abcd1234@c400.tokenmanager.internal', []), true);
  assert.equal(adopt.isManagedElsewhere('jane@example.com', ['devs', 'tm-app-1234abcd']), true);
  assert.equal(adopt.isManagedElsewhere('jane@example.com', ['tkn-old']), true);
  assert.equal(adopt.isManagedElsewhere('jane@example.com', ['devs', 'team-tm-']), false);
  assert.equal(adopt.isManagedElsewhere('tkn-x@example.com', []), false);
});

test("a colleague's tool user (tkn- email, other workspace) cannot be adopted: 403, nothing written", async () => {
  reset({
    users: { 'U-COL': { email: 'tkn-abcd1234@c400.tokenmanager.internal', groups: ['G-COL'], keys: [] } },
    groups: { 'G-COL': { name: 'colleague-group', rights: ALL_FALSE, members: ['U-COL'], shares: [] } },
  });
  // The colleague's workspace has it; this one does not.
  uq.insertUser(colleague.db, {
    id: 'col-user', account_id: colleagueAcc, name: 'theirs', description: null, ionos_user_id: 'U-COL', ionos_group_id: 'G-COL',
    email: 'tkn-abcd1234@c400.tokenmanager.internal', password_enc: null, permissions: '{}', shared_resources: '[]',
    preset_id: null, origin: 'created', delete_mode: 'delete_in_ionos', auto_cleanup: 1, status: 'active',
  });
  await refused(adopt.adoptUser(ws, acc, admin, { ionosUserId: 'U-COL', name: 'mine now' }), 403, /managed by a Token Manager workspace/);
  assert.deepEqual(writes(), []);
  assert.equal(rowsFor(ws, 'U-COL').length, 0);
});

test('a user in a tm- group (other workspace) cannot be adopted: 403, nothing written', async () => {
  reset({
    users: { 'U-TM': { email: 'jane@example.com', groups: ['G-TM'], keys: [] } },
    groups: { 'G-TM': { name: 'tm-x', rights: ALL_FALSE, members: ['U-TM'], shares: [] } },
  });
  await refused(adopt.adoptUser(ws, acc, admin, { ionosUserId: 'U-TM', name: 'jane' }), 403);
  assert.deepEqual(writes(), []);
  assert.equal(rowsFor(ws, 'U-TM').length, 0);
});

test('the admin user cannot be adopted', async () => {
  reset({ users: { [ADMIN_UUID]: { email: 'owner@example.com', groups: [], keys: [] } } });
  await refused(adopt.adoptUser(ws, acc, admin, { ionosUserId: ADMIN_UUID, name: 'me' }), 403);
  assert.deepEqual(writes(), []);
});

test('adopt with a wrong password: 400 "Password is not correct", nothing created', async () => {
  reset({
    users: { 'U-PW': { email: 'pw@example.com', groups: ['G-PW'], keys: [] } },
    groups: { 'G-PW': { name: 'pw-group', rights: ALL_FALSE, members: ['U-PW'], shares: [] } },
    tokensStatus: 401,
  });
  await refused(adopt.adoptUser(ws, acc, admin, { ionosUserId: 'U-PW', name: 'pw', password: 'wrong' }), 400, /^Password is not correct$/);
  assert.ok(calls.includes('GET /tokens'));
  assert.deepEqual(writes(), []);
  assert.equal(rowsFor(ws, 'U-PW').length, 0);
  assert.ok(!JSON.stringify(q.listAuditLog(ws.db, { limit: 1000 }).items).includes('wrong'));
});

test('adopt a user in 2 groups: a new tm- group with the union of rights and shares (edit wins); old groups untouched', async () => {
  reset({
    users: { 'U-2G': { email: 'two@example.com', groups: ['G-A', 'G-B'], keys: [] } },
    groups: {
      'G-A': { name: 'devs', rights: { createSnapshot: true, s3Privilege: true }, members: ['U-2G', 'U-OTHER'],
        shares: [{ id: 'DC1', edit: false, share: false }] },
      'G-B': { name: 'ops', rights: { reserveIp: true, s3Privilege: false }, members: ['U-2G'],
        shares: [{ id: 'DC1', edit: true, share: false }, { id: 'DC2', edit: false, share: true }] },
    },
    shareable: [{ id: 'DC1', properties: { name: 'dc one' } }, { id: 'DC2', properties: { name: 'dc two' } }],
  });
  const u = await adopt.adoptUser(ws, acc, admin, { ionosUserId: 'U-2G', name: 'two groups' });

  const groupBody = bodies.find((b) => b.call === 'POST /um/groups')!.body as { properties: Record<string, unknown> };
  assert.match(String(groupBody.properties.name), /^tm-two groups-[0-9a-f]{8}$/);
  assert.equal(Object.keys(groupBody.properties).length, 30); // name + all 29 rights
  assert.equal(groupBody.properties.createSnapshot, true);
  assert.equal(groupBody.properties.s3Privilege, true);
  assert.equal(groupBody.properties.reserveIp, true);
  assert.equal(groupBody.properties.createDataCenter, false);

  assert.deepEqual(writes().sort(), [
    'POST /um/groups',
    'POST /um/groups/G-NEW/shares/DC1',
    'POST /um/groups/G-NEW/shares/DC2',
    'POST /um/groups/G-NEW/users',
  ]);
  assert.deepEqual(bodies.find((b) => b.call === 'POST /um/groups/G-NEW/shares/DC1')!.body, { properties: { editPrivilege: true, sharePrivilege: false } });
  assert.deepEqual(bodies.find((b) => b.call === 'POST /um/groups/G-NEW/shares/DC2')!.body, { properties: { editPrivilege: false, sharePrivilege: true } });
  assert.deepEqual(bodies.find((b) => b.call === 'POST /um/groups/G-NEW/users')!.body, { id: 'U-2G' });
  assert.ok(!calls.some((c) => /^(PUT|DELETE) \/um\/groups\/G-[AB]/.test(c)), 'old groups must not be changed');

  assert.equal(u.ionosGroupId, 'G-NEW');
  assert.equal(u.origin, 'adopted');
  assert.equal(u.deleteMode, 'keep_in_ionos');
  assert.equal(u.autoCleanup, false);
  assert.equal(u.hasPassword, false);
  assert.equal(u.email, 'two@example.com');
  assert.equal(u.permissions.createSnapshot, true);
  assert.equal(u.permissions.reserveIp, true);
  assert.deepEqual(u.sharedResources, [
    { resourceId: 'DC1', type: 'datacenter', name: 'dc one', editPrivilege: true, sharePrivilege: false },
    { resourceId: 'DC2', type: 'datacenter', name: 'dc two', editPrivilege: false, sharePrivilege: true },
  ]);
  const audit = q.listAuditLog(ws.db, { limit: 1000 }).items.find((a) => a.action === 'user.adopt' && a.entity_id === u.id);
  assert.ok(audit && audit.success === 1);
});

test('adopt again: 409, already in this workspace', async () => {
  reset({
    users: { 'U-2G': { email: 'two@example.com', groups: ['G-A', 'G-B'], keys: [] } },
    groups: {
      'G-A': { name: 'devs', rights: ALL_FALSE, members: ['U-2G'], shares: [] },
      'G-B': { name: 'ops', rights: ALL_FALSE, members: ['U-2G'], shares: [] },
    },
  });
  await refused(adopt.adoptUser(ws, acc, admin, { ionosUserId: 'U-2G', name: 'again' }), 409);
  assert.deepEqual(writes(), []);
});

test('a failure after the new group is made rolls it back; old groups still untouched, no DB row', async () => {
  reset({
    users: { 'U-RB': { email: 'rb@example.com', groups: ['G-C', 'G-D'], keys: [] } },
    groups: {
      'G-C': { name: 'c', rights: ALL_FALSE, members: ['U-RB'], shares: [] },
      'G-D': { name: 'd', rights: ALL_FALSE, members: ['U-RB'], shares: [] },
    },
    fail: { 'POST /um/groups/G-NEW/users': 500 },
  });
  const error = console.error;
  console.error = () => {};
  try {
    await refused(adopt.adoptUser(ws, acc, admin, { ionosUserId: 'U-RB', name: 'rb' }), 502);
  } finally {
    console.error = error;
  }
  assert.ok(calls.includes('DELETE /um/groups/G-NEW'));
  assert.ok(!calls.some((c) => /^(PUT|DELETE) \/um\/groups\/G-[CD]/.test(c)));
  assert.equal(rowsFor(ws, 'U-RB').length, 0);
  const audit = q.listAuditLog(ws.db, { limit: 1000 }).items.find((a) => a.action === 'user.adopt' && a.success === 0);
  assert.ok(audit);
});

test('adopt the only member of a single group: that group is renamed to tm-… with its rights; key and tokens imported; password stored encrypted', async () => {
  const past = new Date(Date.now() - 86400_000).toISOString();
  reset({
    users: { 'U-1G': { email: 'solo@example.com', groups: ['G-SOLO'], keys: [{ id: 'AKID-1', active: true }] } },
    groups: { 'G-SOLO': { name: 'solo group', rights: { s3Privilege: true }, members: ['U-1G'], shares: [{ id: 'DC1', edit: true, share: true }] } },
    shareable: [{ id: 'DC1', properties: { name: 'dc one' } }],
    tokens: [
      { id: 'TOK-1', createdDate: past, expirationDate: FUTURE },
      { id: 'TOK-OLD', createdDate: past, expirationDate: past },
    ],
  });
  const u = await adopt.adoptUser(ws, acc, admin, { ionosUserId: 'U-1G', name: 'Solo App', password: 'user-secret-pw' });

  assert.deepEqual(writes(), ['PUT /um/groups/G-SOLO']);
  const put = bodies.find((b) => b.call === 'PUT /um/groups/G-SOLO')!.body as { properties: Record<string, unknown> };
  assert.match(String(put.properties.name), /^tm-Solo App-[0-9a-f]{8}$/);
  assert.equal(Object.keys(put.properties).length, 30);
  assert.equal(put.properties.s3Privilege, true);
  assert.equal(put.properties.createDataCenter, false);

  assert.equal(u.ionosGroupId, 'G-SOLO');
  assert.equal(u.hasPassword, true);
  assert.equal(u.permissions.s3Privilege, true);
  assert.deepEqual(u.sharedResources, [{ resourceId: 'DC1', type: 'datacenter', name: 'dc one', editPrivilege: true, sharePrivilege: true }]);

  const key = u.credentials.find((c) => c.kind === 's3_key')!;
  assert.equal(key.ionosRef, 'AKID-1');
  assert.equal(key.label, 'found in IONOS');
  assert.equal(key.status, 'active');
  assert.equal(key.secretHeld, false);
  const tokens = u.credentials.filter((c) => c.kind === 'dcd_token').sort((a, b) => a.ionosRef.localeCompare(b.ionosRef));
  assert.deepEqual(tokens.map((t) => [t.ionosRef, t.label, t.status]), [['TOK-1', 'found in IONOS', 'active'], ['TOK-OLD', 'found in IONOS', 'expired']]);

  const row = uq.getUser(ws.db, u.id)!;
  assert.equal(decryptWith(ws.key, row.password_enc!), 'user-secret-pw');
  assert.ok(!JSON.stringify(row).includes('user-secret-pw'));
  assert.ok(!JSON.stringify(q.listAuditLog(ws.db, { limit: 1000 }).items).includes('user-secret-pw'));
});

test('adopt imports one S3 key as a credential (no password: no token call)', async () => {
  reset({
    users: { 'U-KEY': { email: 'key@example.com', groups: [], keys: [{ id: 'AKID-K', active: false }] } },
  });
  const u = await adopt.adoptUser(ws, acc, admin, { ionosUserId: 'U-KEY', name: 'key user' });
  assert.ok(!calls.includes('GET /tokens'));
  assert.equal(u.credentials.length, 1);
  assert.deepEqual(
    { kind: u.credentials[0].kind, ref: u.credentials[0].ionosRef, label: u.credentials[0].label, status: u.credentials[0].status, held: u.credentials[0].secretHeld },
    { kind: 's3_key', ref: 'AKID-K', label: 'found in IONOS', status: 'paused', held: false },
  );
  // Not in any group: a new empty tm- group is made for it.
  assert.deepEqual(writes(), ['POST /um/groups', 'POST /um/groups/G-NEW/users']);
});

test("once adopted here, the colleague's workspace cannot adopt it (its group is tm- now)", async () => {
  reset({
    users: { 'U-1G': { email: 'solo@example.com', groups: ['G-SOLO'], keys: [] } },
    groups: { 'G-SOLO': { name: 'tm-Solo App-1234abcd', rights: ALL_FALSE, members: ['U-1G'], shares: [] } },
  });
  await refused(adopt.adoptUser(colleague, colleagueAcc, admin, { ionosUserId: 'U-1G', name: 'stolen' }), 403);
  assert.deepEqual(writes(), []);
  assert.equal(rowsFor(colleague, 'U-1G').length, 0);
});

test('a resource type that failed to load and an unmatched share: 502 naming the type, nothing written', async () => {
  reset({
    users: { 'U-K8S': { email: 'k8s@example.com', groups: ['G-K1', 'G-K2'], keys: [] } },
    groups: {
      'G-K1': { name: 'k1', rights: ALL_FALSE, members: ['U-K8S'], shares: [{ id: 'DC1', edit: true, share: false }] },
      'G-K2': { name: 'k2', rights: ALL_FALSE, members: ['U-K8S'], shares: [{ id: 'K8S-1', edit: true, share: false }] },
    },
    shareable: [{ id: 'DC1', properties: { name: 'dc one' } }],
    fail: { 'GET /k8s?depth=1': 500 },
  });
  await assert.rejects(adopt.adoptUser(ws, acc, admin, { ionosUserId: 'U-K8S', name: 'k8s' }),
    (err: { statusCode?: number; code?: string; message: string }) => {
      assert.equal(err.statusCode, 502);
      assert.equal(err.code, 'RESOURCES_NOT_LOADED');
      assert.match(err.message, /k8s/);
      assert.match(err.message, /Try again/);
      return true;
    });
  assert.deepEqual(writes(), []);
  assert.equal(rowsFor(ws, 'U-K8S').length, 0);
});

test('a user this workspace stopped managing (tm- group) can be adopted again here; the colleague still gets 403', async () => {
  reset({
    users: { 'U-FORMER': { email: 'former@example.com', groups: ['G-FORMER'], keys: [] } },
    groups: { 'G-FORMER': { name: 'tm-old-1234abcd', rights: { s3Privilege: true }, members: ['U-FORMER'], shares: [] } },
  });
  uq.insertUser(ws.db, {
    id: 'former-row', account_id: acc, name: 'old', description: null, ionos_user_id: 'U-FORMER', ionos_group_id: 'G-FORMER',
    email: 'former@example.com', password_enc: null, permissions: '{}', shared_resources: '[]',
    preset_id: null, origin: 'adopted', delete_mode: 'keep_in_ionos', auto_cleanup: 0, status: 'deleted',
  });

  await refused(adopt.adoptUser(colleague, colleagueAcc, admin, { ionosUserId: 'U-FORMER', name: 'theirs' }), 403);
  assert.deepEqual(writes(), []);

  const u = await adopt.adoptUser(ws, acc, admin, { ionosUserId: 'U-FORMER', name: 'back again' });
  assert.notEqual(u.id, 'former-row');
  assert.equal(u.ionosGroupId, 'G-FORMER');
  assert.deepEqual(writes(), ['PUT /um/groups/G-FORMER']);
  assert.equal(uq.getUser(ws.db, 'former-row')!.status, 'deleted'); // history kept
  assert.equal(rowsFor(ws, 'U-FORMER').length, 2);

  // Now active here: adopting once more is a 409.
  await refused(adopt.adoptUser(ws, acc, admin, { ionosUserId: 'U-FORMER', name: 'thrice' }), 409);
});
