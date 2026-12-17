import '../test-setup.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'net';
import { mockIonos, addTestAccount, fakeJwt } from '../test-helpers.js';

type Reply = { status: number; data?: unknown; headers?: Record<string, string> };
const USER_JWT = fakeJwt({ contractNumber: 4000, kid: 'route-kid-1' });
const S3_SECRET = 'S3-SECRET-ROUTES';

/** Set by a test to answer first; cleared by reset(). */
let override: (method: string, url: string) => Reply | undefined = () => undefined;
const calls = mockIonos((method, url) => {
  const o = override(method, url);
  if (o) return o;
  if (method === 'POST' && url === '/um/users') return { status: 201, data: { id: 'U-new' } };
  if (method === 'POST' && url === '/um/groups') return { status: 201, data: { id: 'G-new' } };
  if (method === 'GET' && url === '/tokens/generate') return { status: 200, data: { token: USER_JWT } };
  if (method === 'POST' && /^\/um\/users\/[^/]+\/s3keys$/.test(url)) {
    return { status: 201, data: { id: 'AKID-ROUTES', properties: { secretKey: S3_SECRET } } };
  }
  if (method === 'GET' && /^\/um\/groups\/[^/]+\/users/.test(url)) {
    const gid = url.split('/')[3];
    return { status: 200, data: { items: [{ id: gid.replace(/^G-/, 'U-') }] } };
  }
  const grp = url.match(/^\/um\/groups\/([^/?]+)\?depth=1$/);
  if (method === 'GET' && grp) return { status: 200, data: { id: grp[1], properties: { name: `tm-${grp[1]}` } } };
  const usr = url.match(/^\/um\/users\/(U-[^/?]+)(\/groups)?\?depth=1$/);
  if (method === 'GET' && usr) {
    const id = usr[1].slice(2);
    if (usr[2]) return { status: 200, data: { items: [{ id: `G-${id}`, properties: { name: `tm-G-${id}` } }] } };
    return { status: 200, data: { id: usr[1], properties: { email: `tkn-${id}@c4000.tokenmanager.internal`, active: true } } };
  }
  if (method === 'GET' && url === '/tokens') return { status: 200, data: { tokens: [] } };
  if (method === 'GET' && url.includes('/s3keys')) return { status: 200, data: { items: [] } };
  if (method === 'GET' && url.includes('/shares')) return { status: 200, data: { items: [] } };
  if (method === 'GET' && url.startsWith('/datacenters')) {
    return { status: 200, data: { items: [{ id: 'dc-1', properties: { name: 'Prod', location: 'de/fra' } }] } };
  }
  if (method === 'GET' && (url.startsWith('/k8s') || url.startsWith('/ipblocks') || url.startsWith('/snapshots'))) {
    return { status: 200, data: { items: [] } };
  }
  if (method === 'POST') return { status: 201 };
  return { status: 200 };
});

const { createApp } = await import('../app.js');
const { openWorkspace } = await import('../workspace/registry.js');
const uq = await import('../workspace/users-queries.js');
const { encryptWith } = await import('../services/crypto.js');
const usersSvc = await import('../services/users.js');
const userDelete = await import('../services/user-delete.js');

usersSvc.timing.tokenPropagationMs = 0;
userDelete.timing.sleep = async () => {};

const server = createApp().listen(0);
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
after(() => { server.closeAllConnections(); server.close(); });

const alice = openWorkspace('alice-routes@ionos.com');
const aliceAcc = addTestAccount(alice, 4000);
const aliceOtherAcc = addTestAccount(alice, 4001);
const bob = openWorkspace('bob-routes@ionos.com');
const bobAcc = addTestAccount(bob, 4000);

function seedUser(id: string, accountId = aliceAcc, over: Partial<Parameters<typeof uq.insertUser>[1]> = {}) {
  uq.insertUser(alice.db, {
    id, account_id: accountId, name: id, description: null, ionos_user_id: `U-${id}`, ionos_group_id: `G-${id}`,
    email: `tkn-${id}@c4000.tokenmanager.internal`, password_enc: encryptWith(alice.key, 'pw'),
    permissions: JSON.stringify({ s3Privilege: true }), shared_resources: '[]', preset_id: null, origin: 'created',
    delete_mode: 'delete_in_ionos', auto_cleanup: 1, status: 'active', ...over,
  });
}
seedUser('alice-user');
seedUser('other-acc-user', aliceOtherAcc);

