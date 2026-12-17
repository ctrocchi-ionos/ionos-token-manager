import '../test-setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mockIonos, addTestAccount, fakeJwt } from '../test-helpers.js';

type Reply = { status: number; data?: unknown; headers?: Record<string, string> };
type Handler = (method: string, url: string, body?: unknown) => Reply | undefined;

const userJwt = fakeJwt({ contractNumber: 300, kid: 'tok-kid-1' });
let override: Handler = () => undefined;
const bodies: Array<{ call: string; body: unknown }> = [];

/** Happy IONOS: every call succeeds; `override` may answer first. */
const calls = mockIonos((method, url, body) => {
  bodies.push({ call: `${method} ${url}`, body });
  const o = override(method, url, body);
  if (o) return o;
  if (method === 'POST' && url === '/um/users') return { status: 201, data: { id: 'U1' } };
  if (method === 'POST' && url === '/um/groups') return { status: 201, data: { id: 'G1' } };
  if (method === 'GET' && url === '/tokens/generate') return { status: 200, data: { token: userJwt } };
  if (method === 'POST' && /^\/um\/users\/[^/]+\/s3keys$/.test(url)) {
    return { status: 201, data: { id: 'AKID-1', properties: { secretKey: 'S3-SECRET-1' } } };
  }
  if (method === 'GET' && url.endsWith('/users')) return { status: 200, data: { items: [{ id: 'U1' }] } };
  if (method === 'GET' && url.startsWith('/um/groups/') && url.endsWith('?depth=1') && !url.includes('/shares')) {
    return { status: 200, data: { id: 'G1', properties: { name: 'tm-app-1234abcd' } } };
  }
  if (method === 'GET' && url.includes('/shares')) return { status: 200, data: { items: [] } };
  if (method === 'GET' && url.includes('/s3keys')) return { status: 200, data: { items: [] } };
  if (method === 'POST') return { status: 201 };
  return { status: 200 };
});

const { openWorkspace } = await import('../workspace/registry.js');
const q = await import('../workspace/queries.js');
const uq = await import('../workspace/users-queries.js');
const { encryptWith } = await import('./crypto.js');
const svc = await import('./users.js');
const { userLockKey } = await import('./user-lock.js');

svc.timing.tokenPropagationMs = 0;

const ws = openWorkspace('users-svc@ionos.com');
const acc = addTestAccount(ws, 300);
const admin = fakeJwt({ contractNumber: 300 });

function reset(h: Handler = () => undefined) {
  calls.length = 0;
  bodies.length = 0;
  override = h;
}

/** A user row straight in the DB (IONOS user U-<id>, group G-<id>). */
function seedUser(id: string, opts: { password?: string | null; shares?: unknown[]; presetId?: string | null } = {}) {
  uq.insertUser(ws.db, {
    id, account_id: acc, name: id, description: null, ionos_user_id: `U-${id}`, ionos_group_id: `G-${id}`,
    email: `tkn-${id}@c300.tokenmanager.internal`,
    password_enc: opts.password === null ? null : encryptWith(ws.key, opts.password ?? 'pw'),
    permissions: JSON.stringify({ s3Privilege: true }), shared_resources: JSON.stringify(opts.shares ?? []),
    preset_id: opts.presetId ?? null, origin: 'created', delete_mode: 'delete_in_ionos', auto_cleanup: 1, status: 'active',
  });
}

function auditText(): string {
  return JSON.stringify(q.listAuditLog(ws.db, { limit: 1000 }).items);
}

const DC = { resourceId: 'DC1', type: 'datacenter', name: 'dev dc', editPrivilege: true, sharePrivilege: false };

