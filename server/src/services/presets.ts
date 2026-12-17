import { IONOS_RIGHTS, VDC_OPERATOR_EXCLUDED, toGroupRights, type RightName } from '../lib/rights.js';

export interface Preset {
  id: 'vdc-operator' | 's3-only' | 'read-only' | 'ai-model-hub';
  name: string;
  description: string;
  permissions: Record<RightName, boolean>;
  viewOnlyShares: boolean;
  allowShares: boolean;
  credentials: { dcdToken: boolean; s3Key: boolean };
}

const vdcOperatorRights = Object.fromEntries(
  IONOS_RIGHTS.map((r) => [r, !VDC_OPERATOR_EXCLUDED.includes(r)]),
) as Record<RightName, boolean>;

export const PRESETS: Preset[] = [
  {
    id: 'vdc-operator',
    name: 'VDC Operator',
    description: 'Runs servers and services. All rights except creating data centers and managing IAM.',
    permissions: vdcOperatorRights,
    viewOnlyShares: false,
    allowShares: true,
    credentials: { dcdToken: true, s3Key: false },
  },
  {
    id: 's3-only',
    name: 'S3 only',
    description: 'Object storage only. One S3 key, no DCD token.',
    permissions: toGroupRights({ s3Privilege: true }),
    viewOnlyShares: false,
    allowShares: false,
    credentials: { dcdToken: false, s3Key: true },
  },
  {
    id: 'read-only',
    name: 'Read-only',
    description: 'No rights. Can only look at the resources you share, view-only.',
    permissions: toGroupRights({}),
    viewOnlyShares: true,
    allowShares: true,
    credentials: { dcdToken: true, s3Key: false },
  },
  {
    id: 'ai-model-hub',
    name: 'AI Model Hub',
    description: 'Access and manage the AI Model Hub.',
    permissions: toGroupRights({ accessAndManageAiModelHub: true }),
    viewOnlyShares: false,
    allowShares: false,
    credentials: { dcdToken: true, s3Key: false },
  },
];

export function getPreset(id: string): Preset | undefined {
  return PRESETS.find((p) => p.id === id);
}
