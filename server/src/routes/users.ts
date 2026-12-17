import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import * as uq from '../workspace/users-queries.js';
import * as users from '../services/users.js';
import { previewDelete, deleteUser } from '../services/user-delete.js';
import { syncUser, syncAll, resolveDrift } from '../services/sync.js';
import { getPreset } from '../services/presets.js';
import { getAccountAdminToken } from '../services/dcd-accounts.js';
import { ValidationError, NotFoundError } from '../middleware/error-handler.js';
import { asyncHandler } from '../middleware/async-handler.js';
import { requireAccount } from '../middleware/workspace.js';
import { csvRow } from '../lib/csv.js';
import { parsePaging } from '../lib/paging.js';
import { IONOS_RIGHTS, type RightName } from '../lib/rights.js';
import { isoUtc } from '../lib/time.js';
import type { CredentialKind, CredentialRow, UserRow, UserStatus } from '../workspace/types.js';
import { SHAREABLE_TYPES, type UserResponse } from '../types/app.js';

const router = Router();
router.use(requireAccount);

/** The GET of one user says the last sync check is stale after this long (the client then runs one). */
const SYNC_STALE_MS = 3600_000;
const STATUSES: Array<UserStatus | 'all'> = ['active', 'deleted', 'error', 'all'];

// ── Validation ──

const rightsSchema = z.record(z.boolean())
  .refine((p) => Object.keys(p).every((k) => (IONOS_RIGHTS as readonly string[]).includes(k)), { message: 'Unknown right' })
  .transform((p) => p as Partial<Record<RightName, boolean>>);

const sharesSchema = z.array(z.object({
  resourceId: z.string().min(1),
  type: z.enum(SHAREABLE_TYPES),
  name: z.string().max(200),
  editPrivilege: z.boolean(),
  sharePrivilege: z.boolean(),
}));

const nameSchema = z.string().trim().min(1).max(100);
const descriptionSchema = z.string().max(500);
const labelSchema = z.string().max(100).default('');
const ttlSchema = z.number().int().min(users.TTL_MIN).max(users.TTL_MAX).default(users.TTL_MAX);
const deleteModeSchema = z.enum(['delete_in_ionos', 'keep_in_ionos']);

const createSchema = z.object({
  name: nameSchema,
  description: descriptionSchema.optional(),
  presetId: z.string().refine((id) => !!getPreset(id), { message: 'Unknown preset' }).optional(),
  permissions: rightsSchema.default({}),
  sharedResources: sharesSchema.default([]),
  dcdToken: z.object({ label: labelSchema, ttlSeconds: ttlSchema }).optional(),
  s3Key: z.object({ label: labelSchema }).optional(),
  deleteMode: deleteModeSchema.optional(),
  autoCleanup: z.boolean().optional(),
});

const patchSchema = z.object({
  name: nameSchema.optional(),
  description: descriptionSchema.nullable().optional(),
  deleteMode: deleteModeSchema.optional(),
  autoCleanup: z.boolean().optional(),
  permissions: rightsSchema.optional(),
  sharedResources: sharesSchema.optional(),
});

const addTokenSchema = z.object({ label: labelSchema, ttlSeconds: ttlSchema });
const addKeySchema = z.object({ label: labelSchema });
const pauseSchema = z.object({ paused: z.boolean() });
const deleteSchema = z.object({ mode: z.enum(['stop_managing', 'delete_in_ionos']), phrase: z.string().optional() });
const resolveSchema = z.object({ driftId: z.string().min(1), action: z.enum(['accept', 'reapply']) });

function parse<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const parsed = schema.safeParse(body ?? {});
  if (!parsed.success) throw new ValidationError('Invalid request', parsed.error.flatten());
  return parsed.data;
}

// ── Loading rows (service functions do not check the account) ──

/** The user in this workspace and the selected account; anything else is a 404. */
function ownUser(req: Request): UserRow {
  const id = req.params.id as string;
  const user = uq.getUser(req.ws.db, id);
  if (!user || user.account_id !== req.account.id) throw new NotFoundError('User', id);
  return user;
}