test('create VDC Operator with 1 DC (edit) + token: IONOS calls in order, secrets returned once, none in audit or DB', async () => {
  reset();
  const r = await svc.createUser(ws, acc, admin, {
    name: 'app-dev', presetId: 'vdc-operator', permissions: { createK8sCluster: true },
    sharedResources: [DC], dcdToken: { label: 'prod app', ttlSeconds: 3600 },
  });

  const order = calls.filter((c) => !c.startsWith('GET /um'));
  assert.deepEqual(order, [
    'POST /um/users',
    'POST /um/groups',
    'POST /um/groups/G1/users',
    'POST /um/groups/G1/shares/DC1',
    'GET /tokens/generate',
  ]);
  assert.equal(r.secrets.dcdToken, userJwt);
  assert.equal(r.secrets.s3SecretKey, undefined);

  const groupBody = bodies.find((b) => b.call === 'POST /um/groups')!.body as { properties: Record<string, unknown> };
  assert.match(String(groupBody.properties.name), /^tm-app-dev-[0-9a-f]{8}$/);
  assert.equal(Object.keys(groupBody.properties).length, 30); // name + all 29 rights
  assert.equal(groupBody.properties.createK8sCluster, true);
  assert.equal(groupBody.properties.createDataCenter, false);
  const shareBody = bodies.find((b) => b.call === 'POST /um/groups/G1/shares/DC1')!.body;
  assert.deepEqual(shareBody, { properties: { editPrivilege: true, sharePrivilege: false } });

  assert.match(r.user.email, /^tkn-[0-9a-f]{8}@c300\.tokenmanager\.internal$/);
  assert.equal(r.user.ionosUserId, 'U1');
  assert.equal(r.user.ionosGroupId, 'G1');
  assert.equal(r.user.origin, 'created');
  assert.equal(r.user.presetId, 'vdc-operator');
  assert.equal(r.user.hasPassword, true);
  assert.equal(r.user.credentials.length, 1);
  assert.equal(r.user.credentials[0].kind, 'dcd_token');
  assert.equal(r.user.credentials[0].ionosRef, 'tok-kid-1');
  assert.equal(r.user.credentials[0].secretHeld, false);

  const password = (bodies.find((b) => b.call === 'POST /um/users')!.body as any).properties.password as string;
  assert.equal(password.length, 32);
  const audit = auditText();
  assert.ok(audit.includes('user.create'));
  for (const secret of [userJwt, password]) {
    assert.ok(!audit.includes(secret), 'secret leaked into audit');
    assert.ok(!JSON.stringify(uq.getUser(ws.db, r.user.id)).includes(secret), 'secret stored in plain text');
    assert.ok(!JSON.stringify(uq.listCredentials(ws.db, r.user.id)).includes(secret), 'secret in credentials');
  }
});

test('IONOS answers 202 + Location on every step: each one is polled until DONE and the create completes', async () => {
  reset((method, url) => {
    if (url.startsWith('https://api.ionos.com/cloudapi/v6/requests/')) {
      return { status: 200, data: { metadata: { status: 'DONE' } } };
    }
    const loc = { location: `https://api.ionos.com/cloudapi/v6/requests/${calls.length}/status` };
    if (method === 'POST' && url === '/um/users') return { status: 202, data: { id: 'U1' }, headers: loc };
    if (method === 'POST' && url === '/um/groups') return { status: 202, data: { id: 'G1' }, headers: loc };
    if (method === 'POST' && url === '/um/groups/G1/users') return { status: 202, headers: loc };
    if (method === 'POST' && url.includes('/shares/')) return { status: 202, headers: loc };
    if (method === 'POST' && url.endsWith('/s3keys')) {
      return { status: 202, data: { id: 'AKID-1', properties: { secretKey: 'S3-SECRET-1' } }, headers: loc };
    }
    return undefined;
  });
  const r = await svc.createUser(ws, acc, admin, {
    name: 'polled', permissions: {}, sharedResources: [DC], dcdToken: { label: 't', ttlSeconds: 3600 }, s3Key: { label: 'k' },
  });
  assert.equal(calls.filter((c) => c.startsWith('GET https://api.ionos.com/cloudapi/v6/requests/')).length, 5);
  assert.equal(r.user.credentials.length, 2);
  assert.equal(r.secrets.s3SecretKey, 'S3-SECRET-1');
});

