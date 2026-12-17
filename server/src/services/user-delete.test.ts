import '../test-setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mockIonos, addTestAccount } from '../test-helpers.js';

type Reply = { status: number; data?: unknown; headers?: Record<string, string> };

/** What this fake IONOS answers; each test sets it. */
interface World {
  keys: number; // S3 keys the user already has
  buckets: string[]; // buckets on s3.eu-central-1
  members: string[] | null; // live group members; null = group already gone (404)
  fail?: Record<string, number>; // "METHOD url" → status
}
let world: World = { keys: 0, buckets: [], members: [] };

const xml = (names: string[]) =>
  `<?xml version="1.0"?><ListAllMyBucketsResult><Buckets>${names.map((n) => `<Bucket><Name>${n}</Name></Bucket>`).join('')}</Buckets></ListAllMyBucketsResult>`;

const calls = mockIonos((method, url): Reply => {
  const failed = world.fail?.[`${method} ${url}`];
  if (failed) return { status: failed };
  if (method === 'GET' && url.endsWith('/s3keys?depth=1')) {
    return { status: 200, data: { items: Array.from({ length: world.keys }, (_, i) => ({ id: `K${i}`, properties: { active: true } })) } };
  }
  if (method === 'POST' && url.endsWith('/s3keys')) return { status: 201, data: { id: 'TMP', properties: { secretKey: 'tmp-secret' } } };
  if (url.startsWith('https://s3.')) return { status: 200, data: xml(url.includes('eu-central-1') ? world.buckets : []) };
  if (method === 'GET' && /^\/um\/groups\/[^/]+\/users$/.test(url)) {
    return world.members ? { status: 200, data: { items: world.members.map((id) => ({ id })) } } : { status: 404 };
  }
  return { status: 200 };
});

const { openWorkspace } = await import('../workspace/registry.js');
const q = await import('../workspace/queries.js');
const uq = await import('../workspace/users-queries.js');
const { encryptWith } = await import('./crypto.js');
const del = await import('./user-delete.js');
const { adminTokenFor } = await import('./users.js');

del.timing.sleep = async () => {};

const ws = openWorkspace('user-delete@ionos.com');
const acc = addTestAccount(ws, 300);

function reset(w: World) {
  calls.length = 0;
  world = w;
}

/** A user row (IONOS user U-<id>, group G-<id>) with one DCD token and one S3 key. */
function seedUser(id: string) {
  uq.insertUser(ws.db, {
    id, account_id: acc, name: id, description: null, ionos_user_id: `U-${id}`, ionos_group_id: `G-${id}`,
    email: `tkn-${id}@c300.tokenmanager.internal`, password_enc: encryptWith(ws.key, 'pw'),
    permissions: '{}', shared_resources: '[]', preset_id: null, origin: 'created', delete_mode: 'delete_in_ionos',
    auto_cleanup: 1, status: 'active',
  });
  uq.insertCredential(ws.db, { id: `${id}-tok`, user_id: id, kind: 'dcd_token', label: 't', ionos_ref: 'kid', ttl_seconds: 3600,
    expires_at: new Date(Date.now() + 3600_000).toISOString(), status: 'active' });
  uq.insertCredential(ws.db, { id: `${id}-s3`, user_id: id, kind: 's3_key', label: 'k', ionos_ref: 'AK', ttl_seconds: null,
    expires_at: null, status: 'paused' });
}

const deletes = () => calls.filter((c) => c.startsWith('DELETE') && !c.includes('/s3keys/TMP'));
const credStatuses = (id: string) => uq.listCredentials(ws.db, id).map((c) => `${c.kind}:${c.status}`).sort();
function lastAudit(action: string) {
  return q.listAuditLog(ws.db, { limit: 1000 }).items.find((a: { action: string }) => a.action === action) as
    { details: string | null; success: number; entity_id: string } | undefined;
}

async function rejects(p: Promise<unknown>, code: string, status: number) {
  await assert.rejects(p, (e: { code?: string; statusCode?: number }) => {
    assert.equal(e.code, code);
    assert.equal(e.statusCode, status);
    return true;
  });
}