function ownCredential(req: Request, user: UserRow, kind: CredentialKind): CredentialRow {
  const credId = req.params.credId as string;
  const cred = uq.getCredential(req.ws.db, credId);
  if (!cred || cred.user_id !== user.id || cred.kind !== kind) throw new NotFoundError('Credential', credId);
  return cred;
}

function isSyncStale(lastSyncAt: string | null): boolean {
  if (!lastSyncAt) return true;
  const t = Date.parse(isoUtc(lastSyncAt));
  return Number.isNaN(t) || Date.now() - t > SYNC_STALE_MS;
}

function userDetail(req: Request, id: string): UserResponse & { syncStale: boolean } {
  const user = uq.getUser(req.ws.db, id)!;
  return { ...users.userToResponse(req.ws, user), syncStale: isSyncStale(user.last_sync_at) };
}

// ── Collection ──

router.get('/', (req: Request, res: Response) => {
  const { page, limit } = parsePaging(req.query);
  const status = req.query.status as string | undefined;
  if (status !== undefined && !STATUSES.includes(status as UserStatus)) throw new ValidationError('Unknown status');
  const expiring = req.query.expiring !== undefined ? Number(req.query.expiring) : undefined;
  if (expiring !== undefined && !(Number.isFinite(expiring) && expiring >= 0)) throw new ValidationError('expiring must be a number of days');

  uq.markExpiredCredentials(req.ws.db, req.account.id);
  const all = uq.listUsers(req.ws.db, {
    accountId: req.account.id,
    status: status as UserStatus | 'all' | undefined,
    search: (req.query.search as string | undefined) || undefined,
    drift: req.query.drift === 'true' || req.query.drift === '1',
    expiringDays: expiring,
  });
  const items = all.slice((page - 1) * limit, page * limit).map((u) => {
    const { drift, ...rest } = users.userToResponse(req.ws, u);
    return { ...rest, driftCount: drift.length };
  });
  res.json({ success: true, data: { items, total: all.length } });
});

router.get('/stats', (req: Request, res: Response) => {
  uq.markExpiredCredentials(req.ws.db, req.account.id);
  res.json({ success: true, data: uq.getUserStats(req.ws.db, req.account.id) });
});

// CSV of the account's users (deleted ones left out)
router.get('/export', (req: Request, res: Response) => {
  uq.markExpiredCredentials(req.ws.db, req.account.id);
  const rows = uq.listUsers(req.ws.db, { accountId: req.account.id })
    .filter((u) => u.status !== 'deleted')
    .map((u) => {
      const r = users.userToResponse(req.ws, u);
      const tokens = r.credentials.filter((c) => c.kind === 'dcd_token' && c.status === 'active');
      const keys = r.credentials.filter((c) => c.kind === 's3_key' && (c.status === 'active' || c.status === 'paused'));
      const rights = Object.entries(r.permissions).filter(([, v]) => v).map(([k]) => k).join(';');
      const nextExpiry = tokens.map((c) => c.expiresAt).filter((e): e is string => !!e).sort()[0] ?? '';
      return csvRow([r.name, r.email, r.presetId ? getPreset(r.presetId)?.name ?? r.presetId : '', rights, tokens.length, keys.length, nextExpiry]);
    });
  const header = csvRow(['Name', 'Email', 'Preset', 'Rights', 'Tokens', 'S3 keys', 'Next expiry']);
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename=users.csv');
  res.send([header, ...rows].join('\n'));
});

router.post('/', asyncHandler(async (req: Request, res: Response) => {
  const body = parse(createSchema, req.body);
  const adminToken = getAccountAdminToken(req.ws, req.account.id);
  const result = await users.createUser(req.ws, req.account.id, adminToken, body);
  res.status(201).json({ success: true, data: result });
}));

router.post('/sync-all', asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await syncAll(req.ws, req.account.id) });
}));

