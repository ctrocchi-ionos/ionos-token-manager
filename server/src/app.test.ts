import './test-setup.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'net';
import { mockIonos, addTestAccount, fakeJwt } from './test-helpers.js';

/** Set by a test to make IONOS answer differently; cleared after use. */
type Reply = { status: number; data?: unknown };
let ionosOverride: ((method: string, url: string) => Reply | Promise<Reply> | undefined) | undefined;
const calls = mockIonos((method, url) => {
  const over = ionosOverride?.(method, url);
  if (over) return over;
  // Contract 1000: alice's tool user "u" (group tm-…), a colleague's tkn- user, a user in a colleague's tm- group, a plain user.
  const ionosUsers: Record<string, { email: string; groups: string[] }> = {
    u: { email: 'e@c1000.tokenmanager.internal', groups: ['tm-secret-name-1234abcd'] },
    'colleague-user': { email: 'tkn-abcd1234@c1000.tokenmanager.internal', groups: [] },
    'tm-member': { email: 'jane@example.com', groups: ['devs', 'tm-x'] },
    plain: { email: 'joe@example.com', groups: ['devs'] },
    former: { email: 'tkn-0000beef@c1000.tokenmanager.internal', groups: ['tm-old-0000beef'] }, // alice stopped managing it
  };
  const userView = (id: string) => ({ id, properties: { email: ionosUsers[id].email, firstname: '', lastname: '', administrator: false, active: true } });
  if (method === 'GET' && url === '/um/users?depth=1') return { status: 200, data: { items: Object.keys(ionosUsers).map(userView) } };
  const m = url.match(/^\/um\/users\/([^/?]+)(\/groups)?\?depth=1$/);
  if (method === 'GET' && m && ionosUsers[m[1]]) {
    if (!m[2]) return { status: 200, data: userView(m[1]) };
    return { status: 200, data: { items: ionosUsers[m[1]].groups.map((name, i) => ({ id: `${m[1]}-g${i}`, properties: { name } })) } };
  }
  if (method === 'GET' && url === '/tokens') return { status: 200, data: { tokens: [] } };
  return { status: 200 };
});
const { createApp } = await import('./app.js');
const { openWorkspace, closeIdleWorkspaces, isWorkspaceOpen, IDLE_CLOSE_MS } = await import('./workspace/registry.js');
const q = await import('./workspace/queries.js');
const users = await import('./workspace/users-queries.js');
const { encryptWith } = await import('./services/crypto.js');

const server = createApp().listen(0);
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
after(() => { server.closeAllConnections(); server.close(); });

const alice = openWorkspace('alice@ionos.com');
const aliceAcc = addTestAccount(alice, 1000);
users.insertUser(alice.db, {
  id: 'alice-token', account_id: aliceAcc, name: 'secret-name', description: null, ionos_user_id: 'u', ionos_group_id: 'g',
  email: 'e@c1000.tokenmanager.internal', password_enc: encryptWith(alice.key, 'pw'), permissions: '{}', shared_resources: '[]',
  preset_id: null, origin: 'created', delete_mode: 'delete_in_ionos', auto_cleanup: 1, status: 'active',
});
users.insertUser(alice.db, {
  id: 'alice-former', account_id: aliceAcc, name: 'stopped', description: null, ionos_user_id: 'former', ionos_group_id: 'former-g0',
  email: 'tkn-0000beef@c1000.tokenmanager.internal', password_enc: null, permissions: '{}', shared_resources: '[]',
  preset_id: null, origin: 'created', delete_mode: 'keep_in_ionos', auto_cleanup: 1, status: 'deleted',
});
users.insertCredential(alice.db, {
  id: 'alice-token-cred', user_id: 'alice-token', kind: 'dcd_token', label: '', ionos_ref: 't', ttl_seconds: 60,
  expires_at: new Date(Date.now() + 3600_000).toISOString(), status: 'active',
});

function call(path: string, user: string, init: RequestInit & { account?: string } = {}) {
  const headers: Record<string, string> = { 'X-Auth-Email': user, 'X-Requested-With': 'token-manager', 'Content-Type': 'application/json' };
  if (init.account) headers['X-DCD-Account'] = init.account;
  return fetch(`${base}${path}`, { ...init, headers });
}

