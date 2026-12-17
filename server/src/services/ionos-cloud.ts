import axios, { type AxiosInstance, type AxiosResponse } from 'axios';
import type {
  IonosUser,
  IonosUserListResponse,
  IonosGroup,
  IonosGroupProperties,
  IonosDatacenter,
  IonosDatacenterListResponse,
} from '../types/ionos.js';
import type { PermissionFlags } from '../types/app.js';
import { toGroupRights } from '../lib/rights.js';

const CLOUD_BASE = 'https://api.ionos.com/cloudapi/v6';

function createClient(adminToken: string): AxiosInstance {
  return axios.create({
    baseURL: CLOUD_BASE,
    timeout: 30000,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
  });
}

async function waitForCompletion(resp: AxiosResponse, adminToken: string, timeoutMs = 60000): Promise<void> {
  if (resp.status === 200 || resp.status === 201) return;
  const location = resp.headers['location'];
  if (!location) return;

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const statusResp = await axios.get(location, {
        headers: { Authorization: `Bearer ${adminToken}` },
        timeout: 10000,
      });
      const state = statusResp.data?.metadata?.status;
      if (state === 'DONE') return;
      if (state === 'FAILED') {
        throw new Error(`IONOS operation failed: ${statusResp.data?.metadata?.message ?? 'unknown'}`);
      }
    } catch (err) {
      if (axios.isAxiosError(err) && err.response?.status === 404) {
        // Resource might not be trackable yet
      } else if (!(err instanceof Error && err.message.includes('IONOS operation failed'))) {
        // Swallow non-fatal polling errors
      } else {
        throw err;
      }
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error('IONOS operation timed out');
}

/**
 * IONOS accepted a create (202) but the request did not reach DONE (failed or timed out).
 * The resource may still exist or appear later, so the caller must delete `resourceId` when rolling back.
 */
export class UnconfirmedCreateError extends Error {
  constructor(public readonly resourceId: string, message: string) {
    super(message);
    this.name = 'UnconfirmedCreateError';
  }
}

async function waitForCreate(resp: AxiosResponse, adminToken: string): Promise<void> {
  try {
    await waitForCompletion(resp, adminToken);
  } catch (err) {
    const id = resp.data?.id;
    if (typeof id === 'string' && id) throw new UnconfirmedCreateError(id, err instanceof Error ? err.message : 'unknown');
    throw err;
  }
}

// ── Users ──

export async function createUser(adminToken: string, params: {
  firstname: string;
  lastname: string;
  email: string;
  password: string;
}): Promise<IonosUser> {
  const client = createClient(adminToken);
  const resp = await client.post('/um/users', {
    properties: {
      firstname: params.firstname,
      lastname: params.lastname,
      email: params.email,
      password: params.password,
      administrator: false,
      active: true,
      forceSecAuth: false,
    },
  });
  await waitForCreate(resp, adminToken);
  return resp.data;
}

/** Cheap call used to check that an admin token is accepted by IONOS. Throws on 401/403. */
export async function verifyToken(adminToken: string): Promise<void> {
  const client = createClient(adminToken);
  await client.get('/um/users?depth=0');
}

export async function listUsers(adminToken: string): Promise<IonosUser[]> {
  const client = createClient(adminToken);
  const resp = await client.get<IonosUserListResponse>('/um/users?depth=1');
  return resp.data.items ?? [];
}

export async function getUser(adminToken: string, userId: string): Promise<IonosUser> {
  const client = createClient(adminToken);
  const resp = await client.get<IonosUser>(`/um/users/${userId}?depth=1`);
  return resp.data;
}

export async function deleteUser(adminToken: string, userId: string): Promise<void> {
  const client = createClient(adminToken);
  const resp = await client.delete(`/um/users/${userId}`);
  await waitForCompletion(resp, adminToken);
}

// ── Groups ──

function permissionsToGroupProperties(name: string, permissions: PermissionFlags): IonosGroupProperties {
  return { name, ...toGroupRights(permissions) };
}