// ── One user ──

// Reads the DB only, never IONOS: syncStale tells the client to run a sync check.
router.get('/:id', (req: Request, res: Response) => {
  const user = ownUser(req);
  uq.markExpiredCredentials(req.ws.db, user.account_id);
  res.json({ success: true, data: userDetail(req, user.id) });
});

router.patch('/:id', asyncHandler(async (req: Request, res: Response) => {
  const user = ownUser(req);
  const { permissions, sharedResources, ...meta } = parse(patchSchema, req.body);
  const hasAccess = permissions !== undefined || sharedResources !== undefined;
  const hasMeta = Object.values(meta).some((v) => v !== undefined);
  if (!hasAccess && !hasMeta) throw new ValidationError('Nothing to change');
  // IONOS first: if that fails, the meta change is not made either.
  let result: UserResponse | undefined;
  if (hasAccess) result = await users.updateUserAccess(req.ws, user.id, { permissions, sharedResources });
  if (hasMeta) result = await users.updateUserMeta(req.ws, user.id, meta);
  res.json({ success: true, data: result });
}));

router.post('/:id/own-group', asyncHandler(async (req: Request, res: Response) => {
  const user = ownUser(req);
  res.json({ success: true, data: await users.giveOwnGroup(req.ws, user.id) });
}));

router.post('/:id/tokens', asyncHandler(async (req: Request, res: Response) => {
  const user = ownUser(req);
  const body = parse(addTokenSchema, req.body);
  res.status(201).json({ success: true, data: await users.addToken(req.ws, user.id, body) });
}));

router.delete('/:id/tokens/:credId', asyncHandler(async (req: Request, res: Response) => {
  const user = ownUser(req);
  const cred = ownCredential(req, user, 'dcd_token');
  await users.removeCredential(req.ws, user.id, cred.id);
  res.json({ success: true, data: { message: 'Token removed' } });
}));

router.post('/:id/s3keys', asyncHandler(async (req: Request, res: Response) => {
  const user = ownUser(req);
  const body = parse(addKeySchema, req.body);
  res.status(201).json({ success: true, data: await users.addS3Key(req.ws, user.id, body) });
}));

router.patch('/:id/s3keys/:credId', asyncHandler(async (req: Request, res: Response) => {
  const user = ownUser(req);
  const cred = ownCredential(req, user, 's3_key');
  const { paused } = parse(pauseSchema, req.body);
  res.json({ success: true, data: await users.setS3KeyPaused(req.ws, user.id, cred.id, paused) });
}));

router.delete('/:id/s3keys/:credId', asyncHandler(async (req: Request, res: Response) => {
  const user = ownUser(req);
  const cred = ownCredential(req, user, 's3_key');
  await users.removeCredential(req.ws, user.id, cred.id);
  res.json({ success: true, data: { message: 'S3 key removed' } });
}));

router.get('/:id/delete-preview', asyncHandler(async (req: Request, res: Response) => {
  const user = ownUser(req);
  res.json({ success: true, data: await previewDelete(req.ws, user.id) });
}));

router.delete('/:id', asyncHandler(async (req: Request, res: Response) => {
  const user = ownUser(req);
  const body = parse(deleteSchema, req.body);
  await deleteUser(req.ws, user.id, body);
  res.json({ success: true, data: { message: body.mode === 'stop_managing' ? 'User no longer managed' : 'User deleted' } });
}));

router.post('/:id/sync', asyncHandler(async (req: Request, res: Response) => {
  const user = ownUser(req);
  await syncUser(req.ws, user.id);
  res.json({ success: true, data: userDetail(req, user.id) });
}));

router.post('/:id/sync/resolve', asyncHandler(async (req: Request, res: Response) => {
  const user = ownUser(req);
  const { driftId, action } = parse(resolveSchema, req.body);
  await resolveDrift(req.ws, user.id, driftId, action);
  res.json({ success: true, data: userDetail(req, user.id) });
}));

export default router;