test('health is open and unchanged', async () => {
  const r = await fetch(`${base}/admin/health`);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { success: true, data: { status: 'ok', dbConnected: true } });
});

test("Bob cannot use Alice's account id", async () => {
  const r = await call('/users', 'bob@ionos.com', { account: aliceAcc });
  assert.equal(r.status, 404);
  assert.equal((await r.json()).error.code, 'ACCOUNT_NOT_FOUND');
  const one = await call('/users/alice-token', 'bob@ionos.com', { account: aliceAcc });
  assert.equal(one.status, 404);
  assert.equal((await one.json()).error.code, 'ACCOUNT_NOT_FOUND');
});

test('Bob sees no accounts, no audit, only built-in templates', async () => {
  assert.deepEqual((await (await call('/dcd-accounts', 'bob@ionos.com')).json()).data, []);
  assert.equal((await (await call('/audit', 'bob@ionos.com')).json()).pagination.total, 0);
  const templates = (await (await call('/templates', 'bob@ionos.com')).json()).data;
  assert.ok(templates.every((t: { isBuiltin: boolean }) => t.isBuiltin));
});

test('Alice sees her users through her account', async () => {
  const body = await (await call('/users?status=active', 'alice@ionos.com', { account: aliceAcc })).json();
  assert.deepEqual(body.data.items.map((u: { id: string }) => u.id), ['alice-token']);
});

test('user routes that need an account say so', async () => {
  const r = await call('/users', 'alice@ionos.com');
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error.code, 'ACCOUNT_REQUIRED');
});

test('add DCD account over HTTP, then list it', async () => {
  const r = await call('/dcd-accounts', 'carol@ionos.com', { method: 'POST', body: JSON.stringify({ label: 'Lab', token: fakeJwt({ contractNumber: 2000 }) }) });
  assert.equal(r.status, 201);
  const list = (await (await call('/dcd-accounts', 'carol@ionos.com')).json()).data;
  assert.equal(list.length, 1);
  assert.equal(list[0].label, 'Lab');
  assert.equal(JSON.stringify(list).includes('token_enc'), false);
});

test('only the datacenters and shareable resource routes exist', async () => {
  for (const path of ['/resources/all', '/resources/..%2Fusers', '/resources/servers']) {
    const r = await call(path, 'alice@ionos.com', { account: aliceAcc });
    assert.equal(r.status, 404, path);
    assert.equal((await r.json()).error.code, 'NOT_FOUND', path);
  }
});

test('renaming a template to a name already in use is a 400, not a server error', async () => {
  const mk = async (name: string) => (await (await call('/templates', 'alice@ionos.com', {
    method: 'POST', body: JSON.stringify({ name, permissions: { s3Privilege: true } }),
  })).json()).data;
  const a = await mk('rename-a');
  await mk('rename-b');
  const r = await call(`/templates/${a.id}`, 'alice@ionos.com', { method: 'PUT', body: JSON.stringify({ name: 'rename-b' }) });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error.message, /already exists/);
  const same = await call(`/templates/${a.id}`, 'alice@ionos.com', { method: 'PUT', body: JSON.stringify({ name: 'rename-a', description: 'x' }) });
  assert.equal(same.status, 200); // keeping its own name is fine
});