test('the phrase is exact', () => {
  assert.equal(del.BUCKET_RISK_PHRASE, 'I ACCEPT THE RISK OF LOSING THE BUCKETS');
});

test('user has 5 S3 keys: preview says not verified, delete without the phrase → 400 PHRASE_REQUIRED, no DELETE in IONOS', async () => {
  seedUser('five');
  reset({ keys: 5, buckets: [], members: ['U-five'] });
  const p = await del.previewDelete(ws, 'five');
  assert.equal(p.bucketCheck.verified, false);
  assert.equal(p.needsPhrase, true);
  assert.equal(p.groupWillBeDeleted, true);
  assert.equal(p.tokens, 1);
  assert.equal(p.s3Keys, 1);

  reset({ keys: 5, buckets: [], members: ['U-five'] });
  await rejects(del.deleteUser(ws, 'five', { mode: 'delete_in_ionos' }), 'PHRASE_REQUIRED', 400);
  await assert.rejects(del.deleteUser(ws, 'five', { mode: 'delete_in_ionos' }), (e: Error) =>
    /Buckets are NOT deleted with the user/.test(e.message) && /without an owner/.test(e.message));
  await rejects(del.deleteUser(ws, 'five', { mode: 'delete_in_ionos', phrase: 'i accept the risk of losing the buckets' }), 'PHRASE_REQUIRED', 400);
  assert.deepEqual(calls.filter((c) => c.startsWith('DELETE')), []);
  assert.equal(uq.getUser(ws.db, 'five')!.status, 'active');
  assert.deepEqual(credStatuses('five'), ['dcd_token:active', 's3_key:paused']);
});

test('buckets found + correct phrase: group then user deleted, DB deleted, credentials revoked, audit lists bucket names', async () => {
  seedUser('bk');
  reset({ keys: 1, buckets: ['logs', 'backups'], members: ['U-bk'] });
  const p = await del.previewDelete(ws, 'bk');
  assert.equal(p.bucketCheck.verified, true);
  assert.deepEqual(p.bucketCheck.buckets.map((b) => b.name), ['logs', 'backups']);
  assert.equal(p.needsPhrase, true);

  reset({ keys: 1, buckets: ['logs', 'backups'], members: ['U-bk'] });
  await del.deleteUser(ws, 'bk', { mode: 'delete_in_ionos', phrase: del.BUCKET_RISK_PHRASE });
  assert.deepEqual(deletes(), ['DELETE /um/groups/G-bk', 'DELETE /um/users/U-bk']);
  const row = uq.getUser(ws.db, 'bk')!;
  assert.equal(row.status, 'deleted');
  assert.ok(row.deleted_at);
  assert.deepEqual(credStatuses('bk'), ['dcd_token:revoked', 's3_key:revoked']);
  const a = lastAudit('user.delete')!;
  assert.equal(a.success, 1);
  assert.deepEqual(JSON.parse(a.details!), { mode: 'delete_in_ionos', buckets: ['logs', 'backups'] });
  assert.doesNotMatch(JSON.stringify(q.listAuditLog(ws.db, { limit: 1000 }).items), /tmp-secret/);
});

test('clean bucket check: no phrase needed', async () => {
  seedUser('clean');
  reset({ keys: 0, buckets: [], members: ['U-clean'] });
  const p = await del.previewDelete(ws, 'clean');
  assert.equal(p.needsPhrase, false);
  reset({ keys: 0, buckets: [], members: ['U-clean'] });
  await del.deleteUser(ws, 'clean', { mode: 'delete_in_ionos' });
  assert.equal(uq.getUser(ws.db, 'clean')!.status, 'deleted');
});

test('shared group: user only removed from it (DELETE /um/groups/{g}/users/{u}), group kept', async () => {
  seedUser('sh');
  reset({ keys: 0, buckets: [], members: ['U-sh', 'U-other'] });
  const p = await del.previewDelete(ws, 'sh');
  assert.equal(p.groupWillBeDeleted, false);
  reset({ keys: 0, buckets: [], members: ['U-sh', 'U-other'] });
  await del.deleteUser(ws, 'sh', { mode: 'delete_in_ionos' });
  assert.deepEqual(deletes(), ['DELETE /um/groups/G-sh/users/U-sh', 'DELETE /um/users/U-sh']);
  assert.equal(uq.getUser(ws.db, 'sh')!.status, 'deleted');
});