test('202 + Location that ends FAILED (group): group and user are deleted again, no DB row', async () => {
  reset((method, url) => {
    if (url === 'https://api.ionos.com/cloudapi/v6/requests/g/status') {
      return { status: 200, data: { metadata: { status: 'FAILED', message: 'quota' } } };
    }
    if (method === 'POST' && url === '/um/groups') {
      return { status: 202, data: { id: 'G1' }, headers: { location: 'https://api.ionos.com/cloudapi/v6/requests/g/status' } };
    }
    return undefined;
  });
  const before = uq.listUsers(ws.db, { accountId: acc, status: 'all' }).length;
  await assert.rejects(svc.createUser(ws, acc, admin, { name: 'quota', permissions: {}, sharedResources: [] }), /quota/);
  // the group may still appear in IONOS later, so it is deleted too (a 404 there counts as done)
  assert.deepEqual(calls.filter((c) => c.startsWith('DELETE')), ['DELETE /um/groups/G1', 'DELETE /um/users/U1']);
  assert.equal(uq.listUsers(ws.db, { accountId: acc, status: 'all' }).length, before);
});

test('Read-only preset forces view-only shares, even if edit was asked for', async () => {
  reset();
  const r = await svc.createUser(ws, acc, admin, {
    name: 'viewer', presetId: 'read-only', permissions: {},
    sharedResources: [{ ...DC, editPrivilege: true, sharePrivilege: true }], dcdToken: { label: 't', ttlSeconds: 3600 },
  });
  const shareBody = bodies.find((b) => b.call === 'POST /um/groups/G1/shares/DC1')!.body;
  assert.deepEqual(shareBody, { properties: { editPrivilege: false, sharePrivilege: false } });
  assert.equal(r.user.sharedResources[0].editPrivilege, false);
  assert.equal(r.user.sharedResources[0].sharePrivilege, false);
});

test('S3-only: no token generated, one S3 key created, its secret returned once', async () => {
  reset();
  const r = await svc.createUser(ws, acc, admin, {
    name: 'bucket-app', presetId: 's3-only', permissions: { s3Privilege: true }, sharedResources: [], s3Key: { label: 'main' },
  });
  assert.ok(!calls.includes('GET /tokens/generate'));
  assert.ok(calls.includes('POST /um/users/U1/s3keys'));
  assert.equal(r.secrets.s3AccessKey, 'AKID-1');
  assert.equal(r.secrets.s3SecretKey, 'S3-SECRET-1');
  assert.equal(r.secrets.dcdToken, undefined);
  assert.equal(r.user.credentials.length, 1);
  assert.equal(r.user.credentials[0].kind, 's3_key');
  assert.equal(r.user.credentials[0].ionosRef, 'AKID-1');
  assert.equal(r.user.credentials[0].label, 'main');
  assert.ok(!auditText().includes('S3-SECRET-1'));
});

test('group POST fails: the IONOS user is deleted again and no DB row is left', async () => {
  reset((method, url) => (method === 'POST' && url === '/um/groups' ? { status: 500 } : undefined));
  const before = uq.listUsers(ws.db, { accountId: acc, status: 'all' }).length;
  await assert.rejects(
    svc.createUser(ws, acc, admin, { name: 'broken', permissions: {}, sharedResources: [], dcdToken: { label: 't', ttlSeconds: 3600 } }),
    (e: any) => e.code === 'USER_CREATION_FAILED',
  );
  assert.ok(calls.includes('DELETE /um/users/U1'));
  assert.ok(!calls.some((c) => c.startsWith('DELETE /um/groups')));
  assert.equal(uq.listUsers(ws.db, { accountId: acc, status: 'all' }).length, before);
  const failed = q.listAuditLog(ws.db, { action: 'user.create' }).items.find((e) => e.success === 0)!;
  assert.match(failed.details!, /delete-user: OK/);
});

test('S3 key comes back without a secret (last step): key, token, group and user are all removed, no DB row', async () => {
  reset((method, url) => (method === 'POST' && url.endsWith('/s3keys') ? { status: 201, data: { id: 'AKID-9', properties: {} } } : undefined));
  const before = uq.listUsers(ws.db, { accountId: acc, status: 'all' }).length;
  await assert.rejects(svc.createUser(ws, acc, admin, {
    name: 'late-fail', permissions: {}, sharedResources: [], dcdToken: { label: 't', ttlSeconds: 3600 }, s3Key: { label: 'k' },
  }));
  const deletes = calls.filter((c) => c.startsWith('DELETE'));
  assert.deepEqual(deletes, [
    'DELETE /um/users/U1/s3keys/AKID-9',
    'DELETE /tokens/tok-kid-1',
    'DELETE /um/groups/G1',
    'DELETE /um/users/U1',
  ]);
  assert.equal(uq.listUsers(ws.db, { accountId: acc, status: 'all' }).length, before);
  assert.ok(!auditText().includes(userJwt));
});

