// Server-only private Storage adapter. The existing application authorizes every file access.
import { createHash, timingSafeEqual } from 'node:crypto';

export const STORAGE_CATEGORIES = Object.freeze(['receipts', 'materials', 'profile-photos', 'company-logos', 'review-evidence']);
const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MESSAGES = Object.freeze({
  invalid_config: 'Storage configuration is invalid.', invalid_key: 'Storage object key is invalid.',
  invalid_data: 'Storage upload data is invalid.', too_large: 'Storage object exceeds the size limit.',
  invalid_content_type: 'Storage content type is invalid.', not_private: 'Storage bucket must be private.',
  not_found: 'Storage object was not found.', already_exists: 'Storage object already exists.',
  unauthorized: 'Storage service access was denied.', timeout: 'Storage operation timed out.',
  unavailable: 'Storage service is unavailable.', invalid_response: 'Storage service response is invalid.',
  checksum_mismatch: 'Storage object checksum does not match.'
});

export class StorageError extends Error {
  constructor(code, { operation = 'configuration', status = null, outcomeUnknown = false } = {}) {
    super(MESSAGES[code] || MESSAGES.unavailable);
    this.name = 'StorageError';
    this.kind = 'storage';
    this.code = code;
    this.operation = operation;
    this.status = status;
    this.outcomeUnknown = outcomeUnknown;
  }
}

function fail(code, details) { throw new StorageError(code, details); }
function positiveInteger(value, maximum) { return Number.isSafeInteger(value) && value > 0 && value <= maximum; }
function fileSegments(filePath) {
  if (typeof filePath !== 'string' || !filePath || Buffer.byteLength(filePath) > 900) fail('invalid_key');
  const segments = filePath.split('/');
  if (segments.length > 12 || segments.some(segment =>
    !segment || segment === '.' || segment === '..' || Buffer.byteLength(segment) > 128 ||
    /^[. ]|[. ]$/.test(segment) || !/^[\p{L}\p{N}_. ()-]+$/u.test(segment))) fail('invalid_key');
  return segments;
}

export function createStorageObjectKey({ companyId, category, filePath } = {}) {
  const company = typeof companyId === 'number' && Number.isSafeInteger(companyId) && companyId > 0 ? String(companyId) : companyId;
  if (typeof company !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(company) || !STORAGE_CATEGORIES.includes(category)) fail('invalid_key');
  return `company/${company}/${category}/${fileSegments(filePath).join('/')}`;
}

export function validateStorageObjectKey(key) {
  if (typeof key !== 'string' || Buffer.byteLength(key) > 1024) fail('invalid_key');
  const [namespace, companyId, category, ...segments] = key.split('/');
  if (namespace !== 'company' || createStorageObjectKey({ companyId, category, filePath: segments.join('/') }) !== key) fail('invalid_key');
  return key;
}

