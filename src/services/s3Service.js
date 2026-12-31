/**
 * MEGA S4 / S3 / MINIO / R2 OBJECT STORAGE SERVICE (Zero External Dependencies)
 *
 * Pure Node.js AWS Signature Version 4 (SigV4) client supporting:
 *   - Path-style & virtual-hosted-style addressing (MEGA S4 recommends `forcePathStyle: true`)
 *   - Pre-signed PUT / GET / DELETE URLs
 *   - Direct Buffer PUT (`putS3Buffer`) & streaming File PUT (`uploadFileToS3`)
 *   - S3 Multipart Upload for large 4K videos (zero full-file RAM buffering, automatic abort on error)
 *   - Backend-proxied streaming GET/HEAD with full HTTP 206 Range & ETag 304 support (eliminates browser CORS issues)
 *   - Temporary download to file/buffer for server-side proxy/thumbnail generation and visual analysis
 */

const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const http = require('http');
const https = require('https');
const path = require('path');
const { Readable } = require('stream');

const DEFAULT_MULTIPART_THRESHOLD = 64 * 1024 * 1024; // 64 MB
const DEFAULT_MULTIPART_PART_SIZE = 16 * 1024 * 1024; // 16 MB

// Global reused Keep-Alive agent pool (keyed by maxSockets) for Garage S3 / S3
let cachedS3HttpAgent = null;
let cachedS3HttpsAgent = null;
let cachedS3MaxSockets = 0;

function getS3HttpAgents(maxSockets = 128) {
  const target = Math.max(4, Math.floor(Number(maxSockets) || 128));
  if (cachedS3HttpAgent && cachedS3HttpsAgent && cachedS3MaxSockets === target) {
    return { httpAgent: cachedS3HttpAgent, httpsAgent: cachedS3HttpsAgent };
  }
  if (cachedS3HttpAgent) cachedS3HttpAgent.destroy();
  if (cachedS3HttpsAgent) cachedS3HttpsAgent.destroy();
  cachedS3MaxSockets = target;
  cachedS3HttpAgent = new http.Agent({
    keepAlive: true,
    keepAliveMsecs: 30_000,
    maxSockets: target,
    maxFreeSockets: Math.min(32, target),
  });
  cachedS3HttpsAgent = new https.Agent({
    keepAlive: true,
    keepAliveMsecs: 30_000,
    maxSockets: target,
    maxFreeSockets: Math.min(32, target),
  });
  return { httpAgent: cachedS3HttpAgent, httpsAgent: cachedS3HttpsAgent };
}

