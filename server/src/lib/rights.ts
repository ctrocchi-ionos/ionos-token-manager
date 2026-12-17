/** The 29 group rights IONOS knows, in the order of the spec (section 6). */
export const IONOS_RIGHTS = [
  'createDataCenter', 'createSnapshot', 'reserveIp', 'accessActivityLog', 'createPcc', 's3Privilege',
  'createBackupUnit', 'createInternetAccess', 'createK8sCluster', 'createFlowLog', 'accessAndManageMonitoring',
  'manageDBaaS', 'manageRegistry', 'manageDataplatform', 'accessAndManageLogging', 'accessAndManageCdn',
  'accessAndManageVpn', 'accessAndManageApiGateway', 'createNetworkSecurityGroups', 'accessAndManageKaas',
  'accessAndManageTracing', 'accessAndManageNextcloudWorkspace', 'accessKms', 'manageKms',
  'accessAndManageCertificates', 'accessAndManageDns', 'accessAndManageNetworkFileStorage',
  'accessAndManageAiModelHub', 'accessAndManageIamResources',
] as const;

export type RightName = (typeof IONOS_RIGHTS)[number];

/** Every right present; a missing one is false. */
export function toGroupRights(p: Partial<Record<RightName, boolean>>): Record<RightName, boolean> {
  const out = {} as Record<RightName, boolean>;
  for (const r of IONOS_RIGHTS) out[r] = p[r] ?? false;
  return out;
}

/** Rights the VDC Operator preset leaves off. */
export const VDC_OPERATOR_EXCLUDED: RightName[] = ['createDataCenter', 'accessAndManageIamResources'];