function encodeSegment(value) { return encodeURIComponent(value).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`); }
function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
function validateChecksum(value) {
  if (value !== undefined && (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value))) fail('invalid_data');
}
function verifyChecksum(bytes, expected, operation) {
  const actual = sha256(bytes);
  if (expected && !timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'))) fail('checksum_mismatch', { operation });
  return actual;
}
function contentType(value) {
  if (typeof value !== 'string' || value.length > 127 || !/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/.test(value)) fail('invalid_content_type');
  return value.toLowerCase();
}

async function boundedBytes(response, maximum, operation) {
  const length = response.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > maximum)) {
    await response.body?.cancel();
    fail('too_large', { operation });
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maximum) { await reader.cancel(); fail('too_large', { operation }); }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, total);
  } finally { reader.releaseLock(); }
}

function baseUrl(raw, allowLoopback) {
  let url;
  try { url = new URL(raw); } catch { fail('invalid_config'); }
  const loopback = allowLoopback === true && url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if ((!loopback && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash || url.pathname !== '/') fail('invalid_config');
  return url.origin;
}

export function createSupabaseStorage({ url, serviceRoleKey, bucket = 'guidepay-private', maxBytes = DEFAULT_MAX_BYTES, timeoutMs = 10_000, allowLoopback = false } = {}) {
  const origin = baseUrl(url, allowLoopback);
  if (typeof serviceRoleKey !== 'string' || !serviceRoleKey || serviceRoleKey.length > 8192 || /[\s\x00-\x1f\x7f]/.test(serviceRoleKey) ||
      typeof bucket !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(bucket) ||
      !positiveInteger(maxBytes, 50 * 1024 * 1024) || !positiveInteger(timeoutMs, 120_000)) fail('invalid_config');
  const root = `${origin}/storage/v1`;
  const encodedBucket = encodeSegment(bucket);
  const objectPath = key => `/object/${encodedBucket}/${validateStorageObjectKey(key).split('/').map(encodeSegment).join('/')}`;

  // One attempt only. Redirects must never forward a service credential to another host.
  async function request(operation, path, { method = 'GET', headers = {}, body, binary = false, missing = false, write = false } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${root}${path}`, { method, body, redirect: 'error', signal: controller.signal,
        headers: { apikey: serviceRoleKey, ...(serviceRoleKey.startsWith('sb_secret_') ? {} : { Authorization: `Bearer ${serviceRoleKey}` }), ...headers } });
      if (missing && response.status === 404) { await response.body?.cancel(); return null; }
      if (!response.ok) {
        // Only recognized upstream codes affect classification; upstream text is never returned.
        let upstreamCode;
        try {
          const result = JSON.parse((await boundedBytes(response, MAX_RESPONSE_BYTES, operation)).toString('utf8'));
          upstreamCode = result.code || result.error;
        } catch { /* discard */ }
        if (missing && response.status === 400 && upstreamCode === 'NoSuchKey') return null;
        const code = response.status === 401 || response.status === 403 ? 'unauthorized' :
          response.status === 404 || upstreamCode === 'NoSuchKey' ? 'not_found' :
          response.status === 409 || upstreamCode === 'Duplicate' || upstreamCode === 'KeyAlreadyExists' ? 'already_exists' : 'unavailable';
        fail(code, { operation, status: response.status, outcomeUnknown: write && response.status >= 500 });
      }
      if (method === 'HEAD') return {
        bytes: /^\d+$/.test(response.headers.get('content-length') || '') ? Number(response.headers.get('content-length')) : null,
        contentType: safeResponseContentType(response.headers.get('content-type'))
      };
      const bytes = await boundedBytes(response, binary ? maxBytes : MAX_RESPONSE_BYTES, operation);
      if (binary) return { data: bytes, contentType: safeResponseContentType(response.headers.get('content-type')) };
      try { return JSON.parse(bytes.toString('utf8')); } catch { fail('invalid_response', { operation, outcomeUnknown: write }); }
    } catch (error) {
      if (controller.signal.aborted) fail('timeout', { operation, outcomeUnknown: write });
      if (error instanceof StorageError) {
        if (write && error.code === 'too_large') fail('invalid_response', { operation, outcomeUnknown: true });
        throw error;
      }
      fail('unavailable', { operation, outcomeUnknown: write });
    } finally { clearTimeout(timer); }
  }
  function safeResponseContentType(value) {
    try { return contentType((value || 'application/octet-stream').split(';')[0].trim()); } catch { return 'application/octet-stream'; }
  }
  async function assertPrivateBucket() {
    const result = await request('bucket', `/bucket/${encodedBucket}`);
    if (!result || result.id !== bucket || result.public !== false) fail('not_private', { operation: 'bucket' });
    return { bucket, private: true };
  }
  return Object.freeze({
    assertPrivateBucket,
    async upload(key, bytes, { contentType: type = 'application/octet-stream', expectedSha256 } = {}) {
      const path = objectPath(key);
      if (!(bytes instanceof Uint8Array) || !bytes.byteLength) fail('invalid_data', { operation: 'upload' });
      if (bytes.byteLength > maxBytes) fail('too_large', { operation: 'upload' });
      validateChecksum(expectedSha256);
      const data = Buffer.from(bytes);
      const digest = verifyChecksum(data, expectedSha256, 'upload');
      const mime = contentType(type);
      await assertPrivateBucket();
      const result = await request('upload', path, { method: 'POST', body: data, write: true,
        headers: { 'Content-Type': mime, 'x-upsert': 'false', 'Cache-Control': 'private, max-age=0' } });
      if (!result || result.Key !== `${bucket}/${key}`) fail('invalid_response', { operation: 'upload', outcomeUnknown: true });
      return { key, bucket, bytes: data.length, contentType: mime, sha256: digest };
    },
    async download(key, { expectedSha256 } = {}) {
      const path = objectPath(key);
      validateChecksum(expectedSha256);
      await assertPrivateBucket();
      const result = await request('download', path, { binary: true });
      return { key, bucket, ...result, bytes: result.data.length, sha256: verifyChecksum(result.data, expectedSha256, 'download') };
    },
    async head(key) {
      const path = objectPath(key);
      await assertPrivateBucket();
      let result;
      try { result = await request('head', path, { method: 'HEAD', missing: true }); }
      catch (error) {
        // Legacy Storage returns a bodyless HTTP 400 for missing HEAD objects.
        // A bounded authenticated GET must confirm NoSuchKey; other errors stay errors.
        if (!(error instanceof StorageError) || error.status !== 400 || error.code !== 'unavailable') throw error;
        const value = await request('head', path, { binary: true, missing: true });
        result = value && { bytes: value.data.length, contentType: value.contentType };
      }
      if (result && result.bytes !== null && (!Number.isSafeInteger(result.bytes) || result.bytes > maxBytes)) fail('too_large', { operation: 'head' });
      return result && { key, bucket, ...result };
    },
    async delete(key) {
      validateStorageObjectKey(key);
      await assertPrivateBucket();
      const result = await request('delete', `/object/${encodedBucket}`, { method: 'DELETE', write: true,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prefixes: [key] }) });
      if (!Array.isArray(result) || result.some(item => item?.name !== key)) fail('invalid_response', { operation: 'delete', outcomeUnknown: true });
      return { key, bucket, deleted: result.length > 0 };
    }
  });
}

export function createSupabaseStorageFromEnv(env = process.env) {
  const loopbackRequested = env.GUIDEPAY_STORAGE_TEST_LOOPBACK === '1';
  if (loopbackRequested && (env.NODE_ENV !== 'test' || env.GUIDEPAY_TEST_FIXTURES !== '1')) fail('invalid_config');
  return createSupabaseStorage({ url: env.SUPABASE_URL, serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY,
    bucket: env.SUPABASE_STORAGE_BUCKET || 'guidepay-private',
    allowLoopback: loopbackRequested,
    maxBytes: env.GUIDEPAY_STORAGE_MAX_BYTES === undefined ? DEFAULT_MAX_BYTES : Number(env.GUIDEPAY_STORAGE_MAX_BYTES),
    timeoutMs: env.GUIDEPAY_STORAGE_TIMEOUT_MS === undefined ? 10_000 : Number(env.GUIDEPAY_STORAGE_TIMEOUT_MS) });
}