test('stop_managing: zero IONOS calls, row deleted, credentials untouched', async () => {
  seedUser('stop');
  reset({ keys: 0, buckets: [], members: ['U-stop'] });
  await del.deleteUser(ws, 'stop', { mode: 'stop_managing' });
  assert.deepEqual(calls, []);
  const row = uq.getUser(ws.db, 'stop')!;
  assert.equal(row.status, 'deleted');
  assert.ok(row.deleted_at);
  assert.deepEqual(credStatuses('stop'), ['dcd_token:active', 's3_key:paused']);
  assert.deepEqual(JSON.parse(lastAudit('user.delete')!.details!), { mode: 'stop_managing' });
});

test('user DELETE answers 500: 502, user still active, credentials unchanged, failure audited', async () => {
  seedUser('u500');
  reset({ keys: 0, buckets: [], members: ['U-u500'], fail: { 'DELETE /um/users/U-u500': 500 } });
  await rejects(del.deleteUser(ws, 'u500', { mode: 'delete_in_ionos' }), 'DELETE_FAILED', 502);
  const row = uq.getUser(ws.db, 'u500')!;
  assert.equal(row.status, 'active');
  assert.equal(row.deleted_at, null);
  assert.deepEqual(credStatuses('u500'), ['dcd_token:active', 's3_key:paused']);
  const a = lastAudit('user.delete')!;
  assert.equal(a.entity_id, 'u500');
  assert.equal(a.success, 0);
});

test('group DELETE answers 500: 502, user not deleted in IONOS, DB unchanged', async () => {
  seedUser('g500');
  reset({ keys: 0, buckets: [], members: ['U-g500'], fail: { 'DELETE /um/groups/G-g500': 500 } });
  await rejects(del.deleteUser(ws, 'g500', { mode: 'delete_in_ionos' }), 'DELETE_FAILED', 502);
  assert.deepEqual(deletes(), ['DELETE /um/groups/G-g500']);
  assert.equal(uq.getUser(ws.db, 'g500')!.status, 'active');
});

test('group and user already gone (404): counts as done', async () => {
  seedUser('gone');
  reset({ keys: 0, buckets: [], members: null, fail: { 'DELETE /um/users/U-gone': 404 } });
  await del.deleteUser(ws, 'gone', { mode: 'delete_in_ionos' });
  assert.deepEqual(deletes(), ['DELETE /um/users/U-gone']);
  assert.equal(uq.getUser(ws.db, 'gone')!.status, 'deleted');
});

test('deleteInIonosLocked: no bucket check, audit action is the caller\'s', async () => {
  seedUser('auto');
  reset({ keys: 5, buckets: [], members: ['U-auto'] });
  const user = uq.getUser(ws.db, 'auto')!;
  await del.deleteInIonosLocked(ws, user, adminTokenFor(ws, user), { action: 'user.auto_cleanup', details: { reason: 'expired' } });
  assert.ok(!calls.some((c) => c.includes('/s3keys')));
  assert.equal(uq.getUser(ws.db, 'auto')!.status, 'deleted');
  assert.deepEqual(JSON.parse(lastAudit('user.auto_cleanup')!.details!), { reason: 'expired' });
});

test('deleted user or unknown mode is refused', async () => {
  reset({ keys: 0, buckets: [], members: [] });
  await rejects(del.deleteUser(ws, 'bk', { mode: 'delete_in_ionos', phrase: del.BUCKET_RISK_PHRASE }), 'USER_DELETED', 400);
  await rejects(del.previewDelete(ws, 'bk'), 'USER_DELETED', 400);
  seedUser('mode');
  await rejects(del.deleteUser(ws, 'mode', { mode: 'nope' as 'stop_managing' }), 'VALIDATION_ERROR', 400);
  assert.deepEqual(calls, []);
});