export async function createGroup(adminToken: string, name: string, permissions: PermissionFlags): Promise<IonosGroup> {
  const client = createClient(adminToken);
  const resp = await client.post('/um/groups', {
    properties: permissionsToGroupProperties(name, permissions),
  });
  await waitForCreate(resp, adminToken);
  return resp.data;
}

export async function deleteGroup(adminToken: string, groupId: string): Promise<void> {
  const client = createClient(adminToken);
  const resp = await client.delete(`/um/groups/${groupId}`);
  await waitForCompletion(resp, adminToken);
}

export async function getGroup(adminToken: string, groupId: string): Promise<IonosGroup> {
  const client = createClient(adminToken);
  const resp = await client.get<IonosGroup>(`/um/groups/${groupId}?depth=1`);
  return resp.data;
}

export async function updateGroup(adminToken: string, groupId: string, name: string, permissions: PermissionFlags): Promise<void> {
  const client = createClient(adminToken);
  const resp = await client.put(`/um/groups/${groupId}`, {
    properties: permissionsToGroupProperties(name, permissions),
  });
  await waitForCompletion(resp, adminToken);
}

/** User ids that are members of the group. */
export async function listGroupUsers(adminToken: string, groupId: string): Promise<string[]> {
  const client = createClient(adminToken);
  const resp = await client.get<{ items?: Array<{ id: string }> }>(`/um/groups/${groupId}/users`);
  return (resp.data.items ?? []).map((u) => u.id);
}

export async function listUserGroups(adminToken: string, userId: string): Promise<Array<{ id: string; name: string }>> {
  const client = createClient(adminToken);
  const resp = await client.get<{ items?: Array<{ id: string; properties?: { name?: string } }> }>(
    `/um/users/${userId}/groups?depth=1`,
  );
  return (resp.data.items ?? []).map((g) => ({ id: g.id, name: g.properties?.name ?? '' }));
}

export async function removeUserFromGroup(adminToken: string, groupId: string, userId: string): Promise<void> {
  const client = createClient(adminToken);
  const resp = await client.delete(`/um/groups/${groupId}/users/${userId}`);
  await waitForCompletion(resp, adminToken);
}

export async function addUserToGroup(adminToken: string, groupId: string, userId: string): Promise<void> {
  const client = createClient(adminToken);
  const resp = await client.post(`/um/groups/${groupId}/users`, { id: userId });
  await waitForCompletion(resp, adminToken);
}

// ── Resource Sharing ──

export async function shareResourceWithGroup(
  adminToken: string,
  groupId: string,
  resourceId: string,
  editPrivilege: boolean,
  sharePrivilege: boolean,
): Promise<void> {
  const client = createClient(adminToken);
  const resp = await client.post(`/um/groups/${groupId}/shares/${resourceId}`, {
    properties: { editPrivilege, sharePrivilege },
  });
  await waitForCompletion(resp, adminToken);
}

export async function listGroupShares(
  adminToken: string,
  groupId: string,
): Promise<Array<{ resourceId: string; editPrivilege: boolean; sharePrivilege: boolean }>> {
  const client = createClient(adminToken);
  const resp = await client.get<{
    items?: Array<{ id: string; properties?: { editPrivilege?: boolean; sharePrivilege?: boolean } }>;
  }>(`/um/groups/${groupId}/shares?depth=1`);
  return (resp.data.items ?? []).map((s) => ({
    resourceId: s.id,
    editPrivilege: s.properties?.editPrivilege === true,
    sharePrivilege: s.properties?.sharePrivilege === true,
  }));
}

export async function updateShare(
  adminToken: string,
  groupId: string,
  resourceId: string,
  editPrivilege: boolean,
  sharePrivilege: boolean,
): Promise<void> {
  const client = createClient(adminToken);
  const resp = await client.put(`/um/groups/${groupId}/shares/${resourceId}`, {
    properties: { editPrivilege, sharePrivilege },
  });
  await waitForCompletion(resp, adminToken);
}

