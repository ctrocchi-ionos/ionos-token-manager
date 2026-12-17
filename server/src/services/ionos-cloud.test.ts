import '../test-setup.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as cloud from './ionos-cloud.js';
import * as auth from './ionos-auth.js';
import { mockIonos } from '../test-helpers.js';

const T = 'admin-token';

describe('groups', () => {
  it('getGroup reads the group', async () => {
    const calls = mockIonos(() => ({ status: 200, data: { id: 'G1', properties: { name: 'tm-x' } } }));
    const g = await cloud.getGroup(T, 'G1');
    assert.equal(g.properties.name, 'tm-x');
    assert.deepEqual(calls, ['GET /um/groups/G1?depth=1']);
  });

  it('updateGroup PUTs name and all 29 rights', async () => {
    let body: any;
    const calls = mockIonos((_m, _u, b) => { body = b; return { status: 202 }; });
    await cloud.updateGroup(T, 'G1', 'tm-y', {});
    assert.deepEqual(calls, ['PUT /um/groups/G1']);
    assert.equal(body.properties.name, 'tm-y');
    assert.equal(Object.keys(body.properties).length, 30); // name + 29 rights
    for (const k of ['accessKms', 'manageKms']) assert.ok(k in body.properties);
  });

  it('listGroupUsers returns user ids', async () => {
    const calls = mockIonos(() => ({ status: 200, data: { items: [{ id: 'U1' }, { id: 'U2' }] } }));
    assert.deepEqual(await cloud.listGroupUsers(T, 'G1'), ['U1', 'U2']);
    assert.deepEqual(calls, ['GET /um/groups/G1/users']);
  });

  it('listUserGroups returns id and name', async () => {
    const calls = mockIonos(() => ({ status: 200, data: { items: [{ id: 'G1', properties: { name: 'tm-a' } }] } }));
    assert.deepEqual(await cloud.listUserGroups(T, 'U1'), [{ id: 'G1', name: 'tm-a' }]);
    assert.deepEqual(calls, ['GET /um/users/U1/groups?depth=1']);
  });

  it('removeUserFromGroup DELETEs the membership', async () => {
    const calls = mockIonos(() => ({ status: 202 }));
    await cloud.removeUserFromGroup(T, 'G1', 'U1');
    assert.deepEqual(calls, ['DELETE /um/groups/G1/users/U1']);
  });
});

describe('shares', () => {
  it('listGroupShares maps privileges', async () => {
    const calls = mockIonos(() => ({ status: 200, data: { items: [{ id: 'R1', properties: { editPrivilege: true, sharePrivilege: false } }] } }));
    assert.deepEqual(await cloud.listGroupShares(T, 'G1'), [{ resourceId: 'R1', editPrivilege: true, sharePrivilege: false }]);
    assert.deepEqual(calls, ['GET /um/groups/G1/shares?depth=1']);
  });

  it('updateShare PUTs the privileges', async () => {
    let body: any;
    const calls = mockIonos((_m, _u, b) => { body = b; return { status: 202 }; });
    await cloud.updateShare(T, 'G1', 'R1', true, false);
    assert.deepEqual(calls, ['PUT /um/groups/G1/shares/R1']);
    assert.deepEqual(body, { properties: { editPrivilege: true, sharePrivilege: false } });
  });

  it('unshareResource DELETEs the share', async () => {
    const calls = mockIonos(() => ({ status: 202 }));
    await cloud.unshareResource(T, 'G1', 'R1');
    assert.deepEqual(calls, ['DELETE /um/groups/G1/shares/R1']);
  });
});