test('addToken on a user without a known password → 400, no IONOS call', async () => {
  seedUser('nopw', { password: null });
  reset();
  await assert.rejects(svc.addToken(ws, 'nopw', { label: 'x', ttlSeconds: 3600 }), (e: any) =>
    e.statusCode === 400 && e.message === "This user's password is not known to the tool, so it cannot create DCD tokens.");
  assert.deepEqual(calls, []);
});

test('addToken with a password generates a token and stores only its kid', async () => {
  seedUser('withpw');
  reset();
  const r = await svc.addToken(ws, 'withpw', { label: 'second', ttlSeconds: 3600 });
  assert.equal(r.token, userJwt);
  assert.equal(r.credential.ionosRef, 'tok-kid-1');
  assert.equal(r.credential.label, 'second');
  assert.ok(r.credential.expiresAt);
  assert.ok(!JSON.stringify(uq.listCredentials(ws.db, 'withpw')).includes(userJwt));
  assert.ok(!auditText().includes(userJwt));
});

test('addS3Key with 5 live keys in IONOS → 400 and no key is created', async () => {
  seedUser('full');
  reset((method, url) => (method === 'GET' && url.includes('/s3keys')
    ? { status: 200, data: { items: [1, 2, 3, 4, 5].map((i) => ({ id: `K${i}`, properties: { active: true } })) } }
    : undefined));
  await assert.rejects(svc.addS3Key(ws, 'full', { label: 'sixth' }), (e: any) => e.statusCode === 400);
  assert.ok(!calls.some((c) => c.startsWith('POST')));
});

test('addS3Key below the limit returns access key + secret once', async () => {
  seedUser('keys');
  reset();
  const r = await svc.addS3Key(ws, 'keys', { label: 'k1' });
  assert.equal(r.accessKey, 'AKID-1');
  assert.equal(r.secretKey, 'S3-SECRET-1');
  assert.equal(r.credential.ionosRef, 'AKID-1');
  assert.ok(!auditText().includes('S3-SECRET-1'));
});

test('setS3KeyPaused pauses in IONOS, then in the DB', async () => {
  reset();
  const cred = uq.listCredentials(ws.db, 'keys')[0];
  await svc.setS3KeyPaused(ws, 'keys', cred.id, true);
  assert.deepEqual(calls, ['PUT /um/users/U-keys/s3keys/AKID-1']);
  assert.deepEqual(bodies[0].body, { properties: { active: false } });
  assert.equal(uq.getCredential(ws.db, cred.id)!.status, 'paused');
  await svc.setS3KeyPaused(ws, 'keys', cred.id, false);
  assert.equal(uq.getCredential(ws.db, cred.id)!.status, 'active');
});

test('removeCredential: IONOS 500 → 502 and the credential stays active; 404 counts as gone', async () => {
  const cred = uq.listCredentials(ws.db, 'keys')[0];
  reset((method) => (method === 'DELETE' ? { status: 500 } : undefined));
  await assert.rejects(svc.removeCredential(ws, 'keys', cred.id), (e: any) => e.statusCode === 502);
  assert.equal(uq.getCredential(ws.db, cred.id)!.status, 'active');

  reset((method) => (method === 'DELETE' ? { status: 404 } : undefined));
  await svc.removeCredential(ws, 'keys', cred.id);
  const row = uq.getCredential(ws.db, cred.id)!;
  assert.equal(row.status, 'revoked');
  assert.ok(row.revoked_at);
});

test('removeCredential of a DCD token deletes it as the user', async () => {
  const tok = uq.listCredentials(ws.db, 'withpw')[0];
  reset();
  await svc.removeCredential(ws, 'withpw', tok.id);
  assert.deepEqual(calls, ['DELETE /tokens/tok-kid-1']);
  assert.equal(uq.getCredential(ws.db, tok.id)!.status, 'revoked');
});

test('a credential of another user is not found', async () => {
  const tok = uq.listCredentials(ws.db, 'withpw')[0];
  await assert.rejects(svc.removeCredential(ws, 'keys', tok.id), (e: any) => e.statusCode === 404);
});

