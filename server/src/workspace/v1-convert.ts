import type Database from 'better-sqlite3';
import { v5 as uuidv5 } from 'uuid';
import type { CredentialStatus, TokenRow, UserStatus } from './types.js';

type DB = Database.Database;

/** Fixed namespace: the credential id of a v1 token is derived from the token id, so a second import finds the same row. */
const V1_CREDENTIAL_NS = '6f1c2b0e-7a43-4d0b-9a55-3f1e8c2d9b71';

function userStatusOf(row: TokenRow): UserStatus {
  if (row.cleaned_up_at) return 'deleted'; // the sweep removed the IONOS user
  if (row.status === 'revoked' && row.cleanup_on_delete === 1) return 'deleted'; // revoke removed the IONOS user
  if (row.status === 'error') return 'error';
  return 'active';
}

function credentialStatusOf(row: TokenRow): CredentialStatus {
  if (row.status === 'revoked') return 'revoked';
  if (row.status === 'expired') return 'expired';
  return 'active';
}

/**
 * One v1 `managed_tokens` row → one `managed_users` row (same id, so old links still resolve) and, when the row
 * has an IONOS token id, one `dcd_token` credential. The password stays encrypted exactly as given (the caller
 * re-encrypts it first when the key changes). Used by the v2 schema migration, backup restore and the legacy import.
 */
export function importV1TokenRow(db: DB, row: TokenRow, opts: { orIgnore?: boolean } = {}): void {
  const or = opts.orIgnore ? 'OR IGNORE ' : '';
  const cleanup = row.cleanup_on_delete === 1;
  db.prepare(`INSERT ${or}INTO managed_users (id, account_id, name, description, ionos_user_id, ionos_group_id, email, password_enc,
      permissions, shared_resources, preset_id, origin, delete_mode, auto_cleanup, status, created_at, deleted_at, last_sync_at, sync_state)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'migrated', ?, ?, ?, ?, ?, NULL, '[]')`)
    .run(row.id, row.account_id, row.name, row.description, row.ionos_user_id, row.ionos_group_id, row.sub_user_email,
      row.sub_user_password_enc, row.permissions, row.shared_resources ?? '[]', row.template_id,
      cleanup ? 'delete_in_ionos' : 'keep_in_ionos', cleanup ? 1 : 0, userStatusOf(row), row.created_at, row.cleaned_up_at);

  if (!row.ionos_token_id) return;
  db.prepare(`INSERT ${or}INTO user_credentials (id, user_id, kind, label, ionos_ref, ttl_seconds, expires_at, status, created_at, revoked_at)
    VALUES (?, ?, 'dcd_token', '', ?, ?, ?, ?, ?, NULL)`)
    .run(uuidv5(`dcd-token:${row.id}`, V1_CREDENTIAL_NS), row.id, row.ionos_token_id, row.ttl_seconds, row.expires_at,
      credentialStatusOf(row), row.last_regenerated_at ?? row.created_at);
}