function reset(h: typeof override = () => undefined) {
  calls.length = 0;
  override = h;
}

function call(path: string, user: string, init: RequestInit & { account?: string; csrf?: boolean } = {}) {
  const headers: Record<string, string> = { 'X-Auth-Email': user, 'Content-Type': 'application/json' };
  if (init.csrf !== false) headers['X-Requested-With'] = 'token-manager';
  if (init.account) headers['X-DCD-Account'] = init.account;
  return fetch(`${base}${path}`, { ...init, headers });
}
const asAlice = (path: string, init: RequestInit & { csrf?: boolean } = {}) => call(path, 'alice-routes@ionos.com', { account: aliceAcc, ...init });
const json = (body: unknown) => JSON.stringify(body);

test("Bob cannot read, change or delete Alice's user", async () => {
  reset();
  const bobCall = (path: string, init: RequestInit = {}) => call(path, 'bob-routes@ionos.com', { account: bobAcc, ...init });
  assert.equal((await bobCall('/users/alice-user')).status, 404);
  assert.equal((await bobCall('/users/alice-user', { method: 'PATCH', body: json({ name: 'x' }) })).status, 404);
  assert.equal((await bobCall('/users/alice-user', { method: 'DELETE', body: json({ mode: 'stop_managing' }) })).status, 404);
  assert.equal((await bobCall('/users/alice-user/tokens', { method: 'POST', body: json({}) })).status, 404);
  assert.equal((await bobCall('/users/alice-user/sync', { method: 'POST' })).status, 404);
  // Alice's account id is not Bob's
  const r = await call('/users/alice-user', 'bob-routes@ionos.com', { account: aliceAcc });
  assert.equal(r.status, 404);
  assert.equal((await r.json()).error.code, 'ACCOUNT_NOT_FOUND');
  assert.equal(uq.getUser(alice.db, 'alice-user')!.name, 'alice-user');
  assert.deepEqual(calls, []);
});

test('a user of another account in the same workspace is a 404 under the selected account', async () => {
  reset();
  assert.equal((await asAlice('/users/other-acc-user')).status, 404);
  assert.equal((await asAlice('/users/other-acc-user', { method: 'PATCH', body: json({ name: 'x' }) })).status, 404);
  assert.equal((await asAlice('/users/other-acc-user', { method: 'DELETE', body: json({ mode: 'stop_managing' }) })).status, 404);
  assert.equal(uq.getUser(alice.db, 'other-acc-user')!.status, 'active');
  const ok = await call('/users/other-acc-user', 'alice-routes@ionos.com', { account: aliceOtherAcc });
  assert.equal(ok.status, 200);
});

test('user routes need an account', async () => {
  const r = await call('/users', 'alice-routes@ionos.com');
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error.code, 'ACCOUNT_REQUIRED');
});

test('create without X-Requested-With is refused (403) and calls nothing', async () => {
  reset();
  const r = await asAlice('/users', { method: 'POST', csrf: false, body: json({ name: 'csrf', permissions: {}, sharedResources: [] }) });
  assert.equal(r.status, 403);
  assert.deepEqual(calls, []);
});

let createdId = '';

test('create returns the secrets once; reading the user never shows them', async () => {
  reset();
  const r = await asAlice('/users', {
    method: 'POST',
    body: json({ name: 'App one', permissions: { s3Privilege: true }, sharedResources: [], dcdToken: { label: 'prod' }, s3Key: { label: 'k' } }),
  });
  assert.equal(r.status, 201);
  const body = await r.json();
  assert.equal(body.success, true);
  assert.equal(body.data.secrets.dcdToken, USER_JWT);
  assert.equal(body.data.secrets.s3SecretKey, S3_SECRET);
  assert.equal(body.data.secrets.s3AccessKey, 'AKID-ROUTES');
  createdId = body.data.user.id;
  assert.equal(body.data.user.name, 'App one');

  // ttlSeconds left out: the default (one year) is used
  const token = uq.listCredentials(alice.db, createdId).find((c) => c.kind === 'dcd_token')!;
  assert.equal(token.ttl_seconds, 31536000);

  const one = await (await asAlice(`/users/${createdId}`)).text();
  const list = await (await asAlice('/users')).text();
  for (const text of [one, list]) {
    assert.equal(text.includes(USER_JWT), false);
    assert.equal(text.includes(S3_SECRET), false);
    assert.equal(text.includes('password'), false);
  }
});

