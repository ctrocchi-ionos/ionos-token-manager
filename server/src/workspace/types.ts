export type TokenStatus = 'active' | 'expired' | 'revoked' | 'error';

export interface AccountRow {
  id: string;
  label: string;
  contract_number: number;
  admin_user_id: string | null;
  token_enc: string | null;
  token_id: string | null;
  issued_at: string | null;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface TokenRow {
  id: string;
  account_id: string;
  name: string;
  description: string | null;
  ionos_token_id: string | null;
  ionos_user_id: string;
  ionos_group_id: string;
  sub_user_email: string;
  sub_user_password_enc: string;
  permissions: string; // JSON of PermissionFlags
  shared_resources: string; // JSON of SharedResource[]
  template_id: string | null;
  ttl_seconds: number;
  created_at: string;
  expires_at: string;
  last_regenerated_at: string | null;
  cleaned_up_at: string | null;
  status: TokenStatus;
  cleanup_on_delete: number;
}

export interface TemplateRow {
  id: string;
  name: string;
  description: string | null;
  permissions: string; // JSON
  shared_resource_types: string; // JSON
  is_builtin: number;
  created_at: string;
  updated_at: string;
}

export interface AuditRow {
  id: number;
  account_id: string | null;
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  details: string | null; // JSON
  success: number;
  error_message: string | null;
  created_at: string;
}

export type UserStatus = 'active' | 'deleted' | 'error';
export type CredentialKind = 'dcd_token' | 's3_key';
export type CredentialStatus = 'active' | 'paused' | 'expired' | 'revoked';
export type DeleteMode = 'delete_in_ionos' | 'keep_in_ionos';
export type Origin = 'created' | 'adopted' | 'migrated';

/** One IONOS sub-user (with its own group) managed by this workspace. */
export interface UserRow {
  id: string;
  account_id: string;
  name: string;
  description: string | null;
  ionos_user_id: string;
  ionos_group_id: string;
  email: string;
  password_enc: string | null; // null: adopted without a known password
  permissions: string; // JSON of group rights
  shared_resources: string; // JSON of SharedResource[]
  preset_id: string | null;
  origin: Origin;
  delete_mode: DeleteMode;
  auto_cleanup: number; // 0/1
  status: UserStatus;
  created_at: string;
  deleted_at: string | null;
  last_sync_at: string | null;
  sync_state: string; // JSON list of drift items, '[]' when in sync
}

/** A DCD token or S3 key of a user. Secrets are never stored. */
export interface CredentialRow {
  id: string;
  user_id: string;
  kind: CredentialKind;
  label: string;
  ionos_ref: string; // token kid, or S3 access key id
  ttl_seconds: number | null; // DCD tokens only
  expires_at: string | null; // DCD tokens only
  status: CredentialStatus;
  created_at: string;
  revoked_at: string | null;
}
