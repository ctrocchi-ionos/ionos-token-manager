import '../test-setup.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'net';
import { mockIonos } from '../test-helpers.js';

mockIonos(() => ({ status: 200 }));
const { PRESETS, getPreset } = await import('./presets.js');
const { createApp } = await import('../app.js');

const server = createApp().listen(0);
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
after(() => { server.closeAllConnections(); server.close(); });

const on = (id: string) => Object.entries(getPreset(id)!.permissions).filter(([, v]) => v).map(([k]) => k);

test('VDC Operator: 27 rights on, createDataCenter and IAM off, DCD token, no S3 key', () => {
  const p = getPreset('vdc-operator')!;
  assert.equal(Object.keys(p.permissions).length, 29);
  assert.equal(on('vdc-operator').length, 27);
  assert.equal(p.permissions.createDataCenter, false);
  assert.equal(p.permissions.accessAndManageIamResources, false);
  assert.deepEqual(p.credentials, { dcdToken: true, s3Key: false });
});

test('S3 only: s3Privilege alone, no DCD token, one S3 key, no shares', () => {
  const p = getPreset('s3-only')!;
  assert.deepEqual(on('s3-only'), ['s3Privilege']);
  assert.deepEqual(p.credentials, { dcdToken: false, s3Key: true });
  assert.equal(p.allowShares, false);
});

test('Read-only: no rights, view-only shares, DCD token', () => {
  const p = getPreset('read-only')!;
  assert.equal(on('read-only').length, 0);
  assert.equal(p.viewOnlyShares, true);
  assert.deepEqual(p.credentials, { dcdToken: true, s3Key: false });
});

test('AI Model Hub: only that right, DCD token', () => {
  assert.deepEqual(on('ai-model-hub'), ['accessAndManageAiModelHub']);
  assert.equal(getPreset('ai-model-hub')!.credentials.dcdToken, true);
  assert.equal(getPreset('nope'), undefined);
  assert.equal(PRESETS.length, 4);
});

const call = (path: string, init: RequestInit = {}) => fetch(`${base}${path}`, {
  ...init,
  headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'token-manager', 'X-Auth-Email': 'presets@ionos.com', ...(init.headers ?? {}) },
});

test('GET /api/templates lists the 4 presets first, then custom templates with defaults', async () => {
  const made = await call('/templates', { method: 'POST', body: JSON.stringify({ name: 'mine', permissions: { s3Privilege: true } }) });
  assert.equal(made.status, 201);
  const { data } = await (await call('/templates')).json();
  assert.deepEqual(data.slice(0, 4).map((t: { id: string }) => t.id), ['vdc-operator', 's3-only', 'read-only', 'ai-model-hub']);
  assert.ok(data.slice(0, 4).every((t: { isBuiltin: boolean }) => t.isBuiltin));
  const custom = data[4];
  assert.equal(custom.name, 'mine');
  assert.equal(custom.isBuiltin, false);
  assert.equal(custom.viewOnlyShares, false);
  assert.equal(custom.allowShares, true);
  assert.deepEqual(custom.credentials, { dcdToken: true, s3Key: false });
});

test('PUT and DELETE on a preset id are 400', async () => {
  const put = await call('/templates/vdc-operator', { method: 'PUT', body: JSON.stringify({ name: 'x' }) });
  assert.equal(put.status, 400);
  assert.match(JSON.stringify(await put.json()), /Built-in presets cannot be changed/);
  const del = await call('/templates/s3-only', { method: 'DELETE' });
  assert.equal(del.status, 400);
});
