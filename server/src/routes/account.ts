import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import * as ionosCloud from '../services/ionos-cloud.js';
import * as ionosAuth from '../services/ionos-auth.js';
import * as q from '../workspace/queries.js';
import { listCredentials, listUsers } from '../workspace/users-queries.js';
import { getAccountAdminToken, toAccountResponse } from '../services/dcd-accounts.js';
import { adoptUser, isManagedElsewhere, MANAGED_ELSEWHERE_MESSAGE } from '../services/adopt.js';
import { decodeJwtPayload } from '../config.js';
import { AppError, ValidationError } from '../middleware/error-handler.js';
import { asyncHandler } from '../middleware/async-handler.js';
import { requireAccount } from '../middleware/workspace.js';
import { isoUtc } from '../lib/time.js';

const router = Router();
router.use(requireAccount);

const GROUP_LOOKUPS_AT_ONCE = 5;

/** Names of the user's IONOS groups. */
async function groupNames(adminToken: string, ionosUserId: string): Promise<string[]> {
  return (await ionosCloud.listUserGroups(adminToken, ionosUserId)).map((g) => g.name);
}

/**
 * This workspace's rows for the account, split: `active` = managed here now; `former` = IONOS user ids
 * it only has deleted rows for (e.g. after "stop managing"). Tool markers on a former user come from this
 * workspace, so it is "external" here (adopt or delete again), never "managed elsewhere".
 */
function workspaceUsers(req: Request) {
  const all = listUsers(req.ws.db, { accountId: req.account.id });
  const active = all.filter((u) => u.status !== 'deleted');
  const activeIds = new Set(active.map((u) => u.ionos_user_id));
  const former = new Set(all.filter((u) => !activeIds.has(u.ionos_user_id)).map((u) => u.ionos_user_id));
  return { active, former };
}

/**
 * List all IONOS sub-users of the selected DCD account, classified as admin / managed (in this workspace) /
 * managed_elsewhere (by a Token Manager workspace, e.g. a colleague's: no adopt, no delete) / external.
 */
router.get('/users', asyncHandler(async (req: Request, res: Response) => {
  const adminToken = getAccountAdminToken(req.ws, req.account.id);
  const account = q.getAccount(req.ws.db, req.account.id)!;
  const accountInfo = toAccountResponse(req.ws, account);
  const payload = decodeJwtPayload(adminToken);
  const adminUserId = payload.identity.uuid;

  const [ionosUsers, ionosTokens] = await Promise.all([
    ionosCloud.listUsers(adminToken),
    ionosAuth.listTokens(adminToken),
  ]);
  const { active: managedUsers, former } = workspaceUsers(req);

  const managedByUserId = new Map(managedUsers.map((t) => [t.ionos_user_id, { id: t.id, name: t.name, status: t.status }]));

  // Group names are only needed for users that are neither the admin nor managed here. At most
  // GROUP_LOOKUPS_AT_ONCE calls run at a time; a user whose groups cannot be read counts as managed elsewhere
  // (fail-safe: no adopt, no delete) instead of failing the whole list.
  const elsewhere = new Set<string>();
  const queue = ionosUsers.filter((u) => u.id !== adminUserId && !managedByUserId.has(u.id) && !former.has(u.id));
  await Promise.all(Array.from({ length: Math.min(GROUP_LOOKUPS_AT_ONCE, queue.length) }, async () => {
    for (let u = queue.shift(); u; u = queue.shift()) {
      try {
        if (isManagedElsewhere(u.properties.email, await groupNames(adminToken, u.id))) elsewhere.add(u.id);
      } catch (err) {
        console.warn(`[Account] Could not read the groups of user ${u.id}: ${err instanceof Error ? err.message : String(err)}`);
        elsewhere.add(u.id);
      }
    }
  }));

  const users = ionosUsers.map((u) => {
    const isAdmin = u.id === adminUserId;
    const managed = managedByUserId.get(u.id);
    return {
      ionosUserId: u.id,
      email: u.properties.email,
      firstname: u.properties.firstname,
      lastname: u.properties.lastname,
      admin: u.properties.administrator,
      active: u.properties.active,
      createdDate: u.metadata?.createdDate ?? null,
      ...(isAdmin
        ? {
            category: 'admin' as const,
            adminTokenStatus: {
              expiresAt: account.expires_at,
              daysRemaining: accountInfo.daysRemaining,
              lastUpdatedAt: isoUtc(account.updated_at),
            },
          }
        : managed
          ? { category: 'managed' as const, managedTokenId: managed.id, managedTokenName: managed.name, managedTokenStatus: managed.status }
          : { category: elsewhere.has(u.id) ? 'managed_elsewhere' as const : 'external' as const }),
    };
  });

  const order = { admin: 0, managed: 1, managed_elsewhere: 2, external: 3 };
  users.sort((a, b) => order[a.category] - order[b.category]);

  const summary = {
    total: users.length,
    admin: users.filter((u) => u.category === 'admin').length,
    managed: users.filter((u) => u.category === 'managed').length,
    managed_elsewhere: users.filter((u) => u.category === 'managed_elsewhere').length,
    external: users.filter((u) => u.category === 'external').length,
  };

  // Admin-account tokens not used by this tool
  const managedIonosTokenIds = new Set(listUsers(req.ws.db, { accountId: req.account.id }).flatMap((u) => listCredentials(req.ws.db, u.id))
    .filter((c) => c.kind === 'dcd_token').map((c) => c.ionos_ref));
  const orphanTokens = ionosTokens
    .filter((t) => t.id !== account.token_id && !managedIonosTokenIds.has(t.id))
    .map((t) => ({
      tokenId: t.id,
      createdDate: t.createdDate,
      expirationDate: t.expirationDate,
      expired: new Date(t.expirationDate) <= new Date(),
    }));

  res.json({
    success: true,
    data: { contractNumber: account.contract_number, adminUserId, users, summary, orphanTokens },
  });
}));