test('timestamps reach the browser as UTC with a zone', async () => {
  const user = (await (await call('/users/alice-token', 'alice@ionos.com', { account: aliceAcc })).json()).data;
  assert.match(user.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
  const audit = (await (await call('/audit', 'alice@ionos.com')).json()).data;
  assert.ok(audit.length > 0 && audit.every((e: { createdAt: string }) => e.createdAt.endsWith('Z')));
  const accounts = (await (await call('/dcd-accounts', 'alice@ionos.com')).json()).data;
  assert.ok(accounts[0].updatedAt.endsWith('Z'));
});

test("a colleague's token sub-user (same contract, other workspace) cannot be deleted as 'external'", async () => {
  const r = await call('/account/external-users/colleague-user', 'alice@ionos.com', { method: 'DELETE', account: aliceAcc });
  assert.equal(r.status, 403);
  assert.ok(!calls.some((c) => c.startsWith('DELETE /um/users/colleague-user')));
});

test("a user in a colleague's tm- group (normal email) cannot be deleted as 'external'", async () => {
  const r = await call('/account/external-users/tm-member', 'alice@ionos.com', { method: 'DELETE', account: aliceAcc });
  assert.equal(r.status, 403);
  assert.equal((await r.json()).error.code, 'MANAGED_ELSEWHERE');
  assert.ok(!calls.some((c) => c.startsWith('DELETE /um/users/tm-member')));
});

test('a plain external user can still be deleted', async () => {
  const r = await call('/account/external-users/plain', 'alice@ionos.com', { method: 'DELETE', account: aliceAcc });
  assert.equal(r.status, 200);
  assert.ok(calls.includes('DELETE /um/users/plain'));
});

test('account users: managed here, managed elsewhere (tkn- email or tm- group), external; the same user is "managed elsewhere" for a colleague', async () => {
  const categories = async (user: string, account: string) => {
    const body = await (await call('/account/users', user, { account })).json();
    return {
      byId: Object.fromEntries(body.data.users.map((u: { ionosUserId: string; category: string }) => [u.ionosUserId, u.category])),
      summary: body.data.summary,
    };
  };
  const a = await categories('alice@ionos.com', aliceAcc);
  assert.deepEqual(a.byId, {
    u: 'managed', 'colleague-user': 'managed_elsewhere', 'tm-member': 'managed_elsewhere', plain: 'external', former: 'external',
  });
  assert.deepEqual(a.summary, { total: 5, admin: 0, managed: 1, managed_elsewhere: 2, external: 2 });

  const dave = openWorkspace('dave@ionos.com');
  const daveAcc = addTestAccount(dave, 1000);
  const d = await categories('dave@ionos.com', daveAcc);
  assert.deepEqual(d.byId, {
    u: 'managed_elsewhere', 'colleague-user': 'managed_elsewhere', 'tm-member': 'managed_elsewhere', plain: 'external', former: 'managed_elsewhere',
  });

  // ...and dave cannot delete alice's user from his workspace.
  const r = await call('/account/external-users/u', 'dave@ionos.com', { method: 'DELETE', account: daveAcc });
  assert.equal(r.status, 403);
  assert.ok(!calls.some((c) => c.startsWith('DELETE /um/users/u')));

  // A user alice stopped managing: dave may not delete it, alice may.
  const daveDel = await call('/account/external-users/former', 'dave@ionos.com', { method: 'DELETE', account: daveAcc });
  assert.equal(daveDel.status, 403);
  assert.ok(!calls.includes('DELETE /um/users/former'));
  const aliceDel = await call('/account/external-users/former', 'alice@ionos.com', { method: 'DELETE', account: aliceAcc });
  assert.equal(aliceDel.status, 200);
  assert.ok(calls.includes('DELETE /um/users/former'));
});

test('account users: group lookups run at most 5 at a time; a failed lookup marks that user managed elsewhere', async () => {
  const ids = Array.from({ length: 12 }, (_, i) => `ext-${i}`);
  let inFlight = 0;
  let maxInFlight = 0;
  ionosOverride = (method, url) => {
    if (method === 'GET' && url === '/um/users?depth=1') {
      return { status: 200, data: { items: ids.map((id) => ({ id, properties: { email: `${id}@example.com`, firstname: '', lastname: '', administrator: false, active: true } })) } };
    }
    const m = url.match(/^\/um\/users\/(ext-\d+)\/groups\?depth=1$/);
    if (method === 'GET' && m) {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise<Reply>((r) => setTimeout(() => {
        inFlight--;
        r(m[1] === 'ext-3' ? { status: 500 } : { status: 200, data: { items: [{ id: 'g', properties: { name: 'devs' } }] } });
      }, 5));
    }
    return undefined;
  };
  try {
    const r = await call('/account/users', 'alice@ionos.com', { account: aliceAcc });
    assert.equal(r.status, 200);
    const byId = Object.fromEntries((await r.json()).data.users.map((u: { ionosUserId: string; category: string }) => [u.ionosUserId, u.category]));
    assert.equal(byId['ext-3'], 'managed_elsewhere');
    assert.equal(byId['ext-4'], 'external');
    assert.ok(maxInFlight <= 5 && maxInFlight > 1, `max in flight ${maxInFlight}`);
  } finally {
    ionosOverride = undefined;
  }
});

test('backup and restore endpoints are gone', async () => {
  const key = await call('/admin/backup/key', 'alice@ionos.com');
  assert.equal(key.status, 404);
  assert.equal((await key.json()).error.code, 'NOT_FOUND');
  const restore = await call('/admin/restore', 'alice@ionos.com', { method: 'POST', body: '{}' });
  assert.equal(restore.status, 404);
  assert.equal((await restore.json()).error.code, 'NOT_FOUND');
});

test('my key and my database download, and the database restores over HTTP (upload larger than the 1mb JSON limit)', async () => {
  const key = await call('/backup/key', 'alice@ionos.com');
  assert.equal(key.status, 200);
  assert.match(key.headers.get('content-disposition') ?? '', /tokenmanager-my-key\.key/);
  const keyHex = await key.text();
  assert.match(keyHex, /^[0-9a-f]{64}$/);

  const db = await call('/backup/db', 'alice@ionos.com');
  assert.equal(db.status, 200);
  assert.match(db.headers.get('content-disposition') ?? '', /tokenmanager-my-backup-\d{4}-\d{2}-\d{2}\.db/);
  const bytes = Buffer.from(await db.arrayBuffer());

  const ok = await call('/backup/restore', 'alice@ionos.com', { method: 'POST', body: JSON.stringify({ db: bytes.toString('base64'), key: keyHex }) });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).data.format, 'workspace');

  const big = await call('/backup/restore', 'alice@ionos.com', { method: 'POST', body: JSON.stringify({ db: 'A'.repeat(2_000_000), key: keyHex }) });
  assert.equal(big.status, 400); // reaches the restore code (not a backup), not a 413 from the 1mb limit
  assert.equal((await big.json()).error.code, 'VALIDATION_ERROR');

  const other = await call('/backup/restore', 'bob@ionos.com', { method: 'POST', body: JSON.stringify({ db: bytes.toString('base64'), key: keyHex }) });
  assert.equal(other.status, 403);
  assert.equal((await call('/users/alice-token', 'alice@ionos.com', { account: aliceAcc })).status, 200);
});

