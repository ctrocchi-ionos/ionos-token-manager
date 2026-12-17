import '../test-setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mockIonos, addTestAccount } from '../test-helpers.js';
import type { CredentialStatus, DeleteMode, UserStatus } from '../workspace/types.js';

type Reply = { status: number; data?: unknown };

/** What this fake IONOS answers, per IONOS user id. */
let liveKeys: Record<string, Array<{ active: boolean }>> = {};
let buckets: Record<string, string[]> = {}; // per IONOS user, on s3.eu-central-1
let fail: Record<string, number> = {}; // "METHOD url" → status

const xml = (names: string[]) =>
  `<?xml version="1.0"?><ListAllMyBucketsResult><Buckets>${names.map((n) => `<Bucket><Name>${n}</Name></Bucket>`).join('')}</Buckets></ListAllMyBucketsResult>`;

/** The bucket check signs with the temporary key; remember whose key it is. */
let tmpKeyOwner = '';
const calls = mockIonos((method, url): Reply => {
  const failed = fail[`${method} ${url}`] ?? Object.entries(fail).find(([k]) => k.endsWith('*') && `${method} ${url}`.startsWith(k.slice(0, -1)))?.[1];
  if (failed) return { status: failed };
  const keys = url.match(/^\/um\/users\/([^/]+)\/s3keys\?depth=1$/);
  if (method === 'GET' && keys) {
    return { status: 200, data: { items: (liveKeys[keys[1]] ?? []).map((k, i) => ({ id: `K${i}`, properties: { active: k.active } })) } };
  }
  const create = url.match(/^\/um\/users\/([^/]+)\/s3keys$/);
  if (method === 'POST' && create) {
    tmpKeyOwner = create[1];
    return { status: 201, data: { id: 'TMP', properties: { secretKey: 'tmp-secret' } } };
  }
  if (url.startsWith('https://s3.')) return { status: 200, data: xml(url.includes('eu-central-1') ? buckets[tmpKeyOwner] ?? [] : []) };
  const members = url.match(/^\/um\/groups\/G-([^/]+)\/users$/);
  if (method === 'GET' && members) return { status: 200, data: { items: [{ id: `U-${members[1]}` }] } };
  return { status: 200 };
});

const { openWorkspace } = await import('../workspace/registry.js');
const q = await import('../workspace/queries.js');
const uq = await import('../workspace/users-queries.js');
const { encryptWith } = await import('./crypto.js');
const { timing } = await import('./user-delete.js');
const { userLockKey } = await import('./user-lock.js');
const { withKeyLock } = await import('../lib/key-lock.js');
const { runExpiredSweep } = await import('./expired-sweep.js');

timing.sleep = async () => {};

const ws = openWorkspace('sweep@ionos.com');
const acc = addTestAccount(ws, 400);
const ago = (days: number) => new Date(Date.now() - days * 86400_000).toISOString();

interface Seed {
  tokens?: Array<{ status: CredentialStatus; expires: string }>;
  s3?: CredentialStatus[];
  deleteMode?: DeleteMode;
  autoCleanup?: 0 | 1;
  status?: UserStatus;
  account?: string;
  w?: typeof ws;
}

/** A user row (IONOS user U-<id>, group G-<id>), by default delete_in_ionos + auto_cleanup 1 with one token expired 10 days ago. */
function seedUser(id: string, s: Seed = {}) {
  const w = s.w ?? ws;
  uq.insertUser(w.db, {
    id, account_id: s.account ?? acc, name: id, description: null, ionos_user_id: `U-${id}`, ionos_group_id: `G-${id}`,
    email: `tkn-${id}@c400.tokenmanager.internal`, password_enc: encryptWith(w.key, 'pw'),
    permissions: '{}', shared_resources: '[]', preset_id: null, origin: 'created', delete_mode: s.deleteMode ?? 'delete_in_ionos',
    auto_cleanup: s.autoCleanup ?? 1, status: s.status ?? 'active',
  });
  (s.tokens ?? [{ status: 'expired', expires: ago(10) }]).forEach((t, i) => uq.insertCredential(w.db, {
    id: `${id}-tok${i}`, user_id: id, kind: 'dcd_token', label: 't', ionos_ref: `kid${i}`, ttl_seconds: 3600,
    expires_at: t.expires, status: t.status,
  }));
  (s.s3 ?? []).forEach((st, i) => uq.insertCredential(w.db, {
    id: `${id}-s3${i}`, user_id: id, kind: 's3_key', label: 'k', ionos_ref: `AK${i}`, ttl_seconds: null, expires_at: null, status: st,
  }));
}

