import '../test-setup.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkUserBuckets, USER_OWNED_S3_ENDPOINTS } from './bucket-check.js';
import { S3_REGION_BY_HOST } from './s3-sigv4.js';
import { mockIonos } from '../test-helpers.js';

const T = 'admin-token';
const noSleep = async () => {};
const xml = (...names: string[]) =>
  `<?xml version="1.0"?><ListAllMyBucketsResult><Buckets>${names.map((n) => `<Bucket><Name>${n}</Name></Bucket>`).join('')}</Buckets></ListAllMyBucketsResult>`;
const keyItems = (n: number) => ({ items: Array.from({ length: n }, (_, i) => ({ id: `K${i}`, properties: { active: true } })) });
const isS3 = (url: string) => url.startsWith('https://s3.');

describe('checkUserBuckets', () => {
  it('endpoint list is the three user-owned endpoints', () => {
    assert.deepEqual(USER_OWNED_S3_ENDPOINTS, [
      's3.eu-central-1.ionoscloud.com', 's3.eu-central-2.ionoscloud.com', 's3.eu-south-2.ionoscloud.com',
    ]);
    assert.deepEqual(Object.keys(S3_REGION_BY_HOST), USER_OWNED_S3_ENDPOINTS);
  });

  it('5 keys: not verified, no key created', async () => {
    const calls = mockIonos(() => ({ status: 200, data: keyItems(5) }));
    const r = await checkUserBuckets(T, 'U1', noSleep);
    assert.deepEqual(r, { verified: false, buckets: [], reason: 'User already has 5 S3 keys' });
    assert.deepEqual(calls, ['GET /um/users/U1/s3keys?depth=1']);
  });

  it('one endpoint answers 403: not verified, temp key deleted', async () => {
    const calls = mockIonos((m, url) => {
      if (m === 'GET' && url.includes('/s3keys')) return { status: 200, data: keyItems(0) };
      if (m === 'POST') return { status: 200, data: { id: 'TMP', properties: { secretKey: 'sek' } } };
      if (isS3(url)) return url.includes('eu-central-2') ? { status: 403 } : { status: 200, data: xml('a') };
      return { status: 200 };
    });
    const r = await checkUserBuckets(T, 'U1', noSleep);
    assert.equal(r.verified, false);
    assert.match(r.reason!, /s3\.eu-central-2\.ionoscloud\.com/);
    assert.ok(calls.includes('DELETE /um/users/U1/s3keys/TMP'));
  });

  it('all endpoints OK: buckets on two endpoints listed, temp key deleted', async () => {
    const calls = mockIonos((m, url) => {
      if (m === 'GET' && url.includes('/s3keys')) return { status: 200, data: keyItems(2) };
      if (m === 'POST') return { status: 200, data: { id: 'TMP', properties: { secretKey: 'sek' } } };
      if (isS3(url)) {
        if (url.includes('eu-central-1')) return { status: 200, data: xml('one', 'two') };
        if (url.includes('eu-south-2')) return { status: 200, data: xml('three') };
        return { status: 200, data: xml() };
      }
      return { status: 200 };
    });
    const r = await checkUserBuckets(T, 'U1', noSleep);
    assert.equal(r.verified, true);
    assert.deepEqual(r.buckets, [
      { name: 'one', endpoint: 's3.eu-central-1.ionoscloud.com' },
      { name: 'two', endpoint: 's3.eu-central-1.ionoscloud.com' },
      { name: 'three', endpoint: 's3.eu-south-2.ionoscloud.com' },
    ]);
    assert.equal(calls.filter((c) => c === 'DELETE /um/users/U1/s3keys/TMP').length, 1);
  });

  it('waits for propagation before listing', async () => {
    const order: string[] = [];
    mockIonos((m, url) => {
      order.push(`${m} ${url}`);
      if (m === 'GET' && url.includes('/s3keys')) return { status: 200, data: keyItems(0) };
      if (m === 'POST') return { status: 200, data: { id: 'TMP', properties: { secretKey: 'sek' } } };
      return { status: 200, data: xml() };
    });
    await checkUserBuckets(T, 'U1', async (ms) => { order.push(`sleep ${ms}`); });
    assert.ok(order.indexOf('sleep 5000') > order.indexOf('POST /um/users/U1/s3keys'));
    assert.ok(order.indexOf('sleep 5000') < order.findIndex((o) => o.startsWith('GET https://s3.')));
  });

  it('failed delete of the temp key is reported in the reason', async () => {
    mockIonos((m, url) => {
      if (m === 'GET' && url.includes('/s3keys')) return { status: 200, data: keyItems(0) };
      if (m === 'POST') return { status: 200, data: { id: 'TMP', properties: { secretKey: 'sek' } } };
      if (m === 'DELETE') return { status: 500 };
      return { status: 200, data: xml() };
    });
    const r = await checkUserBuckets(T, 'U1', noSleep);
    assert.match(r.reason!, /Temporary S3 key TMP could not be deleted/);
  });

  it('key created without a secret: not verified and that key is deleted too', async () => {
    const calls = mockIonos((m, url) => {
      if (m === 'GET' && url.includes('/s3keys')) return { status: 200, data: keyItems(0) };
      if (m === 'POST') return { status: 200, data: { id: 'ORPHAN', properties: {} } };
      return { status: 200 };
    });
    const r = await checkUserBuckets(T, 'U1', noSleep);
    assert.equal(r.verified, false);
    assert.ok(calls.includes('DELETE /um/users/U1/s3keys/ORPHAN'));
    assert.ok(!calls.some((c) => c.startsWith('GET https://s3.')));
  });

  const setup = (s3: (url: string) => { status: number; data?: unknown }) => mockIonos((m, url) => {
    if (m === 'GET' && url.includes('/s3keys')) return { status: 200, data: keyItems(0) };
    if (m === 'POST') return { status: 200, data: { id: 'TMP', properties: { secretKey: 'sek' } } };
    if (isS3(url)) return s3(url);
    return { status: 200 };
  });

  it('a new key not yet known (403) is retried with waits 5 s, 5 s, 10 s before the endpoint counts as failed', async () => {
    const sleeps: number[] = [];
    let fra = 0;
    setup((url) => {
      if (url.includes('eu-central-1')) return ++fra <= 2 ? { status: 403 } : { status: 200, data: xml('late') };
      return { status: 200, data: xml() };
    });
    const r = await checkUserBuckets(T, 'U1', async (ms) => { sleeps.push(ms); });
    assert.equal(r.verified, true);
    assert.deepEqual(r.buckets, [{ name: 'late', endpoint: 's3.eu-central-1.ionoscloud.com' }]);
    assert.deepEqual(sleeps, [5000, 5000, 5000]); // propagation, then two retries

    sleeps.length = 0;
    const calls = setup((url) => (url.includes('eu-central-2') ? { status: 403 } : { status: 200, data: xml() }));
    const r2 = await checkUserBuckets(T, 'U1', async (ms) => { sleeps.push(ms); });
    assert.equal(r2.verified, false);
    assert.match(r2.reason!, /s3\.eu-central-2\.ionoscloud\.com \(HTTP 403\)/);
    assert.deepEqual(sleeps, [5000, 5000, 5000, 10000]);
    assert.equal(calls.filter((c) => c === 'GET https://s3.eu-central-2.ionoscloud.com/').length, 4);
    assert.ok(calls.includes('DELETE /um/users/U1/s3keys/TMP'));
  });

  it('IONOS refuses the temporary key with 403: not verified, plain reason', async () => {
    mockIonos((m, url) => {
      if (m === 'GET' && url.includes('/s3keys')) return { status: 200, data: keyItems(0) };
      if (m === 'POST') return { status: 403 };
      return { status: 200 };
    });
    const r = await checkUserBuckets(T, 'U1', noSleep);
    assert.deepEqual(r, {
      verified: false, buckets: [],
      reason: 'IONOS refused a temporary S3 key (users without the S3 right cannot get one), so buckets could not be checked.',
    });
  });

  it('a 200 with an empty body is not a bucket list: not verified, endpoint named', async () => {
    const calls = setup((url) => (url.includes('eu-south-2') ? { status: 200, data: '' } : { status: 200, data: xml('a') }));
    const r = await checkUserBuckets(T, 'U1', noSleep);
    assert.equal(r.verified, false);
    assert.match(r.reason!, /s3\.eu-south-2\.ionoscloud\.com/);
    assert.ok(calls.includes('DELETE /um/users/U1/s3keys/TMP'));
  });

  it('a truncated list (ContinuationToken) is not verified but keeps the buckets found', async () => {
    setup((url) => (url.includes('eu-central-1')
      ? { status: 200, data: xml('one').replace('</ListAllMyBucketsResult>', '<ContinuationToken>t</ContinuationToken></ListAllMyBucketsResult>') }
      : { status: 200, data: xml() }));
    const r = await checkUserBuckets(T, 'U1', noSleep);
    assert.equal(r.verified, false);
    assert.match(r.reason!, /more buckets than one page/);
    assert.deepEqual(r.buckets, [{ name: 'one', endpoint: 's3.eu-central-1.ionoscloud.com' }]);
  });

  it('signs the Frankfurt request with region de', async () => {
    const axios = (await import('axios')).default;
    const seen: Record<string, string> = {};
    mockIonos((m, url) => {
      if (m === 'GET' && url.includes('/s3keys')) return { status: 200, data: keyItems(0) };
      if (m === 'POST') return { status: 200, data: { id: 'TMP', properties: { secretKey: 'sek' } } };
      return { status: 200, data: xml() };
    });
    const create = axios.create as unknown as () => { get: (url: string, cfg?: { headers: Record<string, string> }) => Promise<unknown> };
    const base = create();
    (axios as unknown as { create: () => unknown }).create = () => ({
      ...base,
      get: (url: string, cfg?: { headers: Record<string, string> }) => {
        if (cfg) seen[url] = cfg.headers.Authorization;
        return base.get(url, cfg);
      },
    });
    await checkUserBuckets(T, 'U1', noSleep);
    assert.match(seen['https://s3.eu-central-1.ionoscloud.com/'], /\/de\/s3\/aws4_request/);
    assert.match(seen['https://s3.eu-central-2.ionoscloud.com/'], /\/eu-central-2\/s3\/aws4_request/);
  });
});