test('updateUserAccess on a group with 2 members → 409 GROUP_SHARED, nothing changed', async () => {
  seedUser('shared');
  reset((method, url) => (method === 'GET' && url === '/um/groups/G-shared/users'
    ? { status: 200, data: { items: [{ id: 'U-shared' }, { id: 'U-other' }] } } : undefined));
  await assert.rejects(svc.updateUserAccess(ws, 'shared', { permissions: {} }), (e: any) =>
    e.statusCode === 409 && e.code === 'GROUP_SHARED' && e.message === 'This group has other members; give this user its own group first.');
  assert.ok(!calls.some((c) => !c.startsWith('GET')));
  assert.equal(uq.getUser(ws.db, 'shared')!.permissions, JSON.stringify({ s3Privilege: true }));
});

test('share diff: exactly one PUT (changed), POST (added) and DELETE (removed); rights PUT keeps the group name', async () => {
  const live = [
    { resourceId: 'A', type: 'datacenter', name: 'a', editPrivilege: true, sharePrivilege: false },
    { resourceId: 'B', type: 'k8s', name: 'b', editPrivilege: false, sharePrivilege: false },
    { resourceId: 'C', type: 'ipblock', name: 'c', editPrivilege: false, sharePrivilege: false },
  ];
  seedUser('diff', { shares: live });
  reset((method, url) => {
    if (method === 'GET' && url === '/um/groups/G-diff/users') return { status: 200, data: { items: [{ id: 'U-diff' }] } };
    if (method === 'GET' && url === '/um/groups/G-diff?depth=1') {
      return { status: 200, data: { id: 'G-diff', properties: { name: 'tm-app-1234abcd', s3Privilege: true } } };
    }
    if (method === 'GET' && url === '/um/groups/G-diff/shares?depth=1') {
      return { status: 200, data: { items: live.map((s) => ({ id: s.resourceId, properties: { editPrivilege: s.editPrivilege, sharePrivilege: s.sharePrivilege } })) } };
    }
    return undefined;
  });
  const wanted = [
    { ...live[0], editPrivilege: false }, // changed
    live[1], // same
    { resourceId: 'D', type: 'snapshot', name: 'd', editPrivilege: false, sharePrivilege: false }, // added
  ];
  const r = await svc.updateUserAccess(ws, 'diff', { permissions: { reserveIp: true }, sharedResources: wanted });
  const writes = calls.filter((c) => !c.startsWith('GET'));
  assert.deepEqual(writes.sort(), [
    'DELETE /um/groups/G-diff/shares/C',
    'POST /um/groups/G-diff/shares/D',
    'PUT /um/groups/G-diff',
    'PUT /um/groups/G-diff/shares/A',
  ]);
  const groupBody = bodies.find((b) => b.call === 'PUT /um/groups/G-diff')!.body as { properties: Record<string, unknown> };
  assert.equal(groupBody.properties.name, 'tm-app-1234abcd');
  assert.equal(groupBody.properties.reserveIp, true);
  assert.equal(groupBody.properties.s3Privilege, false);
  assert.deepEqual(r.sharedResources.map((s) => s.resourceId), ['A', 'B', 'D']);
  assert.equal(r.permissions.reserveIp, true);
  assert.deepEqual(JSON.parse(uq.getUser(ws.db, 'diff')!.shared_resources), wanted);
});

test('share edit: a live share the tool never stored is left alone; only stored − wanted is unshared', async () => {
  const A = { resourceId: 'A', type: 'datacenter', name: 'a', editPrivilege: false, sharePrivilege: false };
  seedUser('handmade', { shares: [A] });
  reset((method, url) => {
    if (method === 'GET' && url === '/um/groups/G-handmade/users') return { status: 200, data: { items: [{ id: 'U-handmade' }] } };
    if (method === 'GET' && url === '/um/groups/G-handmade/shares?depth=1') {
      return { status: 200, data: { items: [
        { id: 'A', properties: { editPrivilege: false, sharePrivilege: false } },
        { id: 'X-HAND', properties: { editPrivilege: true, sharePrivilege: true } }, // shared by hand in IONOS
      ] } };
    }
    return undefined;
  });
  await svc.updateUserAccess(ws, 'handmade', { sharedResources: [] });
  assert.deepEqual(calls.filter((c) => !c.startsWith('GET')), ['DELETE /um/groups/G-handmade/shares/A']);
  assert.equal(uq.getUser(ws.db, 'handmade')!.shared_resources, '[]');
});