function reset() {
  calls.length = 0;
  liveKeys = {};
  buckets = {};
  fail = {};
  process.env.EXPIRED_CLEANUP_GRACE_DAYS = '7';
}

/** Run the sweep, keeping its skip lines (asserted on, not printed). */
async function sweep() {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => { lines.push(a.join(' ')); };
  try {
    return { ...(await runExpiredSweep()), lines };
  } finally {
    console.log = log;
  }
}

const statusOf = (id: string, w = ws) => uq.getUser(w.db, id)!.status;
const touched = (id: string) => calls.filter((c) => c.includes(`U-${id}`) || c.includes(`G-${id}`));
const ionosDeletes = (id: string) => touched(id).filter((c) => c.startsWith('DELETE') && !c.includes('/s3keys/TMP'));
function auditsFor(id: string, w = ws) {
  return q.listAuditLog(w.db, { limit: 1000 }).items.filter((a: { entity_id: string | null }) => a.entity_id === id) as
    Array<{ action: string; success: number; details: string | null }>;
}

test('grace -1: the sweep is off, nothing is marked, nothing is deleted', async () => {
  reset();
  process.env.EXPIRED_CLEANUP_GRACE_DAYS = '-1';
  seedUser('off', { tokens: [{ status: 'active', expires: ago(30) }] });
  const r = await sweep();
  assert.deepEqual([r.cleaned, r.failed, r.skipped], [0, 0, 0]);
  assert.deepEqual(calls, []);
  assert.equal(statusOf('off'), 'active');
  assert.equal(uq.getCredential(ws.db, 'off-tok0')!.status, 'active');
  uq.updateUser(ws.db, 'off', { status: 'deleted' }); // out of the way of the next tests
});

test('expired beyond grace, 0 live keys, bucket check verified empty → user deleted in IONOS, audit user.auto_cleanup', async () => {
  reset();
  seedUser('gone');
  const r = await sweep();
  assert.equal(r.cleaned, 1);
  assert.deepEqual(ionosDeletes('gone'), ['DELETE /um/groups/G-gone', 'DELETE /um/users/U-gone']);
  assert.ok(touched('gone').includes('POST /um/users/U-gone/s3keys'), 'the bucket check ran');
  assert.equal(statusOf('gone'), 'deleted');
  const a = auditsFor('gone');
  assert.equal(a.length, 1);
  assert.equal(a[0].action, 'user.auto_cleanup');
  assert.equal(a[0].success, 1);
  assert.deepEqual(JSON.parse(a[0].details!), { reason: 'expired', graceDays: 7 });

  calls.length = 0;
  assert.equal((await sweep()).cleaned, 0); // idempotent
  assert.deepEqual(touched('gone'), []);
});

test('an active token past its expiry is marked expired; the user is kept while within grace', async () => {
  reset();
  seedUser('fresh', { tokens: [{ status: 'active', expires: ago(1) }] });
  await sweep();
  assert.equal(uq.getCredential(ws.db, 'fresh-tok0')!.status, 'expired');
  assert.equal(statusOf('fresh'), 'active');
  assert.deepEqual(touched('fresh'), []);
  uq.updateUser(ws.db, 'fresh', { status: 'deleted' });
});