export async function unshareResource(adminToken: string, groupId: string, resourceId: string): Promise<void> {
  const client = createClient(adminToken);
  const resp = await client.delete(`/um/groups/${groupId}/shares/${resourceId}`);
  await waitForCompletion(resp, adminToken);
}

// ── S3 keys ──

export async function listS3Keys(adminToken: string, userId: string): Promise<Array<{ id: string; active: boolean }>> {
  const client = createClient(adminToken);
  const resp = await client.get<{ items?: Array<{ id: string; properties?: { active?: boolean } }> }>(
    `/um/users/${userId}/s3keys?depth=1`,
  );
  return (resp.data.items ?? []).map((k) => ({ id: k.id, active: k.properties?.active === true }));
}

/** Thrown when IONOS created a key but returned no secret: carries the key id so the caller can delete it. */
export class S3KeyIncompleteError extends Error {
  constructor(public readonly keyId: string) {
    super('Unexpected S3 key response from IONOS (no secret key)');
    this.name = 'S3KeyIncompleteError';
  }
}

/** The secret key is only returned here, once. */
export async function createS3Key(adminToken: string, userId: string): Promise<{ id: string; secretKey: string }> {
  const client = createClient(adminToken);
  const resp = await client.post(`/um/users/${userId}/s3keys`);
  await waitForCreate(resp, adminToken);
  const secretKey = resp.data?.properties?.secretKey;
  if (!resp.data?.id) throw new Error('Unexpected S3 key response from IONOS');
  if (!secretKey) throw new S3KeyIncompleteError(resp.data.id);
  return { id: resp.data.id, secretKey };
}

export async function setS3KeyActive(adminToken: string, userId: string, keyId: string, active: boolean): Promise<void> {
  const client = createClient(adminToken);
  const resp = await client.put(`/um/users/${userId}/s3keys/${keyId}`, { properties: { active } });
  await waitForCompletion(resp, adminToken);
}

export async function deleteS3Key(adminToken: string, userId: string, keyId: string): Promise<void> {
  const client = createClient(adminToken);
  const resp = await client.delete(`/um/users/${userId}/s3keys/${keyId}`);
  await waitForCompletion(resp, adminToken);
}

// ── Resources ──

export async function listDatacenters(adminToken: string): Promise<IonosDatacenter[]> {
  const client = createClient(adminToken);
  const resp = await client.get<IonosDatacenterListResponse>('/datacenters?depth=1');
  return resp.data.items ?? [];
}


export type ShareableType = 'datacenter' | 'k8s' | 'ipblock' | 'snapshot';
export interface ShareableResource { id: string; type: ShareableType; name: string; location?: string }

const SHAREABLE_SOURCES: Array<{ type: ShareableType; path: string }> = [
  { type: 'datacenter', path: '/datacenters?depth=1' },
  { type: 'k8s', path: '/k8s?depth=1' },
  { type: 'ipblock', path: '/ipblocks?depth=1' },
  { type: 'snapshot', path: '/snapshots?depth=1' },
];

/** Resources that can be shared with a group. A type that fails to load is left out and named in `warnings`. */
export async function listShareable(adminToken: string): Promise<{ items: ShareableResource[]; warnings: string[] }> {
  const client = createClient(adminToken);
  const results = await Promise.allSettled(
    SHAREABLE_SOURCES.map((s) =>
      client.get<{ items?: Array<{ id: string; properties?: { name?: string; location?: string } }> }>(s.path),
    ),
  );
  const items: ShareableResource[] = [];
  const warnings: string[] = [];
  results.forEach((r, i) => {
    const { type } = SHAREABLE_SOURCES[i];
    if (r.status === 'rejected') {
      warnings.push(`Could not load ${type} resources`);
      return;
    }
    for (const it of r.value.data.items ?? []) {
      const entry: ShareableResource = { id: it.id, type, name: it.properties?.name ?? it.id };
      if (it.properties?.location) entry.location = it.properties.location;
      items.push(entry);
    }
  });
  return { items, warnings };
}
