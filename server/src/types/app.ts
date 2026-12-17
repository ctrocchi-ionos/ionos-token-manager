import type { RightName } from '../lib/rights.js';
import type { CredentialKind, CredentialStatus, DeleteMode, Origin, UserStatus } from '../workspace/types.js';

// Permission flags (matches IONOS group properties)
export interface PermissionFlags {
  createDataCenter?: boolean;
  createSnapshot?: boolean;
  reserveIp?: boolean;
  accessActivityLog?: boolean;
  createPcc?: boolean;
  s3Privilege?: boolean;
  createBackupUnit?: boolean;
  createInternetAccess?: boolean;
  createK8sCluster?: boolean;
  createFlowLog?: boolean;
  accessAndManageMonitoring?: boolean;
  accessAndManageCertificates?: boolean;
  accessAndManageLogging?: boolean;
  manageDBaaS?: boolean;
  accessAndManageDns?: boolean;
  manageRegistry?: boolean;
  accessAndManageCdn?: boolean;
  accessAndManageVpn?: boolean;
  accessAndManageApiGateway?: boolean;
  accessAndManageKaas?: boolean;
  accessAndManageNetworkFileStorage?: boolean;
  accessAndManageAiModelHub?: boolean;
  createNetworkSecurityGroups?: boolean;
  accessAndManageIamResources?: boolean;
  manageDataplatform?: boolean;
  accessAndManageTracing?: boolean;
  accessAndManageNextcloudWorkspace?: boolean;
  accessKms?: boolean;
  manageKms?: boolean;
}

export interface SharedResource {
  resourceId: string;
  type: string;
  name: string;
  editPrivilege: boolean;
  sharePrivilege: boolean;
}

// API response format for managed token
export interface ManagedTokenResponse {
  id: string;
  accountId: string;
  name: string;
  description: string | null;
  ionosTokenId: string | null;
  ionosUserId: string;
  ionosGroupId: string;
  subUserEmail: string;
  permissions: PermissionFlags;
  sharedResources: SharedResource[];
  templateId: string | null;
  ttlSeconds: number;
  createdAt: string;
  expiresAt: string;
  lastRegeneratedAt: string | null;
  status: string;
  cleanupOnDelete: boolean;
  cleanedUpAt: string | null;
}

// Token creation request
export interface CreateTokenRequest {
  name: string;
  description?: string;
  permissions: PermissionFlags;
  sharedResources?: SharedResource[];
  ttlSeconds: number;
  templateId?: string;
  cleanupOnDelete?: boolean;
}

// Token creation result (includes the JWT shown once)
export interface CreateTokenResult extends ManagedTokenResponse {
  tokenValue: string;
}

export interface PermissionTemplateResponse {
  id: string;
  name: string;
  description: string | null;
  permissions: PermissionFlags;
  sharedResourceTypes: string[];
  isBuiltin: boolean;
  viewOnlyShares: boolean;
  allowShares: boolean;
  credentials: { dcdToken: boolean; s3Key: boolean };
  createdAt: string;
  updatedAt: string;
}

// Audit log
export interface AuditLogResponse {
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

// ── Users (v3) ──

export const SHAREABLE_TYPES = ['datacenter', 'k8s', 'ipblock', 'snapshot'] as const;

export interface CreateUserRequest {
  name: string;
  description?: string;
  presetId?: string;
  /** Zero rights is allowed. Missing rights are sent as false. */
  permissions: Partial<Record<RightName, boolean>>;
  /** type is one of SHAREABLE_TYPES. */
  sharedResources: SharedResource[];
  dcdToken?: { label: string; ttlSeconds: number };
  s3Key?: { label: string };
  deleteMode?: DeleteMode;
  autoCleanup?: boolean;
}

export interface UpdateUserAccessRequest {
  permissions?: Partial<Record<RightName, boolean>>;
  sharedResources?: SharedResource[];
}

export interface UpdateUserMetaRequest {
  name?: string;
  description?: string | null;
  deleteMode?: DeleteMode;
  autoCleanup?: boolean;
}

/** One difference between the DB and IONOS found by the sync check. */
export interface DriftItem {
  /** Stable, e.g. 'rights' | 'share:<resId>' | 'token:<kid>' | 'key:<akid>' | 'group-name' | 'user-missing' | 'group-missing' | 'membership' | 'password'. */
  id: string;
  kind: 'user-missing' | 'group-missing' | 'not-in-group' | 'rights' | 'share-missing' | 'share-extra' | 'share-flags'
    | 'token-missing' | 'token-unknown' | 'key-missing' | 'key-unknown' | 'key-active' | 'group-name' | 'password';
  message: string;
  canAccept: boolean;
  canReapply: boolean;
}

export interface CredentialResponse {
  id: string;
  kind: CredentialKind;
  label: string;
  /** S3: the full access key; DCD token: its kid. */
  ionosRef: string;
  expiresAt: string | null;
  status: CredentialStatus;
  createdAt: string;
  revokedAt: string | null;
  /** The tool never keeps a secret after the create response. */
  secretHeld: false;
}

export interface UserResponse {
  id: string;
  accountId: string;
  name: string;
  description: string | null;
  email: string;
  ionosUserId: string;
  ionosGroupId: string;
  permissions: Partial<Record<RightName, boolean>>;
  sharedResources: SharedResource[];
  presetId: string | null;
  origin: Origin;
  deleteMode: DeleteMode;
  autoCleanup: boolean;
  status: UserStatus;
  createdAt: string;
  deletedAt: string | null;
  hasPassword: boolean;
  lastSyncAt: string | null;
  drift: DriftItem[];
  credentials: CredentialResponse[];
}

/** Secrets are returned here once and never stored. */
export interface CreateUserResult {
  user: UserResponse;
  secrets: { dcdToken?: string; s3AccessKey?: string; s3SecretKey?: string };
}