async function downloadBackup(user: string): Promise<string> {
  const key = await (await call('/backup/key', user)).text();
  const db = Buffer.from(await (await call('/backup/db', user)).arrayBuffer());
  return JSON.stringify({ db: db.toString('base64'), key });
}

test('restore is refused with 409 while a newer user still exists in IONOS', async () => {
  const backup = await downloadBackup('alice@ionos.com');
  users.insertUser(alice.db, {
    id: 'after-backup', account_id: aliceAcc, name: 'made-later', description: null, ionos_user_id: 'u5', ionos_group_id: 'g5',
    email: 'e5@c1000.tokenmanager.internal', password_enc: encryptWith(alice.key, 'pw'), permissions: '{}', shared_resources: '[]',
    preset_id: null, origin: 'created', delete_mode: 'delete_in_ionos', auto_cleanup: 1, status: 'active',
  });
  const r = await call('/backup/restore', 'alice@ionos.com', { method: 'POST', body: backup });
  assert.equal(r.status, 409);
  const body = await r.json();
  assert.equal(body.success, false);
  assert.equal(body.error.code, 'RESTORE_WOULD_ORPHAN');
  assert.deepEqual(body.error.details.users, [{ id: 'after-backup', name: 'made-later' }]);
  assert.equal((await call('/users/after-backup', 'alice@ionos.com', { account: aliceAcc })).status, 200); // nothing changed
});