describe('S3 keys', () => {
  it('listS3Keys maps id and active', async () => {
    const calls = mockIonos(() => ({ status: 200, data: { items: [{ id: 'K1', properties: { active: true } }, { id: 'K2', properties: { active: false } }] } }));
    assert.deepEqual(await cloud.listS3Keys(T, 'U1'), [{ id: 'K1', active: true }, { id: 'K2', active: false }]);
    assert.deepEqual(calls, ['GET /um/users/U1/s3keys?depth=1']);
  });

  it('createS3Key returns id and secret', async () => {
    const calls = mockIonos(() => ({ status: 201, data: { id: 'EEAA', properties: { secretKey: 's' } } }));
    assert.deepEqual(await cloud.createS3Key(T, 'U1'), { id: 'EEAA', secretKey: 's' });
    assert.deepEqual(calls, ['POST /um/users/U1/s3keys']);
  });

  it('createS3Key fails when no secret comes back', async () => {
    mockIonos(() => ({ status: 201, data: { id: 'EEAA', properties: {} } }));
    await assert.rejects(cloud.createS3Key(T, 'U1'));
  });

  it('setS3KeyActive PUTs active', async () => {
    let body: any;
    const calls = mockIonos((_m, _u, b) => { body = b; return { status: 202 }; });
    await cloud.setS3KeyActive(T, 'U1', 'K1', false);
    assert.deepEqual(calls, ['PUT /um/users/U1/s3keys/K1']);
    assert.deepEqual(body, { properties: { active: false } });
  });

  it('deleteS3Key DELETEs the key', async () => {
    const calls = mockIonos(() => ({ status: 202 }));
    await cloud.deleteS3Key(T, 'U1', 'K1');
    assert.deepEqual(calls, ['DELETE /um/users/U1/s3keys/K1']);
  });
});

describe('listShareable', () => {
  const data: Record<string, unknown> = {
    '/datacenters?depth=1': { items: [{ id: 'D1', properties: { name: 'dc', location: 'de/fra' } }] },
    '/k8s?depth=1': { items: [{ id: 'K1', properties: { name: 'cluster' } }] },
    '/ipblocks?depth=1': { items: [{ id: 'I1', properties: { name: 'ips', location: 'de/txl' } }] },
    '/snapshots?depth=1': { items: [{ id: 'S1', properties: { name: 'snap', location: 'de/fra' } }] },
  };

  it('merges the four types', async () => {
    mockIonos((_m, url) => ({ status: 200, data: data[url] }));
    const r = await cloud.listShareable(T);
    assert.deepEqual(r.warnings, []);
    assert.deepEqual(r.items.map((i) => `${i.type}:${i.id}`), ['datacenter:D1', 'k8s:K1', 'ipblock:I1', 'snapshot:S1']);
    assert.deepEqual(r.items[0], { id: 'D1', type: 'datacenter', name: 'dc', location: 'de/fra' });
    assert.deepEqual(r.items[1], { id: 'K1', type: 'k8s', name: 'cluster' });
  });

  it('omits a failing type and warns once', async () => {
    mockIonos((_m, url) => (url.startsWith('/k8s') ? { status: 500 } : { status: 200, data: data[url] }));
    const r = await cloud.listShareable(T);
    assert.deepEqual(r.items.map((i) => i.type), ['datacenter', 'ipblock', 'snapshot']);
    assert.equal(r.warnings.length, 1);
  });
});

describe('listTokensAsUser', () => {
  it('lists tokens with Basic auth', async () => {
    const calls = mockIonos(() => ({ status: 200, data: { tokens: [{ id: 't1', href: '', createdDate: '', expirationDate: '' }] } }));
    const t = await auth.listTokensAsUser('u@x', 'pw');
    assert.equal(t.length, 1);
    assert.deepEqual(calls, ['GET /tokens']);
  });
});

describe('createS3Key without secret', () => {
  it('throws S3KeyIncompleteError carrying the created key id', async () => {
    mockIonos(() => ({ status: 200, data: { id: 'K9', properties: {} } }));
    await assert.rejects(cloud.createS3Key(T, 'U1'), (e: any) => e instanceof cloud.S3KeyIncompleteError && e.keyId === 'K9');
  });
});

describe('create answered 202 that does not reach DONE', () => {
  it('throws UnconfirmedCreateError carrying the id, so the caller can delete it', async () => {
    mockIonos((method) => (method === 'POST'
      ? { status: 202, data: { id: 'G7' }, headers: { location: 'https://api.ionos.com/cloudapi/v6/requests/r1/status' } }
      : { status: 200, data: { metadata: { status: 'FAILED', message: 'quota' } } }));
    await assert.rejects(cloud.createGroup(T, 'tm-x', {}), (e: any) =>
      e instanceof cloud.UnconfirmedCreateError && e.resourceId === 'G7' && /quota/.test(e.message));
  });
});