test('S3-only user (no tokens) is never deleted', async () => {
  reset();
  seedUser('s3only', { tokens: [], s3: ['revoked'] });
  await sweep();
  assert.equal(statusOf('s3only'), 'active');
  assert.deepEqual(touched('s3only'), []);
  assert.deepEqual(auditsFor('s3only'), []);
});

test('tokens all revoked by hand → not deleted; one revoked + one expired → not deleted either', async () => {
  reset();
  seedUser('revoked', { tokens: [{ status: 'revoked', expires: ago(30) }, { status: 'revoked', expires: ago(20) }] });
  seedUser('mixed', { tokens: [{ status: 'revoked', expires: ago(30) }, { status: 'expired', expires: ago(20) }] });
  const r = await sweep();
  assert.equal(r.cleaned, 0);
  for (const id of ['revoked', 'mixed']) {
    assert.equal(statusOf(id), 'active');
    assert.deepEqual(ionosDeletes(id), []);
    assert.deepEqual(auditsFor(id), []);
  }
  assert.ok(r.lines.some((l) => l.includes('mixed') && /revoked/.test(l)), 'the skip reason is logged');
  for (const id of ['revoked', 'mixed']) uq.updateUser(ws.db, id, { status: 'deleted' });
});

test('one token expired beyond grace, another still valid → not deleted', async () => {
  reset();
  seedUser('half', { tokens: [{ status: 'expired', expires: ago(30) }, { status: 'active', expires: ago(-30) }] });
  const r = await sweep();
  assert.equal(statusOf('half'), 'active');
  assert.deepEqual(ionosDeletes('half'), []);
  assert.ok(r.skipped >= 1);
  uq.updateUser(ws.db, 'half', { status: 'deleted' });
});

test('expired beyond grace + a live paused S3 key in IONOS (unknown to the DB) → not deleted, no bucket check', async () => {
  reset();
  seedUser('paused');
  liveKeys = { 'U-paused': [{ active: false }] };
  const r = await sweep();
  assert.equal(statusOf('paused'), 'active');
  assert.deepEqual(ionosDeletes('paused'), []);
  assert.ok(!touched('paused').some((c) => c.startsWith('POST')), 'no temporary key created');
  assert.deepEqual(auditsFor('paused'), []);
  assert.ok(r.lines.some((l) => l.includes('paused') && /S3 key/.test(l)));
  uq.updateUser(ws.db, 'paused', { status: 'deleted' });
});

test('an S3 key in the DB (paused) → not deleted, IONOS not even asked', async () => {
  reset();
  seedUser('dbkey', { s3: ['paused'] });
  await sweep();
  assert.equal(statusOf('dbkey'), 'active');
  assert.deepEqual(touched('dbkey'), []);
  uq.updateUser(ws.db, 'dbkey', { status: 'deleted' });
});

test('S3 keys cannot be listed → skip', async () => {
  reset();
  seedUser('nolist');
  fail = { 'GET /um/users/U-nolist/s3keys?depth=1': 500 };
  const r = await sweep();
  assert.equal(statusOf('nolist'), 'active');
  assert.deepEqual(ionosDeletes('nolist'), []);
  assert.equal(r.failed, 0);
  uq.updateUser(ws.db, 'nolist', { status: 'deleted' });
});

test('bucket check finds buckets → skip; bucket check could not verify → skip', async () => {
  reset();
  seedUser('hasbk');
  seedUser('unver');
  buckets = { 'U-hasbk': ['logs'] };
  fail = { 'GET https://s3.eu-south-2*': 503 };
  const r = await sweep();
  for (const id of ['hasbk', 'unver']) {
    assert.equal(statusOf(id), 'active');
    assert.deepEqual(ionosDeletes(id), []);
    assert.deepEqual(auditsFor(id), []);
  }
  assert.ok(r.lines.some((l) => l.includes('hasbk') && /bucket/i.test(l)));
  assert.ok(r.lines.some((l) => l.includes('unver') && /verif/i.test(l)));
  for (const id of ['hasbk', 'unver']) uq.updateUser(ws.db, id, { status: 'deleted' });
});

