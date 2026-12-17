import axios from 'axios';
import { listS3Keys, createS3Key, deleteS3Key, S3KeyIncompleteError, UnconfirmedCreateError } from './ionos-cloud.js';
import { signRequest, regionOf } from './s3-sigv4.js';

/**
 * Endpoints that can hold user-owned buckets.
 * Source: https://docs.ionos.com/cloud/api-reference/backup-and-storage/ionos-object-storage/ionos-object-storage-for-user-owned-buckets/endpoints-for-user-owned-buckets
 * (also lists legacy s3-de-central.profitbricks.com, an alias of Frankfurt; not queried separately)
 */
export const USER_OWNED_S3_ENDPOINTS = [
  's3.eu-central-1.ionoscloud.com',
  's3.eu-central-2.ionoscloud.com',
  's3.eu-south-2.ionoscloud.com',
];

const MAX_KEYS_PER_USER = 5;
const PROPAGATION_MS = 5000;

export interface BucketCheck {
  verified: boolean;
  buckets: Array<{ name: string; endpoint: string }>;
  reason?: string;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function parseBucketNames(xml: string): string[] {
  return [...xml.matchAll(/<Name>([^<]*)<\/Name>/g)].map((m) => m[1]);
}

/** Names found, and whether the answer was cut off (more than one page). */
async function listBuckets(host: string, accessKey: string, secretKey: string): Promise<{ names: string[]; truncated: boolean }> {
  const headers = signRequest({ method: 'GET', host, region: regionOf(host), path: '/', accessKey, secretKey });
  const resp = await axios.create({ timeout: 30_000, responseType: 'text' }).get<string>(`https://${host}/`, { headers });
  const body = String(resp.data ?? '');
  if (!body.includes('<ListAllMyBucketsResult')) throw new Error('unexpected response');
  return { names: parseBucketNames(body), truncated: body.includes('<ContinuationToken>') };
}

function errText(err: unknown): string {
  const status = (err as { response?: { status?: number } })?.response?.status;
  return status ? `HTTP ${status}` : err instanceof Error ? err.message : 'unknown error';
}

/**
 * Lists the buckets a user owns on every user-owned endpoint, using a temporary S3 key that is always deleted again.
 * `verified: false` means we could not be sure (so the caller must treat deleting the user as risky).
 */
export async function checkUserBuckets(
  adminToken: string,
  ionosUserId: string,
  sleep: (ms: number) => Promise<void> = realSleep,
): Promise<BucketCheck> {
  let existing: Awaited<ReturnType<typeof listS3Keys>>;
  try {
    existing = await listS3Keys(adminToken, ionosUserId);
  } catch (err) {
    return { verified: false, buckets: [], reason: `Could not list S3 keys: ${errText(err)}` };
  }
  if (existing.length >= MAX_KEYS_PER_USER) {
    return { verified: false, buckets: [], reason: 'User already has 5 S3 keys' };
  }

  let keyId: string | undefined;
  let result: BucketCheck = { verified: false, buckets: [] };
  try {
    let secretKey: string;
    try {
      const k = await createS3Key(adminToken, ionosUserId);
      keyId = k.id;
      secretKey = k.secretKey;
    } catch (err) {
      if (err instanceof S3KeyIncompleteError) keyId = err.keyId; // created without a secret: still must be deleted
      if (err instanceof UnconfirmedCreateError) keyId = err.resourceId; // accepted but not confirmed: may still appear
      throw err;
    }
    await sleep(PROPAGATION_MS);

    const buckets: BucketCheck['buckets'] = [];
    const failures: string[] = [];
    for (const endpoint of USER_OWNED_S3_ENDPOINTS) {
      try {
        const { names, truncated } = await listBuckets(endpoint, keyId, secretKey);
        for (const name of names) buckets.push({ name, endpoint });
        if (truncated) failures.push(`${endpoint} (more buckets than one page)`);
      } catch (err) {
        failures.push(`${endpoint} (${errText(err)})`);
      }
    }
    result = failures.length
      ? { verified: false, buckets, reason: `Could not list buckets on: ${failures.join(', ')}` }
      : { verified: true, buckets };
  } catch (err) {
    result = { verified: false, buckets: [], reason: `Bucket check failed: ${errText(err)}` };
  } finally {
    if (keyId) {
      try {
        await deleteS3Key(adminToken, ionosUserId, keyId);
      } catch (err) {
        console.warn(`[BucketCheck] Could not delete temporary S3 key ${keyId} of user ${ionosUserId}: ${errText(err)}`);
        const note = `Temporary S3 key ${keyId} could not be deleted`;
        result = { ...result, reason: result.reason ? `${result.reason}. ${note}` : note };
      }
    }
  }
  return result;
}
