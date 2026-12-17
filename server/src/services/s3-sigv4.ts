import { createHash, createHmac } from 'node:crypto';

const EMPTY_SHA256 = createHash('sha256').update('').digest('hex');

const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data).digest();

/**
 * SigV4 region name per user-owned endpoint (Frankfurt's region is `de`, not `eu-central-1`).
 * Source: https://docs.ionos.com/cloud/api-reference/backup-and-storage/ionos-object-storage/ionos-object-storage-for-user-owned-buckets/endpoints-for-user-owned-buckets
 * Must list the same hosts as USER_OWNED_S3_ENDPOINTS in bucket-check.ts (a test checks this).
 */
export const S3_REGION_BY_HOST: Record<string, string> = {
  's3.eu-central-1.ionoscloud.com': 'de',
  's3.eu-central-2.ionoscloud.com': 'eu-central-2',
  's3.eu-south-2.ionoscloud.com': 'eu-south-2',
};

export function regionOf(host: string): string {
  const region = S3_REGION_BY_HOST[host];
  if (!region) throw new Error(`Unknown S3 endpoint ${host}`);
  return region;
}

/** AWS Signature V4 headers for a body-less S3 request. `query` must already be canonical (sorted, encoded). */
export function signRequest(o: {
  method: string; host: string; region: string; path: string; query?: string;
  accessKey: string; secretKey: string; now?: Date;
}): Record<string, string> {
  const amzDate = (o.now ?? new Date()).toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonical = [
    o.method.toUpperCase(), o.path, o.query ?? '',
    `host:${o.host}\nx-amz-content-sha256:${EMPTY_SHA256}\nx-amz-date:${amzDate}\n`,
    signedHeaders, EMPTY_SHA256,
  ].join('\n');
  const scope = `${day}/${o.region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, createHash('sha256').update(canonical).digest('hex')].join('\n');
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${o.secretKey}`, day), o.region), 's3'), 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(toSign).digest('hex');
  return {
    Host: o.host,
    'x-amz-date': amzDate,
    'x-amz-content-sha256': EMPTY_SHA256,
    Authorization: `AWS4-HMAC-SHA256 Credential=${o.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}
