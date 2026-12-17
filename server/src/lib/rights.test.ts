import test from 'node:test';
import assert from 'node:assert/strict';
import { IONOS_RIGHTS, toGroupRights, VDC_OPERATOR_EXCLUDED } from './rights.js';

test('IONOS_RIGHTS has 29 unique names incl. the new ones', () => {
  assert.equal(IONOS_RIGHTS.length, 29);
  assert.equal(new Set(IONOS_RIGHTS).size, 29);
  for (const n of ['accessAndManageTracing', 'accessAndManageNextcloudWorkspace', 'accessKms', 'manageKms']) {
    assert.ok((IONOS_RIGHTS as readonly string[]).includes(n), n);
  }
});

test('toGroupRights({}) has 29 keys, all false', () => {
  const r = toGroupRights({});
  assert.equal(Object.keys(r).length, 29);
  assert.ok(Object.values(r).every((v) => v === false));
});

test('toGroupRights keeps a right that is set', () => {
  assert.equal(toGroupRights({ manageKms: true }).manageKms, true);
});

test('VDC operator excludes data centre creation and IAM', () => {
  assert.deepEqual(VDC_OPERATOR_EXCLUDED, ['createDataCenter', 'accessAndManageIamResources']);
});
