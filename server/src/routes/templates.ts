import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import * as q from '../workspace/queries.js';
import { ValidationError, NotFoundError } from '../middleware/error-handler.js';
import { isoUtc } from '../lib/time.js';
import type { TemplateRow } from '../workspace/types.js';
import { PRESETS, getPreset, type Preset } from '../services/presets.js';
import type { PermissionTemplateResponse } from '../types/app.js';

const router = Router();
const PRESET_DATE = '2026-12-17T00:00:00.000Z';

function templateToResponse(t: TemplateRow): PermissionTemplateResponse {
  return {
    id: t.id,
    name: t.name,
    description: t.description,
    permissions: JSON.parse(t.permissions),
    sharedResourceTypes: JSON.parse(t.shared_resource_types),
    isBuiltin: t.is_builtin === 1,
    viewOnlyShares: false,
    allowShares: true,
    credentials: { dcdToken: true, s3Key: false },
    createdAt: isoUtc(t.created_at),
    updatedAt: isoUtc(t.updated_at),
  };
}

function presetToResponse(p: Preset): PermissionTemplateResponse {
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    permissions: p.permissions,
    sharedResourceTypes: [],
    isBuiltin: true,
    viewOnlyShares: p.viewOnlyShares,
    allowShares: p.allowShares,
    credentials: p.credentials,
    createdAt: PRESET_DATE,
    updatedAt: PRESET_DATE,
  };
}

const createTemplateSchema = z.object({
  name: z.string().min(1).max(100),
  description: z.string().max(500).optional(),
  permissions: z.record(z.boolean()),
  sharedResourceTypes: z.array(z.string()).optional(),
});

function mustGetCustom(req: Request, id: string): TemplateRow {
  if (getPreset(id)) throw new ValidationError('Built-in presets cannot be changed');
  const t = q.getPermissionTemplateById(req.ws.db, id);
  if (!t) throw new NotFoundError('Template', id);
  if (t.is_builtin) throw new ValidationError('Built-in templates cannot be changed');
  return t;
}

router.get('/', (req: Request, res: Response) => {
  res.json({ success: true, data: [...PRESETS.map(presetToResponse), ...q.listPermissionTemplates(req.ws.db).map(templateToResponse)] });
});

router.post('/', (req: Request, res: Response) => {
  const parsed = createTemplateSchema.safeParse(req.body);
  if (!parsed.success) throw new ValidationError('Invalid request', parsed.error.flatten());
  if (q.templateExistsByName(req.ws.db, parsed.data.name)) {
    throw new ValidationError(`Template "${parsed.data.name}" already exists`);
  }
  const t = q.insertPermissionTemplate(req.ws.db, parsed.data);
  q.insertAuditLog(req.ws.db, { action: 'template.create', entityType: 'template', entityId: t.id, details: { name: t.name } });
  res.status(201).json({ success: true, data: templateToResponse(t) });
});

router.put('/:id', (req: Request, res: Response) => {
  const id = req.params.id as string;
  const current = mustGetCustom(req, id);
  const parsed = createTemplateSchema.partial().safeParse(req.body);
  if (!parsed.success) throw new ValidationError('Invalid request', parsed.error.flatten());
  const { name } = parsed.data;
  if (name !== undefined && name !== current.name && q.templateExistsByName(req.ws.db, name)) {
    throw new ValidationError(`Template "${name}" already exists`);
  }
  q.updatePermissionTemplate(req.ws.db, id, parsed.data);
  q.insertAuditLog(req.ws.db, { action: 'template.update', entityType: 'template', entityId: id });
  res.json({ success: true, data: templateToResponse(q.getPermissionTemplateById(req.ws.db, id)!) });
});

router.delete('/:id', (req: Request, res: Response) => {
  const id = req.params.id as string;
  const t = mustGetCustom(req, id);
  q.deletePermissionTemplate(req.ws.db, id);
  q.insertAuditLog(req.ws.db, { action: 'template.delete', entityType: 'template', entityId: id, details: { name: t.name } });
  res.json({ success: true, data: { message: 'Template deleted' } });
});

export default router;
