import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hash } from './schedule.js';

export function imageObjectKey(imageSet, sha256) {
  return `schedule/v1/${imageSet}/${sha256}.png`;
}

export function verifyImageBytes(bytes, { size, sha256 }) {
  if (bytes.length !== size || hash(bytes) !== sha256) throw new Error('R2 PNG integrity mismatch');
}

export function r2ImageUploader({ R2_ACCOUNT_ID, R2_IMAGE_BUCKET, R2_IMAGE_ACCESS_KEY_ID, R2_IMAGE_SECRET_ACCESS_KEY },
  { now = () => performance.now(), run = spawnSync } = {}) {
  if (!/^[a-f0-9]{32}$/.test(R2_ACCOUNT_ID ?? '') || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(R2_IMAGE_BUCKET ?? '')
    || !R2_IMAGE_ACCESS_KEY_ID || !R2_IMAGE_SECRET_ACCESS_KEY) throw new Error('Missing schedule R2 configuration');
  const endpoint = `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
  const { SCHEDULE_D1_READ_TOKEN: _, ...shellEnv } = process.env;
  const env = { ...shellEnv, AWS_ACCESS_KEY_ID: R2_IMAGE_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY: R2_IMAGE_SECRET_ACCESS_KEY,
    AWS_SESSION_TOKEN: '', AWS_EC2_METADATA_DISABLED: 'true', AWS_REQUEST_CHECKSUM_CALCULATION: 'when_required',
    AWS_RESPONSE_CHECKSUM_VALIDATION: 'when_required', AWS_MAX_ATTEMPTS: '2' };
  let deadline;
  function remaining() {
    const ms = Math.floor(deadline - now());
    if (ms < 1) throw new Error('Schedule R2 upload deadline exceeded');
    return Math.min(12_000, ms);
  }
  const s3 = (operation, key, args) => run('aws', ['--no-cli-pager', '--endpoint-url', endpoint, '--region', 'auto',
    's3api', operation, '--bucket', R2_IMAGE_BUCKET, '--key', key, ...args], { env, encoding: 'utf8', timeout: remaining(), killSignal: 'SIGKILL' });
  return (key, bytes, image, scratch) => {
    deadline ??= now() + 90_000;
    remaining();
    const input = join(scratch, 'upload.png'), stored = join(scratch, 'verify.png');
    writeFileSync(input, bytes);
    const put = s3('put-object', key, ['--body', input, '--if-none-match', '*', '--content-type', 'image/png',
      '--metadata', `sha256=${image.sha256}`]);
    if (put.error) throw new Error('Schedule R2 PUT did not complete');
    // A lost PUT response or precondition failure can still leave the exact object.
    const get = s3('get-object', key, [stored]);
    if (get.status !== 0) throw new Error('Could not read back schedule R2 PNG');
    const metadata = JSON.parse(get.stdout);
    if (metadata.ContentLength !== image.size || metadata.ContentType !== 'image/png' || metadata.Metadata?.sha256 !== image.sha256)
      throw new Error('Schedule R2 PNG metadata mismatch');
    verifyImageBytes(readFileSync(stored), image);
    remaining();
  };
}