test('a user with no DCD account can restore their backup (fresh copy of the app)', async () => {
  const erin = openWorkspace('erin@ionos.com');
  const acc = addTestAccount(erin, 2500);
  const backup = await downloadBackup('erin@ionos.com');
  q.deleteAccount(erin.db, acc); // as on a fresh copy: no account yet
  assert.deepEqual((await (await call('/dcd-accounts', 'erin@ionos.com')).json()).data, []);

  const r = await call('/backup/restore', 'erin@ionos.com', { method: 'POST', body: backup });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).data.accounts, 1);
  assert.equal((await (await call('/dcd-accounts', 'erin@ionos.com')).json()).data.length, 1);
});

test('an IONOS 401 reaches the browser as an IONOS error (502), never as "Malformed request" or a sign-in failure', async () => {
  ionosOverride = () => ({ status: 401 });
  const warn = console.warn;
  console.warn = () => {}; // the [IONOS] warning is expected here
  try {
    const r = await call('/account/users', 'alice@ionos.com', { account: aliceAcc });
    assert.equal(r.status, 502);
    const body = await r.json();
    assert.equal(body.error.code, 'IONOS_API_ERROR');
    assert.equal(body.error.details.ionosStatus, 401);
    assert.match(body.error.message, /IONOS refused the request \(HTTP 401\)/);

    ionosOverride = () => ({ status: 404 });
    const gone = await call('/account/external-users/someone-gone', 'alice@ionos.com', { method: 'DELETE', account: aliceAcc });
    assert.equal(gone.status, 502);
    assert.equal((await gone.json()).error.details.ionosStatus, 404);

    ionosOverride = () => ({ status: 0 }); // IONOS never answered
    const down = await call('/resources/datacenters', 'alice@ionos.com', { account: aliceAcc });
    assert.equal(down.status, 502);
    assert.equal((await down.json()).error.code, 'IONOS_UNREACHABLE');
  } finally {
    ionosOverride = undefined;
    console.warn = warn;
  }
});

test('malformed JSON and oversized bodies still get their own 4xx answers', async () => {
  const bad = await call('/templates', 'alice@ionos.com', { method: 'POST', body: '{"name": ' });
  assert.equal(bad.status, 400);
  assert.deepEqual((await bad.json()).error, { code: 'BAD_REQUEST', message: 'Malformed request' });
  const big = await call('/templates', 'alice@ionos.com', { method: 'POST', body: JSON.stringify({ name: 'x'.repeat(1_100_000) }) });
  assert.equal(big.status, 413);
  assert.equal((await big.json()).error.code, 'PAYLOAD_TOO_LARGE');
});

test('a badly encoded URL is a 400, not a server error', async () => {
  const r = await call('/users/%E0%A4%A', 'alice@ionos.com', { account: aliceAcc });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error.code, 'BAD_REQUEST');
});

test('the restore upload limit follows routing: a trailing slash or other letter case is not cut at 1mb', async () => {
  const keyHex = await (await call('/backup/key', 'alice@ionos.com')).text();
  for (const path of ['/backup/restore/', '/Backup/Restore']) {
    const r = await call(path, 'alice@ionos.com', { method: 'POST', body: JSON.stringify({ db: 'A'.repeat(2_000_000), key: keyHex }) });
    assert.equal(r.status, 400, path); // reaches the restore code (not a backup), not a 413
    assert.equal((await r.json()).error.code, 'VALIDATION_ERROR', path);
  }
});

test('a request body is not read before sign-in', async () => {
  const r = await fetch(`${base}/templates`, {
    method: 'POST', headers: { 'X-Requested-With': 'token-manager', 'Content-Type': 'application/json' }, body: '{"broken": ',
  });
  assert.equal(r.status, 401); // refused for identity, not parsed (which would answer 400)
});

test('finished requests release the workspace, so an idle one can close (keep this test last)', async () => {
  assert.equal((await call('/users', 'alice@ionos.com', { account: aliceAcc })).status, 200); // sync route
  assert.equal((await call('/users/nope/sync', 'alice@ionos.com', { method: 'POST', account: aliceAcc })).status, 404); // async route, failing
  closeIdleWorkspaces(Date.now() + IDLE_CLOSE_MS + 1000);
  assert.equal(isWorkspaceOpen('alice@ionos.com'), false);
});