test('create checks the body: name, token lifetime, preset, rights', async () => {
  reset();
  const bad = [
    { permissions: {}, sharedResources: [] },
    { name: 'x', permissions: {}, sharedResources: [], dcdToken: { label: '', ttlSeconds: 59 } },
    { name: 'x', permissions: {}, sharedResources: [], dcdToken: { label: '', ttlSeconds: 31536001 } },
    { name: 'x', permissions: {}, sharedResources: [], dcdToken: { label: '', ttlSeconds: 3600.5 } },
    { name: 'x', presetId: 'no-such-preset', permissions: {}, sharedResources: [] },
    { name: 'x', permissions: { notARight: true }, sharedResources: [] },
    { name: 'x', permissions: {}, sharedResources: [{ resourceId: 'r', type: 'server', name: 'n', editPrivilege: false, sharePrivilege: false }] },
  ];
  for (const b of bad) {
    const r = await asAlice('/users', { method: 'POST', body: json(b) });
    assert.equal(r.status, 400, JSON.stringify(b));
    assert.equal((await r.json()).error.code, 'VALIDATION_ERROR');
  }
  assert.deepEqual(calls, []);
});

test('GET one user never calls IONOS and says when the sync check is stale', async () => {
  reset();
  const never = await (await asAlice('/users/alice-user')).json();
  assert.equal(never.data.syncStale, true);
  assert.ok(Array.isArray(never.data.drift));

  uq.updateUser(alice.db, 'alice-user', { last_sync_at: new Date(Date.now() - 2 * 3600_000).toISOString() });
  assert.equal((await (await asAlice('/users/alice-user')).json()).data.syncStale, true);

  uq.updateUser(alice.db, 'alice-user', { last_sync_at: new Date().toISOString() });
  assert.equal((await (await asAlice('/users/alice-user')).json()).data.syncStale, false);
  assert.deepEqual(calls, []);
  assert.match(never.data.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
});

test('list: filters, paging, no drift detail; stats and CSV export', async () => {
  seedUser('drifty');
  uq.updateUser(alice.db, 'drifty', { sync_state: JSON.stringify([{ id: 'rights', kind: 'rights', message: 'm', canAccept: true, canReapply: true }]) });
  const list = (await (await asAlice('/users?limit=1&page=1')).json()).data;
  assert.equal(list.items.length, 1);
  assert.ok(list.total >= 3);
  assert.equal('drift' in list.items[0], false);
  assert.equal(typeof list.items[0].driftCount, 'number');

  const drift = (await (await asAlice('/users?drift=true')).json()).data;
  assert.deepEqual(drift.items.map((u: { id: string }) => u.id), ['drifty']);
  assert.equal(drift.items[0].driftCount, 1);
  const search = (await (await asAlice('/users?search=App%20one')).json()).data;
  assert.deepEqual(search.items.map((u: { id: string }) => u.id), [createdId]);
  const expiring = (await (await asAlice('/users?expiring=400')).json()).data;
  assert.deepEqual(expiring.items.map((u: { id: string }) => u.id), [createdId]);

  const stats = (await (await asAlice('/users/stats')).json()).data;
  assert.equal(stats.drift, 1);
  assert.equal(stats.s3Active, 1);

  const csv = await asAlice('/users/export');
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type') ?? '', /text\/csv/);
  const text = await csv.text();
  const lines = text.split('\n');
  assert.equal(lines[0], '"Name","Email","Preset","Rights","Tokens","S3 keys","Next expiry"');
  assert.ok(lines.some((l) => l.startsWith('"App one"') && l.includes('"s3Privilege"') && l.includes('"1","1"')));
  assert.equal(text.includes('other-acc-user'), false);
});

test('PATCH changes meta and access; an empty body is refused', async () => {
  reset((method, url) => (method === 'GET' && url === '/um/groups/G-alice-user?depth=1'
    ? { status: 200, data: { id: 'G-alice-user', properties: { name: 'tm-G-alice-user', s3Privilege: true } } } : undefined));
  const r = await asAlice('/users/alice-user', { method: 'PATCH', body: json({ name: 'Renamed', autoCleanup: false, permissions: { reserveIp: true } }) });
  assert.equal(r.status, 200);
  const u = (await r.json()).data;
  assert.equal(u.name, 'Renamed');
  assert.equal(u.autoCleanup, false);
  assert.equal(u.permissions.reserveIp, true);
  assert.equal(u.permissions.s3Privilege, false);
  assert.ok(calls.includes('PUT /um/groups/G-alice-user'));

  reset();
  assert.equal((await asAlice('/users/alice-user', { method: 'PATCH', body: json({}) })).status, 400);
  assert.equal((await asAlice('/users/alice-user', { method: 'PATCH', body: json({ deleteMode: 'nope' }) })).status, 400);
  assert.deepEqual(calls, []);
});

test('credentials: add and remove a token; add, pause and remove an S3 key', async () => {
  reset();
  const t = await asAlice('/users/alice-user/tokens', { method: 'POST', body: json({ label: 'ci', ttlSeconds: 3600 }) });
  assert.equal(t.status, 201);
  const tb = (await t.json()).data;
  assert.equal(tb.token, USER_JWT);
  assert.equal(tb.credential.kind, 'dcd_token');

  const k = await asAlice('/users/alice-user/s3keys', { method: 'POST', body: json({ label: 'backup' }) });
  assert.equal(k.status, 201);
  const kb = (await k.json()).data;
  assert.equal(kb.secretKey, S3_SECRET);

  // a credential id under the wrong kind or the wrong user is a 404
  assert.equal((await asAlice(`/users/alice-user/tokens/${kb.credential.id}`, { method: 'DELETE' })).status, 404);
  assert.equal((await asAlice(`/users/${createdId}/s3keys/${kb.credential.id}`, { method: 'DELETE' })).status, 404);

  const p = await asAlice(`/users/alice-user/s3keys/${kb.credential.id}`, { method: 'PATCH', body: json({ paused: true }) });
  assert.equal(p.status, 200);
  assert.equal((await p.json()).data.status, 'paused');
  assert.equal((await asAlice(`/users/alice-user/s3keys/${kb.credential.id}`, { method: 'PATCH', body: json({}) })).status, 400);

  assert.equal((await asAlice(`/users/alice-user/s3keys/${kb.credential.id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await asAlice(`/users/alice-user/tokens/${tb.credential.id}`, { method: 'DELETE' })).status, 200);
  assert.equal(uq.getCredential(alice.db, kb.credential.id)!.status, 'revoked');
  assert.equal(uq.getCredential(alice.db, tb.credential.id)!.status, 'revoked');
  assert.ok(calls.includes('DELETE /tokens/route-kid-1'));
  assert.ok(calls.includes('DELETE /um/users/U-alice-user/s3keys/AKID-ROUTES'));
});

test('sync, resolve and sync-all are wired', async () => {
  reset();
  const s = await asAlice('/users/alice-user/sync', { method: 'POST' });
  assert.equal(s.status, 200);
  const u = (await s.json()).data;
  assert.ok(u.lastSyncAt);
  assert.equal(u.syncStale, false);

  const bad = await asAlice('/users/alice-user/sync/resolve', { method: 'POST', body: json({ driftId: 'nope', action: 'accept' }) });
  assert.equal(bad.status, 409);
  assert.equal((await asAlice('/users/alice-user/sync/resolve', { method: 'POST', body: json({ driftId: 'x', action: 'maybe' }) })).status, 400);

  const all = await asAlice('/users/sync-all', { method: 'POST' });
  assert.equal(all.status, 200);
  assert.equal(typeof (await all.json()).data.checked, 'number');
});

test('delete: preview, then refused without the phrase when buckets cannot be verified (5 keys), done with it', async () => {
  seedUser('full-keys');
  const fiveKeys = (method: string, url: string): Reply | undefined =>
    method === 'GET' && url === '/um/users/U-full-keys/s3keys?depth=1'
      ? { status: 200, data: { items: [1, 2, 3, 4, 5].map((i) => ({ id: `K${i}`, properties: { active: true } })) } }
      : undefined;
  reset(fiveKeys);
  const prev = await asAlice('/users/full-keys/delete-preview');
  assert.equal(prev.status, 200);
  const pb = (await prev.json()).data;
  assert.equal(pb.needsPhrase, true);
  assert.equal(pb.bucketCheck.verified, false);

  const no = await asAlice('/users/full-keys', { method: 'DELETE', body: json({ mode: 'delete_in_ionos' }) });
  assert.equal(no.status, 400);
  assert.equal((await no.json()).error.code, 'PHRASE_REQUIRED');
  assert.equal(uq.getUser(alice.db, 'full-keys')!.status, 'active');
  assert.ok(!calls.includes('DELETE /um/users/U-full-keys'));

  assert.equal((await asAlice('/users/full-keys', { method: 'DELETE', body: json({ mode: 'bogus' }) })).status, 400);

  const yes = await asAlice('/users/full-keys', {
    method: 'DELETE', body: json({ mode: 'delete_in_ionos', phrase: 'I ACCEPT THE RISK OF LOSING THE BUCKETS' }),
  });
  assert.equal(yes.status, 200);
  assert.equal(uq.getUser(alice.db, 'full-keys')!.status, 'deleted');
  assert.ok(calls.includes('DELETE /um/users/U-full-keys'));
});

test('stop managing changes nothing in IONOS', async () => {
  seedUser('stop-me');
  reset();
  const r = await asAlice('/users/stop-me', { method: 'DELETE', body: json({ mode: 'stop_managing' }) });
  assert.equal(r.status, 200);
  assert.equal(uq.getUser(alice.db, 'stop-me')!.status, 'deleted');
  assert.deepEqual(calls, []);
});

test('own group is wired', async () => {
  reset();
  const r = await asAlice(`/users/${createdId}/own-group`, { method: 'POST' });
  assert.equal(r.status, 200);
  assert.ok(calls.includes('POST /um/groups'));
});

test('adopt is wired under the account routes and checks the body', async () => {
  reset((method, url) => {
    if (method === 'GET' && url === '/um/users/ext-1?depth=1') {
      return { status: 200, data: { id: 'ext-1', properties: { email: 'ext@example.com', firstname: '', lastname: '', administrator: false, active: true } } };
    }
    if (method === 'GET' && url === '/um/users/ext-1/groups?depth=1') return { status: 200, data: { items: [] } };
    return undefined;
  });
  assert.equal((await asAlice('/account/users/ext-1/adopt', { method: 'POST', body: json({}) })).status, 400);
  const r = await asAlice('/account/users/ext-1/adopt', { method: 'POST', body: json({ name: 'External one' }) });
  assert.equal(r.status, 201);
  const u = (await r.json()).data;
  assert.equal(u.ionosUserId, 'ext-1');
  assert.equal(u.origin, 'adopted');
});

test('shareable resources come with warnings', async () => {
  reset((method, url) => (method === 'GET' && url.startsWith('/k8s') ? { status: 500 } : undefined));
  const warn = console.warn;
  console.warn = () => {};
  try {
    const r = await asAlice('/resources/shareable');
    assert.equal(r.status, 200);
    const d = (await r.json()).data;
    assert.deepEqual(d.items, [{ id: 'dc-1', type: 'datacenter', name: 'Prod', location: 'de/fra' }]);
    assert.equal(d.warnings.length, 1);
  } finally {
    console.warn = warn;
  }
});

test('the old /api/tokens routes are gone', async () => {
  for (const [method, path] of [['GET', '/tokens'], ['GET', '/tokens/alice-user'], ['POST', '/tokens'], ['DELETE', '/tokens/alice-user']]) {
    const r = await asAlice(path, { method, body: method === 'GET' ? undefined : '{}' });
    assert.equal(r.status, 404, `${method} ${path}`);
    assert.equal((await r.json()).error.code, 'NOT_FOUND');
  }
});