test('rights edit: live rights differ from the stored rights → 409 RIGHTS_DRIFT, nothing written', async () => {
  seedUser('drifted'); // stored s3Privilege on; the default group answer has every right off
  reset((method, url) => (method === 'GET' && url === '/um/groups/G-drifted/users'
    ? { status: 200, data: { items: [{ id: 'U-drifted' }] } } : undefined));
  await assert.rejects(svc.updateUserAccess(ws, 'drifted', { permissions: { reserveIp: true } }), (e: any) =>
    e.statusCode === 409 && e.code === 'RIGHTS_DRIFT'
    && e.message === 'Rights were changed in IONOS. Run Check now and resolve the rights difference first.');
  assert.ok(!calls.some((c) => !c.startsWith('GET')));
  assert.equal(uq.getUser(ws.db, 'drifted')!.permissions, JSON.stringify({ s3Privilege: true }));
});

test('updateUserAccess: IONOS share failure → DB shares unchanged', async () => {
  seedUser('sharefail', { shares: [] });
  reset((method, url) => {
    if (method === 'GET' && url === '/um/groups/G-sharefail/users') return { status: 200, data: { items: [{ id: 'U-sharefail' }] } };
    if (method === 'POST' && url.includes('/shares/')) return { status: 500 };
    return undefined;
  });
  await assert.rejects(svc.updateUserAccess(ws, 'sharefail', { sharedResources: [DC] }), (e: any) => e.statusCode === 502);
  assert.equal(uq.getUser(ws.db, 'sharefail')!.shared_resources, '[]');
});

test('giveOwnGroup: new tm- group with stored rights + shares, user moved, old group untouched', async () => {
  seedUser('mover', { shares: [DC] });
  reset((method, url) => (method === 'POST' && url === '/um/groups' ? { status: 201, data: { id: 'G-new' } } : undefined));
  const r = await svc.giveOwnGroup(ws, 'mover');
  assert.deepEqual(calls, [
    'POST /um/groups',
    'POST /um/groups/G-new/shares/DC1',
    'POST /um/groups/G-new/users',
    'DELETE /um/groups/G-mover/users/U-mover',
  ]);
  const groupBody = bodies[0].body as { properties: Record<string, unknown> };
  assert.match(String(groupBody.properties.name), /^tm-mover-[0-9a-f]{8}$/);
  assert.equal(groupBody.properties.s3Privilege, true);
  assert.equal(r.ionosGroupId, 'G-new');
  assert.equal(uq.getUser(ws.db, 'mover')!.ionos_group_id, 'G-new');
});

test('giveOwnGroup: removing from the old group fails → new group removed again, DB unchanged', async () => {
  seedUser('stuck');
  reset((method, url) => {
    if (method === 'POST' && url === '/um/groups') return { status: 201, data: { id: 'G-new2' } };
    if (method === 'DELETE' && url === '/um/groups/G-stuck/users/U-stuck') return { status: 500 };
    return undefined;
  });
  await assert.rejects(svc.giveOwnGroup(ws, 'stuck'), (e: any) => e.statusCode === 502);
  assert.ok(calls.includes('DELETE /um/groups/G-new2/users/U-stuck'));
  assert.ok(calls.includes('DELETE /um/groups/G-new2'));
  assert.equal(uq.getUser(ws.db, 'stuck')!.ionos_group_id, 'G-stuck');
});

test('updateUserMeta changes the DB only', async () => {
  seedUser('meta');
  reset();
  const r = await svc.updateUserMeta(ws, 'meta', { name: 'renamed', description: 'new', deleteMode: 'keep_in_ionos', autoCleanup: false });
  assert.deepEqual(calls, []);
  assert.equal(r.name, 'renamed');
  assert.equal(r.deleteMode, 'keep_in_ionos');
  assert.equal(r.autoCleanup, false);
  await assert.rejects(svc.updateUserMeta(ws, 'meta', { name: '  ' }), (e: any) => e.statusCode === 400);
});

test('userLockKey is per workspace and user', () => {
  assert.equal(userLockKey(ws, 'abc'), `user:${ws.id}:abc`);
});