function destroyS3HttpAgents() {
  if (cachedS3HttpAgent) {
    cachedS3HttpAgent.destroy();
    cachedS3HttpAgent = null;
  }
  if (cachedS3HttpsAgent) {
    cachedS3HttpsAgent.destroy();
    cachedS3HttpsAgent = null;
  }
  cachedS3MaxSockets = 0;
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function getSigningKey(secretKey, dateStamp, region, service) {
  const kDate = hmacSha256(`AWS4${secretKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, 'aws4_request');
}

function encodeRfc3986(str) {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function encodeS3Key(key) {
  return String(key || '')
    .split('/')
    .map((seg) => encodeRfc3986(seg))
    .join('/');
}

function isS3Configured(s3Config) {
  return Boolean(
    s3Config &&
      s3Config.bucket &&
      s3Config.accessKeyId &&
      s3Config.secretAccessKey
  );
}

function isPrimaryS3Backend(config) {
  return Boolean(config && config.storageBackend === 's3' && isS3Configured(config.s3));
}

function normalizeS3Prefix(rawPrefix) {
  return String(rawPrefix || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
}

function stripNonBmpChars(str) {
  return String(str || '')
    .replace(/[\u{10000}-\u{10FFFF}]/gu, '')
    .replace(/[\u200D\uFE0E\uFE0F]/g, '');
}

function buildS3ObjectKey({ folderName = null, year, dateFolder, hash, fileName, prefix = '' }) {
  const parts = [];
  const cleanPrefix = normalizeS3Prefix(stripNonBmpChars(prefix));
  if (cleanPrefix) parts.push(cleanPrefix);
  const cleanFolder = normalizeS3Prefix(stripNonBmpChars(folderName));
  if (cleanFolder) parts.push(cleanFolder);
  if (year) parts.push(String(year));
  if (dateFolder) parts.push(String(dateFolder));
  const hashPrefix = String(hash || '').trim().toLowerCase().slice(0, 8);
  const rawBase = path.basename(String(fileName || 'media.bin'));
  const ext = stripNonBmpChars(path.extname(rawBase)).replace(/[<>:"/\\|?*\x00-\x1F\s]/g, '');
  const stem = stripNonBmpChars(path.basename(rawBase, path.extname(rawBase)))
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .trim();
  const cleanName = `${stem || 'media'}${ext}`;
  parts.push(hashPrefix ? `${hashPrefix}_${cleanName}` : cleanName);
  return parts.join('/');
}

function buildS3ProxyKey({ folderName = null, masterHash, ext = '.jpg', prefix = '' }) {
  const parts = [];
  const cleanPrefix = normalizeS3Prefix(prefix);
  if (cleanPrefix) parts.push(cleanPrefix);
  const cleanFolder = normalizeS3Prefix(folderName);
  if (cleanFolder) parts.push(cleanFolder);
  const normMaster = String(masterHash || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-f0-9]/g, '');
  const cleanExt = ext.startsWith('.') ? ext : `.${ext}`;
  parts.push('.proxies', `${normMaster}${cleanExt}`);
  return parts.join('/');
}

function resolveS3UrlParts(s3Config, objectKey) {
  const cleanKey = String(objectKey || '').replace(/^\/+/, '');
  const region = s3Config.region || 'us-east-1';
  const base = s3Config.endpoint
    ? s3Config.endpoint.replace(/\/+$/, '')
    : `https://s3.${region}.amazonaws.com`;

  const parsed = new URL(base);
  const encodedKey = encodeS3Key(cleanKey);

  let host = parsed.host;
  let canonicalUri;

  if (s3Config.forcePathStyle !== false || s3Config.endpoint) {
    canonicalUri = `${parsed.pathname.replace(/\/+$/, '')}/${encodeRfc3986(s3Config.bucket)}/${encodedKey}`;
  } else {
    host = `${s3Config.bucket}.${parsed.host}`;
    canonicalUri = `/${encodedKey}`;
  }

  return {
    protocol: parsed.protocol,
    host,
    canonicalUri,
    region,
  };
}

function buildCanonicalQueryString(queryObj = {}) {
  const keys = Object.keys(queryObj).sort();
  return keys
    .map((k) => `${encodeRfc3986(k)}=${encodeRfc3986(queryObj[k] === undefined || queryObj[k] === null ? '' : String(queryObj[k]))}`)
    .join('&');
}

/**
 * Generates an AWS Signature Version 4 pre-signed PUT / GET / DELETE / HEAD URL.
 */
function createPresignedUrl({
  s3Config,
  method = 'PUT',
  objectKey,
  expiresIn = 900,
  query = null,
  contentLength = null,
  contentType = null,
  checksumSha256Base64 = null,
}) {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const { protocol, host, canonicalUri, region } = resolveS3UrlParts(
    s3Config,
    objectKey
  );

  const upperMethod = String(method || 'PUT').toUpperCase();
  const headerEntries = [['host', host]];
  const parsedLen = Number(contentLength);
  if (
    upperMethod === 'PUT' &&
    Number.isFinite(parsedLen) &&
    Number.isInteger(parsedLen) &&
    parsedLen > 0
  ) {
    headerEntries.push(['content-length', String(parsedLen)]);
  }
  if (upperMethod === 'PUT' && contentType && String(contentType).trim()) {
    headerEntries.push(['content-type', String(contentType).trim()]);
  }
  if (upperMethod === 'PUT' && checksumSha256Base64 && String(checksumSha256Base64).trim()) {
    headerEntries.push(['x-amz-checksum-sha256', String(checksumSha256Base64).trim()]);
  }
  headerEntries.sort((a, b) => a[0].localeCompare(b[0]));

  const signedHeaders = headerEntries.map(([k]) => k).join(';');
  const canonicalHeaders = headerEntries.map(([k, v]) => `${k}:${v}\n`).join('');

  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const queryParams = {
    ...(query || {}),
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${s3Config.accessKeyId}/${credentialScope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expiresIn),
    'X-Amz-SignedHeaders': signedHeaders,
  };

  const canonicalQueryString = buildCanonicalQueryString(queryParams);
  const payloadHash = 'UNSIGNED-PAYLOAD';

  const canonicalRequest = [
    upperMethod,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = getSigningKey(
    s3Config.secretAccessKey,
    dateStamp,
    region,
    's3'
  );
  const signature = crypto
    .createHmac('sha256', signingKey)
    .update(stringToSign)
    .digest('hex');

  return `${protocol}//${host}${canonicalUri}?${canonicalQueryString}&X-Amz-Signature=${signature}`;
}

/**
 * Performs an AWS SigV4 Authorization-header signed S3 HTTP request.
 * Works cleanly for PUT, POST (multipart), GET, HEAD, and DELETE on MEGA S4, AWS S3, MinIO, and R2.
 */
async function signedS3Fetch({
  s3Config,
  method = 'GET',
  objectKey,
  query = {},
  headers = {},
  body = undefined,
  payloadHash = null,
  signal = undefined,
  duplex = undefined,
}) {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const { protocol, host, canonicalUri, region } = resolveS3UrlParts(s3Config, objectKey);
  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;

  const resolvedPayloadHash =
    payloadHash ||
    (Buffer.isBuffer(body)
      ? sha256Hex(body)
      : typeof body === 'string'
        ? sha256Hex(Buffer.from(body, 'utf8'))
        : body === undefined || body === null
          ? sha256Hex('')
          : 'UNSIGNED-PAYLOAD');

  const headerMap = new Map();
  headerMap.set('host', host);
  headerMap.set('x-amz-content-sha256', resolvedPayloadHash);
  headerMap.set('x-amz-date', amzDate);

  const fetchHeaders = {
    'x-amz-content-sha256': resolvedPayloadHash,
    'x-amz-date': amzDate,
  };

  for (const [k, v] of Object.entries(headers || {})) {
    if (v === undefined || v === null) continue;
    const lower = k.toLowerCase();
    const val = String(v).trim();
    fetchHeaders[k] = val;
    if (lower === 'content-type' || lower === 'range' || lower.startsWith('x-amz-')) {
      headerMap.set(lower, val);
    }
  }

  const sortedHeaderKeys = Array.from(headerMap.keys()).sort();
  const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${headerMap.get(k)}\n`).join('');
  const signedHeaders = sortedHeaderKeys.join(';');
  const canonicalQueryString = buildCanonicalQueryString(query);

  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    resolvedPayloadHash,
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = getSigningKey(s3Config.secretAccessKey, dateStamp, region, 's3');
  const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');

  fetchHeaders.Authorization = `AWS4-HMAC-SHA256 Credential=${s3Config.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const url = `${protocol}//${host}${canonicalUri}${canonicalQueryString ? `?${canonicalQueryString}` : ''}`;
  const fetchOpts = {
    method: method.toUpperCase(),
    headers: fetchHeaders,
    ...(body !== undefined ? { body } : {}),
    ...(signal ? { signal } : {}),
    ...(duplex ? { duplex } : {}),
  };

  return fetch(url, fetchOpts);
}

/**
 * Uploads an in-memory Buffer directly to MEGA S4 / S3 via SigV4 PUT.
 */
async function putS3Buffer({
  s3Config,
  objectKey,
  buffer,
  contentType = 'application/octet-stream',
}) {
  if (!Buffer.isBuffer(buffer)) {
    throw new Error('putS3Buffer requires a Buffer');
  }
  const response = await signedS3Fetch({
    s3Config,
    method: 'PUT',
    objectKey,
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(buffer.length),
    },
    body: buffer,
  });
  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    const err = new Error(
      `S3 PUT failed for ${objectKey} (HTTP ${response.status})${errText ? `: ${errText.slice(0, 180)}` : ''}`
    );
    err.statusCode = 502;
    throw err;
  }
  return {
    objectKey,
    size: buffer.length,
    etag: response.headers.get('etag') || null,
  };
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function readExactSlice(fh, offset, length) {
  const buf = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await fh.read(buf, totalRead, length - totalRead, offset + totalRead);
    if (bytesRead <= 0) break;
    totalRead += bytesRead;
  }
  return totalRead === length ? buf : buf.subarray(0, totalRead);
}

/**
 * Streams a local file to MEGA S4 / S3 without loading large videos into RAM.
 * Automatically switches to S3 Multipart Upload when file size exceeds `multipartThresholdBytes`.
 */
async function uploadFileToS3({
  s3Config,
  objectKey,
  filePath,
  contentType = 'application/octet-stream',
  multipartThresholdBytes = null,
  partSizeBytes = null,
  queueSize = 4,
  metadata = null,
}) {
  const stat = await fsp.stat(filePath);
  const totalSize = stat.size;
  const threshold =
    Number(multipartThresholdBytes || (s3Config && s3Config.multipartThresholdBytes)) ||
    DEFAULT_MULTIPART_THRESHOLD;
  const partSize = Math.max(
    5 * 1024 * 1024, // S3 minimum multipart chunk size is 5 MiB (except final part)
    Number(partSizeBytes || (s3Config && s3Config.multipartPartSizeBytes)) ||
      DEFAULT_MULTIPART_PART_SIZE
  );
  const metaHeaders = {};
  if (metadata && typeof metadata === 'object') {
    for (const [k, v] of Object.entries(metadata)) {
      const cleanK = String(k || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
      if (cleanK && v !== undefined && v !== null && String(v).trim() !== '') {
        metaHeaders[`x-amz-meta-${cleanK}`] = String(v).trim();
      }
    }
  }
  // Keep global Keep-Alive agents warmed to configured S3_MAX_SOCKETS
  getS3HttpAgents(s3Config && s3Config.maxSockets);

  // Single streaming PUT for normal photos & medium videos (<= threshold)
  if (totalSize <= threshold) {
    const rs = fs.createReadStream(filePath, { highWaterMark: 512 * 1024 });
    const response = await signedS3Fetch({
      s3Config,
      method: 'PUT',
      objectKey,
      headers: {
        'Content-Type': contentType,
        'Content-Length': String(totalSize),
        ...metaHeaders,
      },
      body: Readable.toWeb(rs),
      payloadHash: 'UNSIGNED-PAYLOAD',
      duplex: 'half',
    });
    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      const err = new Error(
        `S3 streaming PUT failed for ${objectKey} (HTTP ${response.status})${errText ? `: ${errText.slice(0, 180)}` : ''}`
      );
      err.statusCode = 502;
      throw err;
    }
    return {
      objectKey,
      size: totalSize,
      etag: response.headers.get('etag') || null,
      multipart: false,
    };
  }

  // S3 Multipart Upload for large files (> threshold) with bounded concurrent part queue
  const initRes = await signedS3Fetch({
    s3Config,
    method: 'POST',
    objectKey,
    query: { uploads: '' },
    headers: { 'Content-Type': contentType, ...metaHeaders },
  });
  if (!initRes.ok) {
    const errText = await initRes.text().catch(() => '');
    const err = new Error(
      `S3 CreateMultipartUpload failed (HTTP ${initRes.status})${errText ? `: ${errText.slice(0, 180)}` : ''}`
    );
    err.statusCode = 502;
    throw err;
  }
  const initXml = await initRes.text();
  const uploadIdMatch = initXml.match(/<UploadId>([^<]+)<\/UploadId>/);
  if (!uploadIdMatch || !uploadIdMatch[1]) {
    const err = new Error('S3 CreateMultipartUpload response missing UploadId');
    err.statusCode = 502;
    throw err;
  }
  const uploadId = uploadIdMatch[1].trim();
  const partSpecs = [];
  for (let offset = 0, partNumber = 1; offset < totalSize; offset += partSize, partNumber += 1) {
    partSpecs.push({ partNumber, offset, length: Math.min(partSize, totalSize - offset) });
  }
  const completedParts = new Array(partSpecs.length);
  const concurrency = Math.max(1, Math.min(16, Math.floor(Number(queueSize) || 4), partSpecs.length));
  let fh = null;

  try {
    fh = await fsp.open(filePath, 'r');
    let nextIdx = 0;
    const worker = async () => {
      while (nextIdx < partSpecs.length) {
        const idx = nextIdx;
        nextIdx += 1;
        const spec = partSpecs[idx];
        const partBuf = await readExactSlice(fh, spec.offset, spec.length);
        const partRes = await signedS3Fetch({
          s3Config,
          method: 'PUT',
          objectKey,
          query: { partNumber: String(spec.partNumber), uploadId },
          headers: { 'Content-Length': String(partBuf.length) },
          body: partBuf,
        });
        if (!partRes.ok) {
          const errText = await partRes.text().catch(() => '');
          const err = new Error(
            `S3 UploadPart ${spec.partNumber} failed (HTTP ${partRes.status})${errText ? `: ${errText.slice(0, 180)}` : ''}`
          );
          err.statusCode = 502;
          throw err;
        }
        const etag = partRes.headers.get('etag') || `"${sha256Hex(partBuf).slice(0, 32)}"`;
        completedParts[idx] = { partNumber: spec.partNumber, etag };
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    const completeXml =
      `<CompleteMultipartUpload>` +
      completedParts
        .map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${escapeXml(p.etag)}</ETag></Part>`)
        .join('') +
      `</CompleteMultipartUpload>`;

    const completeRes = await signedS3Fetch({
      s3Config,
      method: 'POST',
      objectKey,
      query: { uploadId },
      headers: {
        'Content-Type': 'application/xml',
        'Content-Length': String(Buffer.byteLength(completeXml, 'utf8')),
      },
      body: Buffer.from(completeXml, 'utf8'),
    });
    if (!completeRes.ok) {
      const errText = await completeRes.text().catch(() => '');
      const err = new Error(
        `S3 CompleteMultipartUpload failed (HTTP ${completeRes.status})${errText ? `: ${errText.slice(0, 180)}` : ''}`
      );
      err.statusCode = 502;
      throw err;
    }
    const completeBody = await completeRes.text().catch(() => '');
    const etagMatch = completeBody.match(/<ETag>([^<]+)<\/ETag>/);
    return {
      objectKey,
      size: totalSize,
      etag: (etagMatch && etagMatch[1]) || completeRes.headers.get('etag') || null,
      multipart: true,
      parts: completedParts.length,
    };
  } catch (err) {
    // Always abort incomplete multipart upload so no orphan chunks accumulate on MEGA S4
    await signedS3Fetch({
      s3Config,
      method: 'DELETE',
      objectKey,
      query: { uploadId },
    }).catch(() => {});
    throw err;
  } finally {
    if (fh) {
      await fh.close().catch(() => {});
    }
  }
}

/**
 * Checks object existence & byte size on MEGA S4 / S3 via HEAD.
 */
async function headS3Object({ s3Config, objectKey }) {
  try {
    const response = await signedS3Fetch({
      s3Config,
      method: 'HEAD',
      objectKey,
    });
    if (response.status === 404) {
      return { exists: false, size: 0, etag: null, contentType: null };
    }
    if (!response.ok) {
      return { exists: false, size: 0, etag: null, contentType: null, status: response.status };
    }
    const metadata = {};
    if (response.headers && typeof response.headers.forEach === 'function') {
      response.headers.forEach((val, key) => {
        const lower = String(key || '').toLowerCase();
        if (lower.startsWith('x-amz-meta-')) {
          metadata[lower.slice('x-amz-meta-'.length)] = val;
        }
      });
    }
    return {
      exists: true,
      size: Number(response.headers.get('content-length')) || 0,
      etag: response.headers.get('etag') || null,
      contentType: response.headers.get('content-type') || null,
      checksumSha256: response.headers.get('x-amz-checksum-sha256') || null,
      metadata,
    };
  } catch {
    return { exists: false, size: 0, etag: null, contentType: null };
  }
}

/**
 * Downloads an S3 object to a local temporary file (streaming, zero full-file RAM buffer).
 */
async function downloadS3ObjectToFile({ s3Config, objectKey, destPath }) {
  const getUrl = createPresignedUrl({
    s3Config,
    method: 'GET',
    objectKey,
    expiresIn: 600,
  });
  const response = await fetch(getUrl);
  if (!response.ok || !response.body) {
    const err = new Error(`Failed to fetch S3 object ${objectKey} (HTTP ${response.status})`);
    err.statusCode = response.status === 404 ? 404 : 502;
    throw err;
  }
  await fsp.mkdir(path.dirname(destPath), { recursive: true });
  await new Promise((resolve, reject) => {
    const ws = fs.createWriteStream(destPath, { highWaterMark: 512 * 1024 });
    const rs = Readable.fromWeb(response.body);
    rs.on('error', (err) => {
      ws.destroy();
      reject(err);
    });
    ws.on('error', reject);
    ws.on('finish', resolve);
    rs.pipe(ws);
  });
  return destPath;
}

/**
 * Fetches a bounded S3 object directly into a Buffer (ideal for small proxies/thumbnails).
 */
async function fetchS3ObjectBuffer({ s3Config, objectKey, maxBytes = 25 * 1024 * 1024 }) {
  const getUrl = createPresignedUrl({
    s3Config,
    method: 'GET',
    objectKey,
    expiresIn: 300,
  });
  const response = await fetch(getUrl);
  if (!response.ok) {
    return null;
  }
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    return null;
  }
  const chunks = [];
  let total = 0;
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(Buffer.from(value));
      }
    }
    return Buffer.concat(chunks, total);
  }
  const buf = Buffer.from(await response.arrayBuffer());
  return buf.length <= maxBytes ? buf : null;
}

/**
 * Streams an S3 / MEGA S4 object directly through Express to the client with full HTTP 206 Range,
 * HEAD, ETag 304, client-disconnect abort, and zero browser CORS issues.
 */
async function streamS3ObjectToResponse({
  req,
  res,
  s3Config,
  objectKey,
  variant = null,
  masterHash = null,
  contentType = null,
  contentDisposition = null,
  cacheControl = 'private, max-age=31536000, immutable',
  ssdBufferService = null,
  isDeviceProxy = false,
  storageState = null,
}) {
  const isHead = req.method === 'HEAD';
  const hasRangeHeader = Boolean(req.headers && req.headers.range);
  const signedUrl = createPresignedUrl({
    s3Config,
    method: isHead ? 'HEAD' : 'GET',
    objectKey,
    expiresIn: 600,
  });

  const upstreamHeaders = {};
  if (hasRangeHeader) {
    upstreamHeaders.Range = String(req.headers.range);
  }
  if (req.headers && req.headers['if-none-match'] && !hasRangeHeader) {
    upstreamHeaders['If-None-Match'] = String(req.headers['if-none-match']);
  }

  const abortController = new AbortController();
  const onClientClose = () => {
    if (!res.writableEnded) abortController.abort();
  };
  res.on('close', onClientClose);

  let cacheTee = null;
  try {
    const upstreamRes = await fetch(signedUrl, {
      method: isHead ? 'HEAD' : 'GET',
      headers: upstreamHeaders,
      signal: abortController.signal,
    });

    if (upstreamRes.status === 404) {
      res.off('close', onClientClose);
      return res.status(404).json({
        success: false,
        error: 'Media object not found in S3 storage',
      });
    }
    if (upstreamRes.status === 304) {
      res.off('close', onClientClose);
      if (cacheControl) res.setHeader('Cache-Control', cacheControl);
      const etag = upstreamRes.headers.get('etag');
      if (etag) res.setHeader('ETag', etag);
      return res.status(304).end();
    }
    if (!upstreamRes.ok && upstreamRes.status !== 206 && upstreamRes.status !== 416) {
      res.off('close', onClientClose);
      return res.status(502).json({
        success: false,
        error: `Object storage returned HTTP ${upstreamRes.status}`,
      });
    }

    if (req.socket && typeof req.socket.setNoDelay === 'function') {
      req.socket.setNoDelay(true);
    }

    res.status(upstreamRes.status);
    res.setHeader('Accept-Ranges', upstreamRes.headers.get('accept-ranges') || 'bytes');
    if (cacheControl) res.setHeader('Cache-Control', cacheControl);
    res.setHeader('Content-Type', contentType || upstreamRes.headers.get('content-type') || 'application/octet-stream');
    for (const h of ['content-length', 'content-range', 'etag', 'last-modified']) {
      const val = upstreamRes.headers.get(h);
      if (val !== null) res.setHeader(h, val);
    }
    if (variant) res.setHeader('X-Photo-Variant', variant);
    if (masterHash) res.setHeader('X-Master-Sha256', masterHash);
    if (contentDisposition) res.setHeader('Content-Disposition', contentDisposition);
    if (ssdBufferService && ssdBufferService.enabled) {
      res.setHeader('X-Cache', 'MISS');
      res.setHeader('X-Storage-State', storageState || 'synced');
    }

    if (isHead || upstreamRes.status === 416 || !upstreamRes.body) {
      res.off('close', onClientClose);
      return res.end();
    }

    // Only populate LRU SSD cache on full 200 OK GET responses — NEVER on 206 Range requests
    const shouldPopulateCache = Boolean(
      ssdBufferService &&
        ssdBufferService.enabled &&
        !isHead &&
        !hasRangeHeader &&
        upstreamRes.status === 200
    );
    const expectedLenRaw = upstreamRes.headers.get('content-length');
    const expectedLen = expectedLenRaw !== null ? Number(expectedLenRaw) : null;
    if (shouldPopulateCache) {
      cacheTee = await ssdBufferService.beginCacheTeeWrite(objectKey, { isDeviceProxy }).catch(() => null);
    }

    return await new Promise((resolve) => {
      const nodeStream = Readable.fromWeb(upstreamRes.body);
      let finished = false;
      let streamCompletedCleanly = false;
      const done = async (aborted = false) => {
        if (finished) return;
        finished = true;
        res.off('close', onClientClose);
        if (cacheTee) {
          const tee = cacheTee;
          cacheTee = null;
          if (streamCompletedCleanly && !aborted) {
            await tee.commit(Number.isFinite(expectedLen) && expectedLen > 0 ? expectedLen : null).catch(() => {});
          } else {
            await tee.abort().catch(() => {});
          }
        }
        resolve();
      };
      if (cacheTee) {
        nodeStream.on('data', (chunk) => {
          if (cacheTee) cacheTee.write(chunk);
        });
      }
      nodeStream.on('end', () => {
        streamCompletedCleanly = true;
      });
      nodeStream.on('error', () => {
        if (!res.headersSent) {
          res.status(502).end();
        } else if (!res.writableEnded) {
          res.end();
        }
        done(true);
      });
      res.on('finish', () => done(false));
      res.on('close', () => done(!res.writableEnded));
      nodeStream.pipe(res);
    });
  } catch (err) {
    res.off('close', onClientClose);
    if (cacheTee) {
      await cacheTee.abort().catch(() => {});
      cacheTee = null;
    }
    if (abortController.signal.aborted) return undefined;
    if (!res.headersSent) {
      return res.status(502).json({
        success: false,
        error: `Failed to stream object from S3 storage: ${err.message}`,
      });
    }
    return res.end();
  }
}

/**
 * Downloads the object from S3/MEGA S4/MinIO via a pre-signed GET URL and verifies its exact SHA-256 checksum.
 */
async function verifyS3ObjectChecksum({ s3Config, objectKey, expectedSha256 }) {
  const getUrl = createPresignedUrl({
    s3Config,
    method: 'GET',
    objectKey,
    expiresIn: 300,
  });

  const response = await fetch(getUrl);
  if (!response.ok) {
    const err = new Error(
      `Failed to read S3 object for checksum verification (HTTP ${response.status})`
    );
    err.statusCode = response.status === 404 ? 404 : 502;
    throw err;
  }

  const hash = crypto.createHash('sha256');
  let size = 0;

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        hash.update(value);
        size += value.byteLength;
      }
    }
  } else {
    const buf = Buffer.from(await response.arrayBuffer());
    hash.update(buf);
    size = buf.length;
  }

  const actualSha256 = hash.digest('hex');
  const cleanExpected = String(expectedSha256 || '').trim().toLowerCase();

  if (cleanExpected && actualSha256 !== cleanExpected) {
    const err = new Error(
      `S3 checksum mismatch: expected ${cleanExpected}, got ${actualSha256}`
    );
    err.statusCode = 422;
    throw err;
  }

  return {
    actualSha256,
    size,
  };
}

/**
 * Lists objects under an optional S3 prefix using ListObjectsV2 (`list-type=2`).
 * Returns `{ objects: [{ key, size, lastModified }], isTruncated, nextContinuationToken }`.
 */
async function listS3Objects({ s3Config, prefix = '', maxKeys = 1000, continuationToken = null }) {
  const query = {
    'list-type': '2',
    'max-keys': String(Math.min(1000, Math.max(1, Number(maxKeys) || 1000))),
  };
  if (prefix) {
    query.prefix = String(prefix).replace(/^\/+/, '');
  }
  if (continuationToken) {
    query['continuation-token'] = String(continuationToken);
  }
  const response = await signedS3Fetch({
    s3Config,
    method: 'GET',
    objectKey: '',
    query,
  });
  const xml = await response.text();
  if (!response.ok) {
    const err = new Error(`Failed to list S3 objects (HTTP ${response.status})`);
    err.statusCode = 502;
    throw err;
  }
  const objects = [];
  const itemRe = /<Contents>([\s\S]*?)<\/Contents>/gi;
  let m;
  while ((m = itemRe.exec(xml)) !== null) {
    const block = m[1];
    const keyMatch = /<Key>([\s\S]*?)<\/Key>/i.exec(block);
    if (!keyMatch) continue;
    const sizeMatch = /<Size>(\d+)<\/Size>/i.exec(block);
    const lmMatch = /<LastModified>([\s\S]*?)<\/LastModified>/i.exec(block);
    const key = keyMatch[1]
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'");
    objects.push({
      key,
      size: sizeMatch ? Number(sizeMatch[1]) || 0 : 0,
      lastModified: lmMatch ? lmMatch[1].trim() : null,
    });
  }
  const truncMatch = /<IsTruncated>(true|false)<\/IsTruncated>/i.exec(xml);
  const nextMatch = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/i.exec(xml);
  return {
    objects,
    isTruncated: Boolean(truncMatch && truncMatch[1].toLowerCase() === 'true'),
    nextContinuationToken: nextMatch ? nextMatch[1].trim() : null,
  };
}

/**
 * Deletes an object from MEGA S4/S3/MinIO/R2 using a SigV4 pre-signed DELETE URL.
 * Treats HTTP 404 as already deleted so retries stay idempotent.
 */
async function deleteS3Object({ s3Config, objectKey }) {
  if (!objectKey) return;
  const deleteUrl = createPresignedUrl({
    s3Config,
    method: 'DELETE',
    objectKey,
    expiresIn: 300,
  });

  const response = await fetch(deleteUrl, { method: 'DELETE' });
  if (response.ok || response.status === 404) {
    return;
  }
  const err = new Error(
    `Failed to delete S3 object (HTTP ${response.status})`
  );
  err.statusCode = 502;
  throw err;
}

/**
 * MEGA S4 rate-safe bulk S3 deletion: chunks `objectKeys` into batches of `<= 100`
 * and executes deletes with bounded concurrency (`<= 4`) so large Trash empties,
 * account deletions, and orphan sweeps never trigger `SlowDown` throttling.
 */
async function deleteS3ObjectsBatch({
  s3Config,
  objectKeys = [],
  batchSize = 100,
  concurrency = 4,
  deleteFn = null,
}) {
  const uniqueKeys = Array.from(
    new Set(
      (objectKeys || [])
        .map((k) => String(k || '').trim())
        .filter(Boolean)
    )
  );
  if (uniqueKeys.length === 0) {
    return { deletedCount: 0, failedKeys: [], batches: 0 };
  }
  const safeBatchSize = Math.min(100, Math.max(1, Math.floor(Number(batchSize) || 100)));
  const safeConcurrency = Math.min(4, Math.max(1, Math.floor(Number(concurrency) || 4)));
  const execDelete =
    typeof deleteFn === 'function'
      ? deleteFn
      : (key) => deleteS3Object({ s3Config, objectKey: key });

  let deletedCount = 0;
  const failedKeys = [];
  let batches = 0;

  for (let i = 0; i < uniqueKeys.length; i += safeBatchSize) {
    const chunk = uniqueKeys.slice(i, i + safeBatchSize);
    batches += 1;
    let cursor = 0;
    const workers = Array.from({ length: Math.min(safeConcurrency, chunk.length) }, async () => {
      while (cursor < chunk.length) {
        const idx = cursor;
        cursor += 1;
        const key = chunk[idx];
        try {
          await execDelete(key);
          deletedCount += 1;
        } catch {
          failedKeys.push(key);
        }
      }
    });
    await Promise.all(workers);
  }

  return { deletedCount, failedKeys, batches };
}

/**
 * Initiates an S3 Multipart Upload (`POST /{key}?uploads`) and returns `{ uploadId, key }`.
 */
async function createMultipartUpload({
  s3Config,
  key,
  objectKey,
  contentType = 'application/octet-stream',
}) {
  const targetKey = String(key || objectKey || '').replace(/^\/+/, '');
  if (!targetKey) {
    const err = new Error('S3 object key is required for CreateMultipartUpload');
    err.statusCode = 400;
    throw err;
  }
  const initRes = await signedS3Fetch({
    s3Config,
    method: 'POST',
    objectKey: targetKey,
    query: { uploads: '' },
    headers: { 'Content-Type': contentType || 'application/octet-stream' },
  });
  if (!initRes.ok) {
    const errText = await initRes.text().catch(() => '');
    const err = new Error(
      `S3 CreateMultipartUpload failed (HTTP ${initRes.status})${errText ? `: ${errText.slice(0, 180)}` : ''}`
    );
    err.statusCode = 502;
    throw err;
  }
  const initXml = await initRes.text();
  const uploadIdMatch = initXml.match(/<UploadId>([^<]+)<\/UploadId>/);
  if (!uploadIdMatch || !uploadIdMatch[1]) {
    const err = new Error('S3 CreateMultipartUpload response missing UploadId');
    err.statusCode = 502;
    throw err;
  }
  return {
    uploadId: uploadIdMatch[1].trim(),
    key: targetKey,
  };
}

/**
 * Generates a pre-signed `PUT` URL for a single S3 Multipart UploadPart (`?partNumber=N&uploadId=...`).
 */
function presignUploadPart({
  s3Config,
  key,
  objectKey,
  uploadId,
  partNumber,
  expiresIn = 900,
}) {
  const targetKey = String(key || objectKey || '').replace(/^\/+/, '');
  const cleanPart = Math.floor(Number(partNumber));
  if (!targetKey || !uploadId || !Number.isFinite(cleanPart) || cleanPart < 1 || cleanPart > 10000) {
    const err = new Error('Valid key, uploadId, and partNumber (1..10000) are required.');
    err.statusCode = 400;
    throw err;
  }
  return createPresignedUrl({
    s3Config,
    method: 'PUT',
    objectKey: targetKey,
    expiresIn,
    query: {
      partNumber: String(cleanPart),
      uploadId: String(uploadId),
    },
  });
}

/**
 * Finalizes an S3 Multipart Upload (`POST /{key}?uploadId=...`) with parts sorted ascending by PartNumber.
 */
async function completeMultipartUpload({
  s3Config,
  key,
  objectKey,
  uploadId,
  parts = [],
}) {
  const targetKey = String(key || objectKey || '').replace(/^\/+/, '');
  if (!targetKey || !uploadId || !Array.isArray(parts) || parts.length === 0) {
    const err = new Error('Valid key, uploadId, and non-empty parts array are required.');
    err.statusCode = 400;
    throw err;
  }
  const sortedParts = parts
    .map((p) => {
      const num = Math.floor(Number(p.partNumber ?? p.PartNumber));
      const rawEtag = String(p.etag ?? p.ETag ?? '').trim();
      const quotedEtag =
        rawEtag && !(rawEtag.startsWith('"') && rawEtag.endsWith('"'))
          ? `"${rawEtag.replace(/^"+|"+$/g, '')}"`
          : rawEtag;
      return { partNumber: num, etag: quotedEtag };
    })
    .filter((p) => Number.isFinite(p.partNumber) && p.partNumber >= 1 && p.etag)
    .sort((a, b) => a.partNumber - b.partNumber);

  if (sortedParts.length === 0) {
    const err = new Error('No valid multipart parts provided.');
    err.statusCode = 400;
    throw err;
  }

  const completeXml =
    `<CompleteMultipartUpload>` +
    sortedParts
      .map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${escapeXml(p.etag)}</ETag></Part>`)
      .join('') +
    `</CompleteMultipartUpload>`;

  const completeRes = await signedS3Fetch({
    s3Config,
    method: 'POST',
    objectKey: targetKey,
    query: { uploadId: String(uploadId) },
    headers: {
      'Content-Type': 'application/xml',
      'Content-Length': String(Buffer.byteLength(completeXml, 'utf8')),
    },
    body: Buffer.from(completeXml, 'utf8'),
  });
  if (!completeRes.ok) {
    const errText = await completeRes.text().catch(() => '');
    const err = new Error(
      `S3 CompleteMultipartUpload failed (HTTP ${completeRes.status})${errText ? `: ${errText.slice(0, 180)}` : ''}`
    );
    err.statusCode = 502;
    throw err;
  }
  const completeBody = await completeRes.text().catch(() => '');
  const etagMatch = completeBody.match(/<ETag>([^<]+)<\/ETag>/);
  return {
    key: targetKey,
    etag: (etagMatch && etagMatch[1]) || completeRes.headers.get('etag') || null,
    parts: sortedParts.length,
  };
}

/**
 * Aborts an in-progress S3 Multipart Upload (`DELETE /{key}?uploadId=...`).
 */
async function abortMultipartUpload({
  s3Config,
  key,
  objectKey,
  uploadId,
}) {
  const targetKey = String(key || objectKey || '').replace(/^\/+/, '');
  if (!targetKey || !uploadId) {
    const err = new Error('Valid key and uploadId are required to abort multipart upload.');
    err.statusCode = 400;
    throw err;
  }
  const abortRes = await signedS3Fetch({
    s3Config,
    method: 'DELETE',
    objectKey: targetKey,
    query: { uploadId: String(uploadId) },
  });
  if (!abortRes.ok && abortRes.status !== 404) {
    const errText = await abortRes.text().catch(() => '');
    const err = new Error(
      `S3 AbortMultipartUpload failed (HTTP ${abortRes.status})${errText ? `: ${errText.slice(0, 180)}` : ''}`
    );
    err.statusCode = 502;
    throw err;
  }
  return {
    aborted: true,
    key: targetKey,
    uploadId: String(uploadId),
  };
}

let s3RuntimeGeneration = 1;

function resetS3RuntimeState() {
  s3RuntimeGeneration += 1;
  return s3RuntimeGeneration;
}

/**
 * Runs a live HeadBucket request against the provided (active or unsaved draft) S3 config
 * and returns latency in ms or the exact S3 error message.
 */
async function testS3Connection(s3Config, { timeoutMs = 10000 } = {}) {
  if (!isS3Configured(s3Config)) {
    return {
      ok: false,
      status: 0,
      latencyMs: 0,
      endpoint: (s3Config && s3Config.endpoint) || '',
      bucket: (s3Config && s3Config.bucket) || '',
      region: (s3Config && s3Config.region) || 'us-east-1',
      error: 'S3 is not configured (bucket, accessKeyId, and secretAccessKey are required).',
    };
  }

  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await signedS3Fetch({
      s3Config,
      method: 'HEAD',
      objectKey: '',
      signal: controller.signal,
    });
    const latencyMs = Date.now() - startedAt;
    if (res.ok) {
      return {
        ok: true,
        status: res.status,
        latencyMs,
        endpoint: s3Config.endpoint || `https://s3.${s3Config.region || 'us-east-1'}.amazonaws.com`,
        bucket: s3Config.bucket,
        region: s3Config.region || 'us-east-1',
        error: null,
      };
    }
    const bodySnippet = await res.text().catch(() => '');
    return {
      ok: false,
      status: res.status,
      latencyMs,
      endpoint: s3Config.endpoint || `https://s3.${s3Config.region || 'us-east-1'}.amazonaws.com`,
      bucket: s3Config.bucket,
      region: s3Config.region || 'us-east-1',
      error: `HeadBucket failed (HTTP ${res.status})${bodySnippet ? `: ${bodySnippet.slice(0, 180)}` : ''}`,
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const msg =
      err && err.name === 'AbortError'
        ? `HeadBucket timed out after ${timeoutMs} ms`
        : (err && err.message) || 'S3 connection failed';
    return {
      ok: false,
      status: 0,
      latencyMs,
      endpoint: s3Config.endpoint || '',
      bucket: s3Config.bucket || '',
      region: s3Config.region || 'us-east-1',
      error: msg,
    };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  isS3Configured,
  isPrimaryS3Backend,
  getS3HttpAgents,
  destroyS3HttpAgents,
  resetS3RuntimeState,
  testS3Connection,
  stripNonBmpChars,
  buildS3ObjectKey,
  buildS3ProxyKey,
  createPresignedUrl,
  createMultipartUpload,
  presignUploadPart,
  completeMultipartUpload,
  abortMultipartUpload,
  signedS3Fetch,
  putS3Buffer,
  uploadFileToS3,
  headS3Object,
  downloadS3ObjectToFile,
  fetchS3ObjectBuffer,
  streamS3ObjectToResponse,
  verifyS3ObjectChecksum,
  listS3Objects,
  deleteS3Object,
  deleteS3ObjectsBatch,
};
