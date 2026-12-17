const BASE_URL = '/api';

interface ApiResponse<T> {
  success: boolean;
  data?: T;
  error?: { code: string; message: string; details?: unknown };
  pagination?: { total: number; page: number; limit: number };
}

export class ApiError extends Error {
  constructor(
    message: string,
    public code: string,
    public statusCode: number,
    public details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

let currentAccountId: string | null = null;

/** The DCD account every account-scoped call is made for (set by AccountProvider). */
export function setCurrentAccountId(id: string | null): void {
  currentAccountId = id;
}

function buildHeaders(extra?: HeadersInit): Headers {
  const headers = new Headers(extra);
  headers.set('X-Requested-With', 'token-manager');
  if (currentAccountId) headers.set('X-DCD-Account', currentAccountId);
  return headers;
}

/** fetch() against the API with the CSRF and account headers. */
export function apiFetch(path: string, options?: RequestInit): Promise<Response> {
  return fetch(`${BASE_URL}${path}`, { ...options, headers: buildHeaders(options?.headers) });
}

/**
 * Download a file from the API and save it in the browser. Throws an ApiError with the server's message
 * when the download fails, so an error page is never saved as the file.
 */
export async function downloadFromApi(path: string, fallbackName: string): Promise<void> {
  const res = await apiFetch(path);
  const type = res.headers.get('content-type') ?? '';
  // None of our downloads is HTML: an HTML page here is the SSO proxy's sign-in page
  if (res.ok && type.includes('text/html')) throw nonJsonError(new Response(null, { status: 401 }));
  if (!res.ok) {
    if (!type.includes('application/json') || res.status === 401) throw nonJsonError(res);
    const json = (await res.json()) as ApiResponse<unknown>;
    throw new ApiError(json.error?.message ?? 'Download failed', json.error?.code ?? 'UNKNOWN', res.status);
  }
  const blob = await res.blob();
  const name = res.headers.get('content-disposition')?.match(/filename="?([^";]+)"?/)?.[1] ?? fallbackName;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000); // some browsers start the download after click() returns
}

/** The error for a response that is not our JSON (e.g. the SSO proxy's login or error page). */
function nonJsonError(res: Response): ApiError {
  if (res.status === 401 || res.status === 403) {
    return new ApiError('Your session has expired. Reload the page to sign in again.', 'SESSION_EXPIRED', res.status);
  }
  return new ApiError(`The server answered unexpectedly (HTTP ${res.status}). Try again in a moment.`, 'UNEXPECTED_RESPONSE', res.status);
}

async function request<T>(path: string, options?: RequestInit): Promise<ApiResponse<T>> {
  const headers = buildHeaders(options?.headers);
  headers.set('Content-Type', 'application/json');
  const res = await fetch(`${BASE_URL}${path}`, { ...options, headers });

  if (!res.headers.get('content-type')?.includes('application/json')) throw nonJsonError(res);
  const json: ApiResponse<T> = await res.json();
  if (res.status === 401 && json.error?.code === 'UNAUTHORIZED') {
    throw new ApiError('You are not signed in, or your session has expired. Reload the page to sign in again.', 'SESSION_EXPIRED', 401);
  }
  if (!json.success) {
    throw new ApiError(
      json.error?.message ?? 'Request failed',
      json.error?.code ?? 'UNKNOWN',
      res.status,
      json.error?.details,
    );
  }
  return json;
}

// ── Users ──

export interface SharedResource {
  resourceId: string;
  type: string;
  name: string;
  editPrivilege: boolean;
  sharePrivilege: boolean;
}

export type Rights = Record<string, boolean>;
export type UserStatus = 'active' | 'deleted' | 'error';
export type DeleteMode = 'delete_in_ionos' | 'keep_in_ionos';
export type CredentialKind = 'dcd_token' | 's3_key';
export type CredentialStatus = 'active' | 'paused' | 'revoked' | 'expired';

export interface DriftItem {
  id: string;
  kind: 'user-missing' | 'group-missing' | 'not-in-group' | 'rights' | 'share-missing' | 'share-extra' | 'share-flags'
    | 'token-missing' | 'token-unknown' | 'key-missing' | 'key-unknown' | 'key-active' | 'group-name' | 'password';
  message: string;
  canAccept: boolean;
  canReapply: boolean;
}

export interface Credential {
  id: string;
  kind: CredentialKind;
  label: string;
  /** S3: the full access key; DCD token: its kid. */
  ionosRef: string;
  expiresAt: string | null;
  status: CredentialStatus;
  createdAt: string;
  revokedAt: string | null;
}

export interface ManagedUser {
  id: string;
  accountId: string;
  name: string;
  description: string | null;
  email: string;
  ionosUserId: string;
  ionosGroupId: string;
  permissions: Rights;
  sharedResources: SharedResource[];
  presetId: string | null;
  origin: string;
  deleteMode: DeleteMode;
  autoCleanup: boolean;
  status: UserStatus;
  createdAt: string;
  deletedAt: string | null;
  hasPassword: boolean;
  lastSyncAt: string | null;
  drift: DriftItem[];
  credentials: Credential[];
}

/** One row of the list: the user without its drift items, plus their count. */
export type ManagedUserRow = Omit<ManagedUser, 'drift'> & { driftCount: number };

export type ManagedUserDetail = ManagedUser & { syncStale: boolean };

export interface UserStats {
  users: number;
  tokensActive: number;
  tokensExpiring30: number;
  tokensExpiring7: number;
  s3Active: number;
  s3Paused: number;
  drift: number;
}

export interface CreateUserPayload {
  name: string;
  description?: string;
  presetId?: string;
  permissions: Rights;
  sharedResources: SharedResource[];
  dcdToken?: { label: string; ttlSeconds: number };
  s3Key?: { label: string };
  deleteMode?: DeleteMode;
  autoCleanup?: boolean;
}

export interface UpdateUserPayload {
  name?: string;
  description?: string | null;
  deleteMode?: DeleteMode;
  autoCleanup?: boolean;
  permissions?: Rights;
  sharedResources?: SharedResource[];
}

/** Secrets are shown once, here, and never stored. */
export interface CreateUserResult {
  user: ManagedUser;
  secrets: { dcdToken?: string; s3AccessKey?: string; s3SecretKey?: string };
}

export interface DeletePreview {
  bucketCheck: { verified: boolean; buckets: Array<{ name: string; endpoint: string }>; reason?: string };
  groupWillBeDeleted: boolean;
  tokens: number;
  s3Keys: number;
  needsPhrase: boolean;
}

export interface ShareableResource {
  id: string;
  type: string;
  name: string;
  location?: string;
}

export async function listUsers(params?: {
  status?: 'active' | 'deleted' | 'error' | 'all';
  search?: string;
  drift?: boolean;
  expiring?: number;
  page?: number;
  limit?: number;
}) {
  const qs = new URLSearchParams();
  if (params?.status) qs.set('status', params.status);
  if (params?.search) qs.set('search', params.search);
  if (params?.drift) qs.set('drift', 'true');
  if (params?.expiring !== undefined) qs.set('expiring', String(params.expiring));
  if (params?.page) qs.set('page', String(params.page));
  if (params?.limit) qs.set('limit', String(params.limit));
  const qstr = qs.toString();
  return request<{ items: ManagedUserRow[]; total: number }>(`/users${qstr ? `?${qstr}` : ''}`);
}

export async function getUserStats() {
  return request<UserStats>('/users/stats');
}

export async function getUser(id: string) {
  return request<ManagedUserDetail>(`/users/${id}`);
}

export async function createUser(payload: CreateUserPayload) {
  return request<CreateUserResult>('/users', { method: 'POST', body: JSON.stringify(payload) });
}

export async function updateUser(id: string, payload: UpdateUserPayload) {
  return request<ManagedUser>(`/users/${id}`, { method: 'PATCH', body: JSON.stringify(payload) });
}

export async function giveOwnGroup(id: string) {
  return request<ManagedUser>(`/users/${id}/own-group`, { method: 'POST' });
}

export async function addUserToken(id: string, payload: { label: string; ttlSeconds: number }) {
  return request<{ user: ManagedUser; secrets: { dcdToken: string } }>(`/users/${id}/tokens`, { method: 'POST', body: JSON.stringify(payload) });
}

export async function removeUserToken(id: string, credId: string) {
  return request<{ message: string }>(`/users/${id}/tokens/${credId}`, { method: 'DELETE' });
}

export async function addS3Key(id: string, payload: { label: string }) {
  return request<{ user: ManagedUser; secrets: { s3AccessKey: string; s3SecretKey: string } }>(`/users/${id}/s3keys`, { method: 'POST', body: JSON.stringify(payload) });
}

export async function setS3KeyPaused(id: string, credId: string, paused: boolean) {
  return request<ManagedUser>(`/users/${id}/s3keys/${credId}`, { method: 'PATCH', body: JSON.stringify({ paused }) });
}

export async function removeS3Key(id: string, credId: string) {
  return request<{ message: string }>(`/users/${id}/s3keys/${credId}`, { method: 'DELETE' });
}

export async function getDeletePreview(id: string) {
  return request<DeletePreview>(`/users/${id}/delete-preview`);
}

export async function deleteUser(id: string, payload: { mode: 'stop_managing' | 'delete_in_ionos'; phrase?: string }) {
  return request<{ message: string }>(`/users/${id}`, { method: 'DELETE', body: JSON.stringify(payload) });
}

/** Sync check of one user (talks to IONOS). */
export async function syncUser(id: string) {
  return request<ManagedUserDetail>(`/users/${id}/sync`, { method: 'POST' });
}

export async function resolveDrift(id: string, driftId: string, action: 'accept' | 'reapply') {
  return request<ManagedUserDetail>(`/users/${id}/sync/resolve`, { method: 'POST', body: JSON.stringify({ driftId, action }) });
}

/** Sync check of every active user of the account. */
export async function syncAllUsers() {
  return request<{ checked: number; withDrift: number }>('/users/sync-all', { method: 'POST' });
}

/** Adopt an existing IONOS user of the account. */
export async function adoptUser(ionosUserId: string, payload: { name: string; password?: string }) {
  return request<ManagedUser>(`/account/users/${ionosUserId}/adopt`, { method: 'POST', body: JSON.stringify(payload) });
}

export async function listShareable() {
  return request<{ items: ShareableResource[]; warnings: string[] }>('/resources/shareable');
}

// ── Presets (built-in first, then custom) ──

export interface PermissionTemplate {
  id: string;
  name: string;
  description: string | null;
  permissions: Record<string, boolean>;
  sharedResourceTypes: string[];
  isBuiltin: boolean;
  viewOnlyShares: boolean;
  allowShares: boolean;
  credentials: { dcdToken: boolean; s3Key: boolean };
  createdAt: string;
  updatedAt: string;
}

export async function listTemplates() {
  return request<PermissionTemplate[]>('/templates');
}

export async function createTemplate(payload: {
  name: string;
  description?: string;
  permissions: Record<string, boolean>;
  sharedResourceTypes?: string[];
}) {
  return request<PermissionTemplate>('/templates', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function deleteTemplate(id: string) {
  return request<{ message: string }>(`/templates/${id}`, { method: 'DELETE' });
}

// ── Resources ──

export interface DatacenterInfo {
  id: string;
  name: string;
  description: string | null;
  location: string;
}

export async function listDatacenters() {
  return request<DatacenterInfo[]>('/resources/datacenters');
}

// ── Current User ──

export async function getMe() {
  return request<{ email: string }>('/me');
}

// ── DCD accounts ──

export interface DcdAccount {
  id: string;
  label: string;
  contractNumber: number;
  hasToken: boolean;
  tokenId: string | null;
  expiresAt: string | null;
  daysRemaining: number;
  tokensHoldingAccess: number;
  updatedAt: string;
  expired: boolean;
}

export async function listDcdAccounts() {
  return request<DcdAccount[]>('/dcd-accounts');
}

export async function addDcdAccount(label: string, token: string) {
  return request<DcdAccount>('/dcd-accounts', { method: 'POST', body: JSON.stringify({ label, token }) });
}

export async function replaceDcdAccountToken(id: string, token: string) {
  return request<DcdAccount>(`/dcd-accounts/${id}/token`, { method: 'PUT', body: JSON.stringify({ token }) });
}

export async function renameDcdAccount(id: string, label: string) {
  return request<DcdAccount>(`/dcd-accounts/${id}`, { method: 'PATCH', body: JSON.stringify({ label }) });
}

export async function removeDcdAccount(id: string) {
  return request<{ message: string }>(`/dcd-accounts/${id}`, { method: 'DELETE' });
}

// ── My backup ──

export interface RestoreResult {
  format: 'workspace' | 'legacy';
  accounts: number;
  users: number;
  templates: number;
  skipped: number;
}

export async function restoreMyBackup(db: string, key: string) {
  return request<RestoreResult>('/backup/restore', { method: 'POST', body: JSON.stringify({ db, key }) });
}

// ── Account ──

export interface AccountUser {
  ionosUserId: string;
  email: string;
  firstname: string;
  lastname: string;
  admin: boolean;
  active: boolean;
  createdDate: string | null;
  category: 'admin' | 'managed' | 'managed_elsewhere' | 'external';
  managedTokenId?: string;
  managedTokenName?: string;
  managedTokenStatus?: string;
  possiblyFormerManaged?: boolean;
  adminTokenStatus?: {
    expiresAt: string | null;
    daysRemaining: number;
    lastUpdatedAt: string | null;
  };
}

export interface OrphanToken {
  tokenId: string;
  createdDate: string | null;
  expirationDate: string | null;
  expired: boolean;
}

export interface AccountData {
  contractNumber: number;
  adminUserId: string;
  users: AccountUser[];
  summary: { total: number; admin: number; managed: number; managed_elsewhere: number; external: number };
  orphanTokens: OrphanToken[];
}

export async function getAccountUsers() {
  return request<AccountData>('/account/users');
}

export async function deleteExternalUser(userId: string) {
  return request<{ message: string }>(`/account/external-users/${userId}`, { method: 'DELETE' });
}

// ── Audit ──

export interface AuditEntry {
  id: number;
  accountId: string | null;
  action: string;
  entityType: string | null;
  entityId: string | null;
  details: Record<string, unknown> | null;
  success: boolean;
  errorMessage: string | null;
  createdAt: string;
}

export async function listAuditLog(params?: {
  action?: string;
  entityType?: string;
  page?: number;
  limit?: number;
}) {
  const qs = new URLSearchParams();
  if (params?.action) qs.set('action', params.action);
  if (params?.entityType) qs.set('entityType', params.entityType);
  if (params?.page) qs.set('page', String(params.page));
  if (params?.limit) qs.set('limit', String(params.limit));
  const qstr = qs.toString();
  return request<AuditEntry[]>(`/audit${qstr ? `?${qstr}` : ''}`);
}
