import '../test-setup.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { signRequest, regionOf } from './s3-sigv4.js';

describe('s3-sigv4', () => {
  it('matches the AWS documented example (GET Bucket List Objects, max-keys=2&prefix=J)', () => {
    // Source: AWS S3 docs "Authenticating Requests: Using the Authorization Header (AWS Signature Version 4)",
    // example "GET Bucket (List Objects)". Documented signature 34b48302...dc6f7.
    const h = signRequest({
      method: 'GET', host: 'examplebucket.s3.amazonaws.com', region: 'us-east-1', path: '/', query: 'max-keys=2&prefix=J',
      accessKey: 'AKIAIOSFODNN7EXAMPLE', secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      now: new Date('2013-05-24T00:00:00Z'),
    });
    assert.equal(h['x-amz-date'], '20130524T000000Z');
    assert.equal(h['x-amz-content-sha256'], 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    assert.equal(
      h.Authorization,
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, ' +
      'SignedHeaders=host;x-amz-content-sha256;x-amz-date, ' +
      'Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7',
    );
  });

  it('regionOf maps hosts to IONOS region names', () => {
    assert.equal(regionOf('s3.eu-central-1.ionoscloud.com'), 'de');
    assert.equal(regionOf('s3.eu-central-2.ionoscloud.com'), 'eu-central-2');
    assert.equal(regionOf('s3.eu-south-2.ionoscloud.com'), 'eu-south-2');
    assert.throws(() => regionOf('example.com'));
  });
});