// Delete an external (unmanaged) user of the selected account from IONOS
router.delete('/external-users/:userId', asyncHandler(async (req: Request, res: Response) => {
  const userId = req.params.userId as string;
  const adminToken = getAccountAdminToken(req.ws, req.account.id);
  if (userId === decodeJwtPayload(adminToken).identity.uuid) {
    throw new AppError('Cannot delete the admin user', 'FORBIDDEN', 403);
  }
  const { active, former } = workspaceUsers(req);
  if (active.some((u) => u.ionos_user_id === userId)) {
    throw new AppError('This is a managed user. Delete it from its user page instead.', 'VALIDATION_ERROR', 400);
  }
  // Colleagues sharing a contract each have a private workspace, so their users are not "managed" here.
  // Never let one workspace delete a user another one manages (tkn- email or tm-/tkn- group).
  const target = await ionosCloud.getUser(adminToken, userId);
  if (!former.has(userId) && isManagedElsewhere(target.properties.email, await groupNames(adminToken, userId))) {
    throw new AppError(MANAGED_ELSEWHERE_MESSAGE, 'MANAGED_ELSEWHERE', 403);
  }
  await ionosCloud.deleteUser(adminToken, userId);
  q.insertAuditLog(req.ws.db, { action: 'account.delete_external_user', accountId: req.account.id, entityType: 'user', entityId: userId });
  res.json({ success: true, data: { message: 'User deleted from IONOS' } });
}));

const adoptSchema = z.object({
  name: z.string().trim().min(1).max(100),
  password: z.string().max(200).optional(),
});

// Take an existing IONOS user of the selected account into this workspace
router.post('/users/:ionosUserId/adopt', asyncHandler(async (req: Request, res: Response) => {
  const parsed = adoptSchema.safeParse(req.body ?? {});
  if (!parsed.success) throw new ValidationError('Invalid request', parsed.error.flatten());
  const adminToken = getAccountAdminToken(req.ws, req.account.id);
  const user = await adoptUser(req.ws, req.account.id, adminToken, { ionosUserId: req.params.ionosUserId as string, ...parsed.data });
  res.status(201).json({ success: true, data: user });
}));

export default router;
