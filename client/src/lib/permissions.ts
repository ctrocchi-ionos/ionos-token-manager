export const PERMISSION_GROUPS: Record<string, Record<string, string>> = {
  'Compute & Infrastructure': {
    createDataCenter: 'Create Data Centers',
    createSnapshot: 'Create Snapshots',
    reserveIp: 'Reserve IP Blocks',
    createPcc: 'Private Cross Connects',
    createInternetAccess: 'Create Internet Access',
    createFlowLog: 'Create Flow Logs',
    createNetworkSecurityGroups: 'Network Security Groups',
  },
  'Storage & Backup': {
    s3Privilege: 'S3 Object Storage',
    createBackupUnit: 'Create Backup Units',
    accessAndManageNetworkFileStorage: 'Network File Storage',
  },
  'Databases': {
    manageDBaaS: 'Database as a Service',
    manageDataplatform: 'Data Platform',
  },
  'Kubernetes & Containers': {
    createK8sCluster: 'Kubernetes Clusters',
    manageRegistry: 'Container Registry',
    accessAndManageKaas: 'KaaS (Managed K8s)',
  },
  'Networking Services': {
    accessAndManageDns: 'DNS Management',
    accessAndManageCdn: 'CDN',
    accessAndManageVpn: 'VPN',
    accessAndManageApiGateway: 'API Gateway',
    accessAndManageNextcloudWorkspace: 'Nextcloud Workspace',
  },
  'Observability & Security': {
    accessActivityLog: 'Activity Log',
    accessAndManageMonitoring: 'Monitoring',
    accessAndManageCertificates: 'Certificate Manager',
    accessAndManageLogging: 'Logging Service',
    accessAndManageIamResources: 'IAM Resources',
    accessAndManageTracing: 'Tracing',
    accessKms: 'KMS: use keys',
    manageKms: 'KMS: manage keys',
  },
  'AI & ML': {
    accessAndManageAiModelHub: 'AI Model Hub',
  },
};

/** One plain line per right group: what it lets the user do. */
export const GROUP_HINTS: Record<string, string> = {
  'Compute & Infrastructure': 'Build and change servers, networks and IP addresses.',
  'Storage & Backup': 'Use object storage, backups and file storage.',
  'Databases': 'Create and manage managed databases.',
  'Kubernetes & Containers': 'Run Kubernetes clusters and container registries.',
  'Networking Services': 'DNS, CDN, VPN, API gateway and Nextcloud.',
  'Observability & Security': 'Logs, monitoring, certificates, keys and IAM.',
  'AI & ML': 'Use the AI Model Hub.',
};

/** Rights that reach far beyond one app: a warning shows when they are on. */
export const RISKY_RIGHTS: Record<string, string> = {
  createDataCenter: 'Can create new data centers (costs money).',
  accessAndManageIamResources: 'Can manage users and access in IAM.',
};

export function getPermissionLabel(key: string): string {
  for (const group of Object.values(PERMISSION_GROUPS)) {
    if (key in group) return group[key];
  }
  return key;
}

export function getEnabledPermissionLabels(permissions: Record<string, boolean>): string[] {
  return Object.entries(permissions)
    .filter(([, v]) => v)
    .map(([k]) => getPermissionLabel(k));
}

export function countEnabledPermissions(permissions: Record<string, boolean>): number {
  return Object.values(permissions).filter(Boolean).length;
}