test('keep_in_ionos, auto_cleanup 0, or a user not active → never touched', async () => {
  reset();
  seedUser('keep', { deleteMode: 'keep_in_ionos', tokens: [{ status: 'expired', expires: ago(400) }] });
  seedUser('noauto', { autoCleanup: 0, tokens: [{ status: 'expired', expires: ago(400) }] });
  seedUser('err', { status: 'error', tokens: [{ status: 'expired', expires: ago(400) }] });
  await sweep();
  for (const id of ['keep', 'noauto']) assert.equal(statusOf(id), 'active');
  assert.equal(statusOf('err'), 'error');
  for (const id of ['keep', 'noauto', 'err']) {
    assert.deepEqual(touched(id), []);
    assert.deepEqual(auditsFor(id), []);
  }
  for (const id of ['keep', 'noauto', 'err']) uq.updateUser(ws.db, id, { status: 'deleted' });
});

test('the rules are checked again inside the per-user lock (user switched to keep while the lock was held)', async () => {
  reset();
  seedUser('raced');
  let release!: () => void;
  const held = withKeyLock(userLockKey(ws, 'raced'), () => new Promise<void>((r) => { release = r; }));
  const running = sweep();
  await new Promise((r) => setImmediate(r));
  uq.updateUser(ws.db, 'raced', { delete_mode: 'keep_in_ionos' }); // e.g. the user page changed it meanwhile
  release();
  await held;
  await running;
  assert.equal(statusOf('raced'), 'active');
  assert.deepEqual(touched('raced'), []);
  uq.updateUser(ws.db, 'raced', { status: 'deleted' });
});

test('the DCD account has no usable admin token → skipped, nothing in IONOS', async () => {
  reset();
  const dead = addTestAccount(ws, 401, { expired: true });
  seedUser('deadacc', { account: dead });
  const r = await sweep();
  assert.equal(r.skipped, 1);
  assert.equal(statusOf('deadacc'), 'active');
  assert.deepEqual(touched('deadacc'), []);
  uq.updateUser(ws.db, 'deadacc', { status: 'deleted' });
});

test('IONOS refuses the user delete → failed, audit user.auto_cleanup success 0, user stays active', async () => {
  reset();
  seedUser('refused');
  fail = { 'DELETE /um/users/U-refused': 500 };
  const err = console.error;
  console.error = () => {};
  let r;
  try { r = await sweep(); } finally { console.error = err; }
  assert.equal(r.failed, 1);
  assert.equal(statusOf('refused'), 'active');
  const a = auditsFor('refused');
  assert.equal(a.length, 1);
  assert.equal(a[0].action, 'user.auto_cleanup');
  assert.equal(a[0].success, 0);
  uq.updateUser(ws.db, 'refused', { status: 'deleted' });
});

test('each workspace is swept with its own account', async () => {
  reset();
  const other = openWorkspace('sweep-second@ionos.com');
  const otherAcc = addTestAccount(other, 400); // same contract number, different app user: fully separate
  seedUser('other', { w: other, account: otherAcc });
  const r = await sweep();
  assert.equal(r.cleaned, 1);
  assert.equal(statusOf('other', other), 'deleted');
  assert.equal(auditsFor('other', other)[0].action, 'user.auto_cleanup');
});

test('one broken workspace counts as failed, the others are still swept (keep this test last)', async () => {
  reset();
  const broken = openWorkspace('sweep-broken@ionos.com');
  addTestAccount(broken, 402);
  broken.db.close(); // any query on it now throws
  seedUser('after');
  const err = console.error;
  console.error = () => {}; // the per-workspace error log is expected here
  let r;
  try { r = await sweep(); } finally { console.error = err; }
  assert.equal(r.failed, 1);
  assert.equal(r.cleaned, 1);
  assert.equal(statusOf('after'), 'deleted');
});
