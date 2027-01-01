/**
 * SERVER GALLERY BROWSING & ORIGINAL DOWNLOAD CONTROLLER
 *
 * Where this belongs: `src/controllers/photoController.js`.
 * Called by: `src/routes/photoRoutes.js` (all protected by `authMiddleware`):
 *   - `listPhotos`         (`GET /api/photos` — returns sorted timeline list w/ year, mediaType, prefix filters & gzip)
 *   - `streamPreview`      (`GET /api/photo/:hash/preview` — fast compressed JPEG preview for grid browsing)
 *   - `streamVideoProxy`   (`GET /api/photo/:hash/video-proxy` — lightweight MP4 video playback w/ Range seek)
 *   - `setProtectOriginal` (`POST /api/photo/:hash/protect-original` — marks restored originals safe from auto re-compression)
 *   - `deletePhoto`        (`DELETE /api/photo/:hash` — deletes master + server proxies from storage and HashIndex)
 *   - `deletePhotosBatch`  (`POST /api/photos/delete` / `DELETE /api/photos` — batch delete from storage and HashIndex)
 *   - `downloadMaster`     (`GET /api/photo/:hash` — full-resolution original via S3 302 redirect or Express `sendFile` HTTP 206 Ranges)
 * Calls: `req.userContext.hashIndex` (`models/hashIndexModel.js`) and `services/s3Service.js`.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { promisify } = require('util');
const {
  isS3Configured,
  createPresignedUrl,
  headS3Object,
  deleteS3Object,
  fetchS3ObjectBuffer,
  putS3Buffer,
  uploadFileToS3,
  streamS3ObjectToResponse,
} = require('../services/s3Service');
const {
  canUseHomeNode,
  isHomeNodeConfigured,
  checkHomeNodeHealth,
  normalizeHomeNodePath,
  buildDeviceProxyPath,
  buildHomeNodeCandidatePaths,
  probeHomeNodeFile,
  putStreamToHomeNode,
  streamFromHomeNode,
  fetchBufferFromHomeNode,
  downloadHomeNodeToFile,
  createHomeNodeReadStream,
  deleteFromHomeNode,
} = require('../services/homeNodeService');
const {
  isVideoFilename,
  isDngFilename,
  isNonBrowserImageFilename,
  generateGridThumbnail,
  generateBrowserSafePreview,
  generateDeviceProxyToTempFile,
} = require('../services/proxyService');
const { buildMemories } = require('../services/memoryService');
const { buildCleanupSuggestions } = require('../services/mediaAnalysisService');
const {
  streamZipToResponse,
  createDiskReadStream,
  createHttpReadStream,
} = require('../services/zipStreamService');

const MAX_BATCH_DELETE_COUNT = 500;
const MAX_BATCH_PROTECT_COUNT = 1000;
const MAX_ZIP_ITEMS = 250;
const TRASH_RETENTION_DAYS = 30;
const TRASH_RETENTION_MS = TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const STREAM_HIGH_WATER_MARK = 512 * 1024; // 512 KB read chunks for fast LAN/WAN/NAS original restores

const MEDIA_MIME_BY_EXT = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.dng': 'image/x-adobe-dng',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.3gp': 'video/3gpp',
  '.avi': 'video/x-msvideo',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
};

function inferMediaContentType(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return MEDIA_MIME_BY_EXT[ext] || 'application/octet-stream';
}

function parseSingleByteRange(rangeHeader, fileSize) {
  if (!rangeHeader || typeof rangeHeader !== 'string') return null;
  const trimmed = rangeHeader.trim();
  if (!/^bytes=/i.test(trimmed)) return null;
  const spec = trimmed.slice(6).trim();
  // Multiple ranges (comma-separated) aren't used by our clients; treat as invalid/ignore
  if (!spec || spec.includes(',')) return null;
  const dashIdx = spec.indexOf('-');
  if (dashIdx < 0) return { invalid: true };
  const startStr = spec.slice(0, dashIdx).trim();
  const endStr = spec.slice(dashIdx + 1).trim();

  if (fileSize <= 0) return { invalid: true };

  if (startStr === '') {
    // Suffix range: bytes=-N
    const suffixLen = Number(endStr);
    if (!Number.isInteger(suffixLen) || suffixLen <= 0) return { invalid: true };
    const start = Math.max(0, fileSize - suffixLen);
    return { start, end: fileSize - 1 };
  }

  const start = Number(startStr);
  if (!Number.isInteger(start) || start < 0 || start >= fileSize) {
    return { invalid: true };
  }

  if (endStr === '') {
    return { start, end: fileSize - 1 };
  }

  const rawEnd = Number(endStr);
  if (!Number.isInteger(rawEnd) || rawEnd < start) {
    return { invalid: true };
  }
  const end = Math.min(fileSize - 1, rawEnd);
  return { start, end };
}

const MONTH_KEYWORDS = [
  ['january', 'jan'],
  ['february', 'feb'],
  ['march', 'mar'],
  ['april', 'apr'],
  ['may'],
  ['june', 'jun'],
  ['july', 'jul'],
  ['august', 'aug'],
  ['september', 'sept', 'sep'],
  ['october', 'oct'],
  ['november', 'nov'],
  ['december', 'dec'],
];

function matchesSmartSearchQuery(item, rawQuery) {
  const q = String(rawQuery || '').trim().toLowerCase();
  if (!q) return true;
  const tokens = q.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;

  const isVid = isVideoFilename(item.originalName || item.savedPath || '');
  const dateStr = String(item.photoDate || (item.takenAt || '').slice(0, 10) || (item.uploadedAt || '').slice(0, 10));
  const monthNum = /^\d{4}-(\d{2})/.test(dateStr) ? Number(dateStr.slice(5, 7)) : 0;
  const monthNames = monthNum >= 1 && monthNum <= 12 ? MONTH_KEYWORDS[monthNum - 1] : [];

  const haystack = [
    item.originalName || '',
    item.photoDate || '',
    item.takenAt || '',
    item.savedPath || '',
    item.cameraModel || '',
    item.locationLabel || '',
    typeof item.gpsLat === 'number' && typeof item.gpsLng === 'number'
      ? `${item.gpsLat.toFixed(2)},${item.gpsLng.toFixed(2)} gps location map`
      : '',
    ...monthNames,
    isVid ? 'video videos movie clip' : 'photo photos image picture',
    item.isFavorite ? 'favorite favorites fav starred heart' : '',
    item.keepOriginalOnDevice ? 'protected restored original' : '',
  ]
    .join(' ')
    .toLowerCase();

  return tokens.every((tok) => haystack.includes(tok));
}

const gzipAsync = promisify(zlib.gzip);

async function fileExistsAsync(filePath) {
  try {
    await fsp.access(filePath, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function acceptsGzip(req) {
  return /\bgzip\b/i.test(String((req.headers && req.headers['accept-encoding']) || ''));
}

async function sendJsonOptimized(req, res, payload) {
  const jsonStr = JSON.stringify(payload);
  if (jsonStr.length >= 1024 && acceptsGzip(req)) {
    const gz = await gzipAsync(Buffer.from(jsonStr, 'utf8'));
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('Content-Length', String(gz.length));
    return res.end(gz);
  }
  return res.type('application/json').send(jsonStr);
}

/**
 * Formats an RFC 6266 `Content-Disposition` header with both a safe ASCII fallback
 * `filename="..."` (stripping quotes, control characters, and path separators) and a
 * UTF-8 percent-encoded `filename*=UTF-8''...` parameter for international/emoji filenames.
 */
function formatContentDisposition(dispositionType, rawFilename) {
  const type = dispositionType === 'attachment' ? 'attachment' : 'inline';
  const cleaned = String(rawFilename || 'media.bin')
    .replace(/[\r\n\0-\x1f\x7f]/g, '')
    .replace(/[\\/]+/g, '_')
    .trim() || 'media.bin';
  const asciiFallback =
    cleaned
      .replace(/[^\x20-\x7e]/g, '_')
      .replace(/["\\;]/g, '_')
      .replace(/^_+$|^\.+$/g, '') || 'media.bin';
  const encodedUtf8 = encodeURIComponent(cleaned).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `${type}; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`;
}

/**
 * High-throughput direct file streamer for full-resolution original downloads (`GET /api/photo/:hash`).
 * Uses 512 KB `fs.createReadStream` chunks (8x larger than Express `sendFile`'s 64 KB default),
 * reuses the already-fetched `stat` (zero duplicate `stat` syscalls), enables `TCP_NODELAY`,
 * and serves full RFC 7233 HTTP 206 `Range` segments + `ETag` 304 + `HEAD`.
 */
async function streamImmutableFileFast(
  req,
  res,
  filePath,
  {
    stat = null,
    variant = null,
    masterHash = null,
    contentType = null,
    contentDisposition = null,
    cacheControl = 'private, max-age=31536000, immutable',
    extraHeaders = null,
  } = {}
) {
  const absPath = path.resolve(filePath);
  let fileStat = stat;
  if (!fileStat) {
    try {
      fileStat = await fsp.stat(absPath);
    } catch (err) {
      const isNotFound = err && err.code === 'ENOENT';
      return res.status(isNotFound ? 404 : 500).json({
        success: false,
        error: isNotFound ? 'Photo file not found on disk' : err.message,
      });
    }
  }

  if (req.socket && typeof req.socket.setNoDelay === 'function') {
    req.socket.setNoDelay(true);
  }

  const totalSize = Number(fileStat.size) || 0;
  const mtimeMs = Math.trunc(Number(fileStat.mtimeMs) || 0);
  const etag = `W/"${totalSize.toString(16)}-${mtimeMs.toString(16)}"`;
  const lastModified = new Date(fileStat.mtimeMs || Date.now()).toUTCString();

  res.setHeader('Accept-Ranges', 'bytes');
  if (cacheControl) res.setHeader('Cache-Control', cacheControl);
  res.setHeader('ETag', etag);
  res.setHeader('Last-Modified', lastModified);
  res.setHeader('Content-Type', contentType || inferMediaContentType(absPath));
  if (variant) res.setHeader('X-Photo-Variant', variant);
  if (masterHash) res.setHeader('X-Master-Sha256', masterHash);
  if (contentDisposition) res.setHeader('Content-Disposition', contentDisposition);
  if (extraHeaders && typeof extraHeaders === 'object') {
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (v !== undefined && v !== null) res.setHeader(k, String(v));
    }
  }

  const ifNoneMatch = String((req.headers && req.headers['if-none-match']) || '').trim();
  if (
    ifNoneMatch &&
    !req.headers.range &&
    (ifNoneMatch === etag || ifNoneMatch.split(',').map((s) => s.trim()).includes(etag))
  ) {
    return res.status(304).end();
  }

  let statusCode = 200;
  let start = 0;
  let end = totalSize > 0 ? totalSize - 1 : 0;

  if (req.headers && req.headers.range) {
    const parsed = parseSingleByteRange(req.headers.range, totalSize);
    if (parsed && parsed.invalid) {
      res.setHeader('Content-Range', `bytes */${totalSize}`);
      return res.status(416).end();
    }
    if (parsed) {
      statusCode = 206;
      start = parsed.start;
      end = parsed.end;
      res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
    }
  }

  const chunkLength = totalSize === 0 ? 0 : end - start + 1;
  res.setHeader('Content-Length', String(chunkLength));
  res.status(statusCode);

  if (req.method === 'HEAD' || chunkLength === 0) {
    return res.end();
  }

  return new Promise((resolve) => {
    const readStream = fs.createReadStream(absPath, {
      start,
      end,
      highWaterMark: STREAM_HIGH_WATER_MARK,
    });

    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      resolve();
    };

    const cleanup = () => {
      if (!readStream.destroyed) readStream.destroy();
      done();
    };

    res.on('close', cleanup);
    res.on('finish', done);

    readStream.on('error', (err) => {
      res.off('close', cleanup);
      if (!res.headersSent) {
        const isNotFound = err && err.code === 'ENOENT';
        res.status(isNotFound ? 404 : 500).json({
          success: false,
          error: isNotFound ? 'Photo file not found on disk' : err.message,
        });
      } else if (!res.writableEnded) {
        res.destroy(err);
      }
      done();
    });

    readStream.pipe(res);
  });
}

function sendSmallCachedBufferFast(
  req,
  res,
  {
    buffer,
    mtimeMs = Date.now(),
    contentType,
    variant = null,
    masterHash = null,
    cacheStatus = null,
    varyAccept = false,
  }
) {
  if (req.socket && typeof req.socket.setNoDelay === 'function') {
    req.socket.setNoDelay(true);
  }
  const size = buffer.length;
  const mtimeInt = Math.trunc(Number(mtimeMs) || Date.now());
  const etag = masterHash
    ? `W/"t-${String(masterHash).slice(0, 16)}-${variant || 'img'}-${size.toString(16)}"`
    : `W/"t-${size.toString(16)}-${mtimeInt.toString(16)}"`;
  res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
  res.setHeader('ETag', etag);
  res.setHeader('Last-Modified', new Date(mtimeInt).toUTCString());
  res.setHeader('Content-Type', contentType || 'image/jpeg');
  if (varyAccept) res.setHeader('Vary', 'Accept');
  if (variant) res.setHeader('X-Photo-Variant', variant);
  if (masterHash) res.setHeader('X-Master-Sha256', masterHash);
  if (cacheStatus) res.setHeader('X-Thumb-Cache', cacheStatus);

  const ifNoneMatch = String((req.headers && req.headers['if-none-match']) || '').trim();
  if (
    ifNoneMatch &&
    (ifNoneMatch === etag || ifNoneMatch.split(',').map((s) => s.trim()).includes(etag))
  ) {
    return res.status(304).end();
  }

  res.setHeader('Content-Length', String(size));
  res.status(200);
  if (req.method === 'HEAD') return res.end();
  return res.end(buffer);
}

function createPhotoController({ config, ssdBufferService = null, stagingDrainWorker = null }) {
  function getThumbCacheDir(folderName, storageDir) {
    if (config && config.dataDir) {
      const safeFolder = String(folderName || '_root_')
        .trim()
        .replace(/[^a-zA-Z0-9_-]/g, '_') || '_root_';
      return path.join(config.dataDir, 'thumb-cache', safeFolder);
    }
    return path.join(storageDir, '.proxies', 'thumbs');
  }

  async function lookupPhotoFastForPreview(req, res) {
    const { hashIndex } = req.userContext;
    const rawHash = String(req.params.hash || '').trim().toLowerCase();
    if (!rawHash) {
      res.status(404).json({ success: false, error: 'Photo not found' });
      return null;
    }
    const direct = hashIndex.records.get(rawHash);
    if (direct) {
      const masterHash = String(direct.diskHash || direct.hash || rawHash).trim().toLowerCase();
      return { status: 'master', masterHash, record: direct };
    }
    const mappedMaster = hashIndex.proxyToMaster.get(rawHash);
    if (mappedMaster) {
      const rec = hashIndex.records.get(mappedMaster);
      if (rec) {
        return { status: 'proxy', masterHash: mappedMaster, record: rec };
      }
    }
    return lookupPhotoOr404(req, res);
  }

  async function lookupPhotoOr404(req, res, { includeTrashed = true, includeStat = false } = {}) {
    const { hashIndex } = req.userContext;
    const lookupResult = await hashIndex.lookup(req.params.hash, {
      allowStatFastPath: true,
      includeTrashed,
      includeStat,
    });
    if (lookupResult.status === 'missing' || !lookupResult.record) {
      res.status(404).json({
        success: false,
        error: 'Photo not found',
      });
      return null;
    }
    return lookupResult;
  }

  async function serveS3Object(
    req,
    res,
    {
      objectKey,
      variant = null,
      masterHash = null,
      contentType = null,
      contentDisposition = null,
      cacheControl = 'private, max-age=31536000, immutable',
      isDeviceProxy = false,
      storageState = null,
    }
  ) {
    if (!objectKey) return false;

    // SSD Staging Write-Back Buffer + LRU Read Cache resolution order:
    //   1. staging/ hit (X-Cache: STAGING)
    //   2. cache/ LRU hit (X-Cache: HIT, touches last_accessed_at)
    //   3. Garage S3 miss (X-Cache: MISS; Range passes straight through, full 200 GET populates cache/)
    if (ssdBufferService && ssdBufferService.enabled) {
      const staged = await ssdBufferService.findStagingFile(objectKey);
      if (staged) {
        ssdBufferService.acquireReader(objectKey);
        try {
          await streamImmutableFileFast(req, res, staged.path, {
            stat: staged.stat,
            variant,
            masterHash,
            contentType: contentType || inferMediaContentType(objectKey),
            contentDisposition,
            cacheControl,
            extraHeaders: {
              'X-Cache': 'STAGING',
              'X-Storage-State': storageState || 'staged',
            },
          });
        } finally {
          ssdBufferService.releaseReader(objectKey);
        }
        return true;
      }

      const cached = await ssdBufferService.findCacheFile(objectKey);
      if (cached) {
        ssdBufferService.acquireReader(objectKey);
        ssdBufferService.touchCacheEntry(objectKey);
        try {
          await streamImmutableFileFast(req, res, cached.path, {
            stat: cached.stat,
            variant,
            masterHash,
            contentType: contentType || inferMediaContentType(objectKey),
            contentDisposition,
            cacheControl,
            extraHeaders: {
              'X-Cache': 'HIT',
              'X-Storage-State': storageState || 'synced',
            },
          });
        } finally {
          ssdBufferService.releaseReader(objectKey);
        }
        return true;
      }

      if (!isS3Configured(config.s3)) {
        return false;
      }

      await streamS3ObjectToResponse({
        req,
        res,
        s3Config: config.s3,
        objectKey,
        variant,
        masterHash,
        contentType,
        contentDisposition,
        cacheControl,
        ssdBufferService,
        isDeviceProxy,
        storageState: storageState || 'synced',
      });
      return true;
    }

    if (!isS3Configured(config.s3)) {
      return false;
    }
    const rawProxyQuery = String((req.query && req.query.proxy) || '').trim().toLowerCase();
    const rawDownloadQuery = String((req.query && req.query.download) || '').trim().toLowerCase();
    const forceProxy =
      rawProxyQuery === '1' ||
      rawProxyQuery === 'true' ||
      rawDownloadQuery === '1' ||
      rawDownloadQuery === 'true';
    if (config.s3.streamProxy !== false || forceProxy) {
      await streamS3ObjectToResponse({
        req,
        res,
        s3Config: config.s3,
        objectKey,
        variant,
        masterHash,
        contentType,
        contentDisposition,
        cacheControl,
      });
      return true;
    }
    const downloadUrl = createPresignedUrl({
      s3Config: config.s3,
      method: 'GET',
      objectKey,
      expiresIn: 300,
    });
    res.setHeader('Cache-Control', 'no-store');
    res.redirect(302, downloadUrl);
    return true;
  }

  function resolveInsideStorageDir(storageDir, relativePath) {
    if (!relativePath || typeof relativePath !== 'string') return null;
    const root = path.resolve(storageDir);
    const resolved = path.resolve(root, relativePath);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) {
      throw new Error('Unsafe relative path outside storage root');
    }
    return resolved;
  }

  async function unlinkIfExists(filePath) {
    if (!filePath) return;
    try {
      await fsp.unlink(filePath);
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        throw err;
      }
    }
  }

  async function pruneEmptyParentDirs(storageDir, deletedFilePath) {
    const root = path.resolve(storageDir);
    let current = path.dirname(path.resolve(deletedFilePath));
    while (current !== root && current.startsWith(root + path.sep)) {
      if (path.basename(current) === '.proxies') break;
      try {
        await fsp.rmdir(current);
      } catch {
        break;
      }
      current = path.dirname(current);
    }
  }

  async function deleteRecordFiles({ storageDir, folderName = null, callerUserId = null, record }) {
    if (!record) return 0;

    if (record.storageBackend === 'home_node' || record.storageType === 'home_node') {
      if (record.ownerUserId && callerUserId && record.ownerUserId !== callerUserId) {
        const err = new Error('Forbidden: cannot delete another user\'s home node media.');
        err.statusCode = 403;
        throw err;
      }
      const nodePath = normalizeHomeNodePath(folderName, record.nodePath || record.relativePath);
      if (nodePath) {
        await deleteFromHomeNode({ config, nodePath });
      }
    } else if (record.storageType === 's3' || record.storageBackend === 's3') {
      if (record.relativePath) {
        if (stagingDrainWorker) {
          stagingDrainWorker.cancelKey(record.relativePath);
        }
        if (ssdBufferService && ssdBufferService.enabled) {
          await ssdBufferService.removeAllLocalCopies(record.relativePath).catch(() => {});
        }
        const st = record.storageState || 'synced';
        if (isS3Configured(config.s3) && (st === 'synced' || st === 'syncing')) {
          await deleteS3Object({
            s3Config: config.s3,
            objectKey: record.relativePath,
          }).catch((err) => {
            // If file was mid-syncing and not yet in S3, treat best-effort delete safely
            if (st === 'synced') throw err;
          });
        }
      }
    } else if (record.relativePath) {
      const masterFullPath = resolveInsideStorageDir(storageDir, record.relativePath);
      if (masterFullPath) {
        await unlinkIfExists(masterFullPath);
        await pruneEmptyParentDirs(storageDir, masterFullPath);
      }
    }

    if (record.proxyRelativePath) {
      if (record.proxyStorageType === 's3') {
        if (isS3Configured(config.s3)) {
          await deleteS3Object({
            s3Config: config.s3,
            objectKey: record.proxyRelativePath,
          });
        }
      } else {
        const proxyFullPath = resolveInsideStorageDir(storageDir, record.proxyRelativePath);
        await unlinkIfExists(proxyFullPath);
      }
    }
    if (record.videoProxyRelativePath) {
      if (record.videoProxyStorageType === 's3') {
        if (isS3Configured(config.s3)) {
          await deleteS3Object({
            s3Config: config.s3,
            objectKey: record.videoProxyRelativePath,
          });
        }
      } else {
        const videoProxyFullPath = resolveInsideStorageDir(storageDir, record.videoProxyRelativePath);
        await unlinkIfExists(videoProxyFullPath);
      }
    }

    // Delete pre-generated device-proxy mirror if present
    if (record.deviceProxyPath) {
      if (record.deviceProxyBackend === 'home_node') {
        const devNodePath = normalizeHomeNodePath(folderName, record.deviceProxyPath);
        if (devNodePath) {
          await deleteFromHomeNode({ config, nodePath: devNodePath }).catch(() => {});
        }
      } else if (record.deviceProxyBackend === 's3') {
        if (stagingDrainWorker) {
          stagingDrainWorker.cancelKey(record.deviceProxyPath);
        }
        if (ssdBufferService && ssdBufferService.enabled) {
          await ssdBufferService.removeAllLocalCopies(record.deviceProxyPath).catch(() => {});
        }
        const proxySt = record.deviceProxyStorageState || 'synced';
        if (isS3Configured(config.s3) && (proxySt === 'synced' || proxySt === 'syncing')) {
          await deleteS3Object({
            s3Config: config.s3,
            objectKey: record.deviceProxyPath,
          }).catch(() => {});
        }
      } else {
        const devLocalPath = resolveInsideStorageDir(storageDir, record.deviceProxyPath);
        if (devLocalPath) {
          await unlinkIfExists(devLocalPath).catch(() => {});
        }
      }
    }

    // Clean up ALL cached local SSD grid thumbnail variants (360px, resized _<px>, _preview.jpg) for this photo
    const canonicalHash = String(record.diskHash || record.hash || '').trim().toLowerCase();
    if (canonicalHash) {
      const baseDirs = new Set([
        path.join(storageDir, '.proxies', 'thumbs'),
        getThumbCacheDir(folderName, storageDir),
      ]);
      if (config && config.dataDir) {
        const folderGuess = path.relative(config.storageDir || storageDir, storageDir);
        if (folderGuess && !folderGuess.startsWith('..')) {
          baseDirs.add(getThumbCacheDir(folderGuess, storageDir));
        }
        baseDirs.add(getThumbCacheDir('_root_', storageDir));
      }
      const prefixDot = `${canonicalHash}.`;
      const prefixUnderscore = `${canonicalHash}_`;
      for (const dir of baseDirs) {
        let entries = [];
        try {
          entries = await fsp.readdir(dir);
        } catch (err) {
          if (err && err.code === 'ENOENT') continue;
          entries = [];
        }
        for (const entryName of entries) {
          const lower = String(entryName).toLowerCase();
          if (lower.startsWith(prefixDot) || lower.startsWith(prefixUnderscore)) {
            await unlinkIfExists(path.join(dir, entryName)).catch(() => {});
          }
        }
      }
    }

    return (
      (Number(record.size) || 0) +
      (Number(record.proxySize) || 0) +
      (Number(record.videoProxySize) || 0)
    );
  }

  async function purgeFoundRecords({ hashIndex, storageDir, folderName = null, callerUserId = null, foundList }) {
    const keysToRemove = new Set();
    const handledCanonical = new Set();
    const deleted = [];
    const failed = [];
    let freedBytes = 0;

    const queue = Array.from(foundList || []);
    for (let i = 0; i < queue.length; i += 1) {
      const found = queue[i];
      if (!found || !found.record) continue;
      if (handledCanonical.has(found.canonicalHash)) continue;
      handledCanonical.add(found.canonicalHash);
      try {
        const bytes = await deleteRecordFiles({ storageDir, folderName, callerUserId, record: found.record });
        freedBytes += bytes;
        deleted.push(found.canonicalHash);
        for (const k of found.keys) keysToRemove.add(k);

        // Cascade permanent delete to paired Live Photo companion video (or primary photo)
        const pairedHash = found.record.pairedVideoHash || found.record.primaryPhotoHash;
        if (pairedHash && !handledCanonical.has(String(pairedHash).toLowerCase())) {
          const pairedFound = hashIndex.findMasterRecordKeys(pairedHash);
          if (pairedFound && pairedFound.record) {
            queue.push(pairedFound);
          }
        }
      } catch (err) {
        failed.push({ hash: found.canonicalHash, error: err.message || 'Delete failed' });
      }
    }

    if (keysToRemove.size > 0) {
      await hashIndex.removeKeys(Array.from(keysToRemove), { persist: true });
    }

    return { deleted, failed, freedBytes };
  }

  async function purgeHashes({ hashIndex, storageDir, folderName = null, callerUserId = null, hashes, requireTrashed = false }) {
    const foundList = [];
    const missing = [];
    for (const raw of hashes) {
      const norm = String(raw || '').trim().toLowerCase();
      if (!norm) continue;
      const found = hashIndex.findMasterRecordKeys(norm);
      if (!found || !found.record) {
        missing.push(norm);
        continue;
      }
      if (requireTrashed && !found.record.deletedAt) continue;
      foundList.push(found);
    }
    const result = await purgeFoundRecords({ hashIndex, storageDir, folderName, callerUserId, foundList });
    return { ...result, missing };
  }

  const lastTrashPurgeByIndex = new WeakMap();

  async function purgeExpiredTrashIfDue(hashIndex, storageDir, force = false) {
    const now = Date.now();
    const last = lastTrashPurgeByIndex.get(hashIndex) || 0;
    if (!force && now - last < 60 * 60 * 1000) return 0;
    lastTrashPurgeByIndex.set(hashIndex, now);

    const expired = hashIndex.getExpiredTrashRecords(TRASH_RETENTION_MS);
    if (expired.length === 0) return 0;

    const { deleted } = await purgeFoundRecords({ hashIndex, storageDir, foundList: expired });
    return deleted.length;
  }

  const deviceProxyInFlight = new Map();
  const DEVICE_PROXY_ASYNC_VIDEO_THRESHOLD = 25 * 1024 * 1024;
  const DEVICE_PROXY_EXT_BY_MIME = {
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/heic': '.heic',
    'image/heif': '.heif',
    'image/webp': '.webp',
    'image/png': '.png',
    'video/mp4': '.mp4',
    'video/quicktime': '.mov',
  };

  function resolveDeviceProxyBackend(req, record) {
    const mode = String((config && config.storageMode) || 's3').trim().toLowerCase();
    const targetPref = String((config && config.deviceProxyTarget) || 'same_as_original').trim().toLowerCase();
    const origBackend =
      record.storageBackend ||
      (record.storageType === 'home_node' ? 'home_node' : record.storageType === 's3' ? 's3' : 'local');
    const userAllowedHome = canUseHomeNode(req.userContext, config);

    if (targetPref === 'home_node' && userAllowedHome && isHomeNodeConfigured(config)) {
      return 'home_node';
    }
    if (origBackend === 'home_node') {
      return 'home_node';
    }
    if (origBackend === 's3') {
      return 's3';
    }
    if ((mode === 'home_node' || mode === 'hybrid') && userAllowedHome && isHomeNodeConfigured(config)) {
      return 'home_node';
    }
    if (isS3Configured(config.s3)) {
      return 's3';
    }
    return 'local';
  }

  async function downloadOriginalToTempFile(record, userFolder, storageDir, destPath) {
    const origBackend =
      record.storageBackend ||
      (record.storageType === 'home_node' ? 'home_node' : record.storageType === 's3' ? 's3' : 'local');

    if (origBackend === 'home_node') {
      const candidates = buildHomeNodeCandidatePaths(userFolder, record);
      let lastErr = null;
      for (const candidate of candidates) {
        try {
          await downloadHomeNodeToFile({ config, nodePath: candidate, destPath });
          return destPath;
        } catch (err) {
          lastErr = err;
        }
      }
      throw lastErr || new Error('Original file not found on home storage node.');
    }

    if (origBackend === 's3') {
      if (ssdBufferService && ssdBufferService.enabled && record.relativePath) {
        const localHit =
          (await ssdBufferService.findStagingFile(record.relativePath)) ||
          (await ssdBufferService.findCacheFile(record.relativePath));
        if (localHit) {
          await fsp.copyFile(localHit.path, destPath);
          return destPath;
        }
      }
      if (!isS3Configured(config.s3)) {
        const err = new Error('S3 is not configured on this server.');
        err.statusCode = 503;
        throw err;
      }
      const buf = await fetchS3ObjectBuffer({
        s3Config: config.s3,
        objectKey: record.relativePath,
        maxBytes: 256 * 1024 * 1024,
      });
      await fsp.writeFile(destPath, buf);
      return destPath;
    }

    const localFull = resolveInsideStorageDir(storageDir, record.relativePath);
    if (!localFull || !(await fileExistsAsync(localFull))) {
      const err = new Error('Original file not found on disk.');
      err.statusCode = 404;
      throw err;
    }
    await fsp.copyFile(localFull, destPath);
    return destPath;
  }

  async function storeDeviceProxyFile({
    backend,
    deviceProxyPath,
    userFolder,
    storageDir,
    filePath,
    size,
    mimeType,
  }) {
    if (backend === 'home_node') {
      const rs = fs.createReadStream(filePath);
      await putStreamToHomeNode({
        config,
        nodePath: deviceProxyPath,
        userFolder,
        readableStream: rs,
        contentLength: size,
        contentType: mimeType,
      });
      return;
    }
    if (backend === 's3') {
      if (ssdBufferService && ssdBufferService.enabled) {
        await ssdBufferService.ingestFileToStaging({
          s3Key: deviceProxyPath,
          sourceFilePath: filePath,
        });
        return { staged: true };
      }
      await uploadFileToS3({
        s3Config: config.s3,
        objectKey: deviceProxyPath,
        filePath,
        contentType: mimeType,
      });
      return { staged: false };
    }
    const localDest = resolveInsideStorageDir(storageDir, deviceProxyPath);
    if (!localDest) {
      throw new Error('Invalid local device-proxy path.');
    }
    await fsp.mkdir(path.dirname(localDest), { recursive: true });
    const tmpDest = `${localDest}.${process.pid}.${Date.now()}.tmp`;
    await fsp.copyFile(filePath, tmpDest);
    await fsp.rename(tmpDest, localDest);
  }

  const STATIC_MOTION_PROXY_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/heic', 'image/webp']);

  async function generateAndStoreDeviceProxy({ req, record, masterHash, backend }) {
    const { hashIndex, storageDir, folderName } = req.userContext;
    const userFolder = folderName || '';
    const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'photohub-devproxy-src-'));
    const origExt = path.extname(record.originalName || record.relativePath || '') || '.bin';
    const srcTemp = path.join(workDir, `orig${origExt}`);
    let genResult = null;
    try {
      await downloadOriginalToTempFile(record, userFolder, storageDir, srcTemp);
      // Tier 1: Live Photos & Motion Photos ALWAYS generate a static still proxy (never a video proxy)
      const forceStaticStill = Boolean(record.isLivePhoto || record.pairedVideoHash || record.isMotionPhoto);
      genResult = await generateDeviceProxyToTempFile({
        sourcePath: srcTemp,
        originalName: record.originalName || record.relativePath || '',
        masterHash,
        isVideo: forceStaticStill ? false : null,
      });
      const deviceProxyPath = buildDeviceProxyPath(userFolder, masterHash, genResult.ext);
      const proxyBuffer = await fsp.readFile(genResult.filePath);
      const storeRes = await storeDeviceProxyFile({
        backend,
        deviceProxyPath,
        userFolder,
        storageDir,
        filePath: genResult.filePath,
        size: genResult.size,
        mimeType: genResult.mimeType,
      });
      const isStaged = Boolean(storeRes && storeRes.staged);
      const nowIso = new Date().toISOString();
      await hashIndex.setDeviceProxy(masterHash, {
        deviceProxyPath,
        deviceProxySize: genResult.size,
        deviceProxyMime: genResult.mimeType,
        deviceProxyBackend: backend,
        deviceProxyStorageState: isStaged ? 'staged' : 'synced',
        deviceProxyStagingPath: isStaged ? deviceProxyPath : null,
        deviceProxySyncAttempts: 0,
        deviceProxySyncNextRetryAt: null,
        deviceProxySyncLastError: null,
        deviceProxySyncedAt: isStaged ? null : nowIso,
      });
      if (isStaged && stagingDrainWorker) {
        stagingDrainWorker.nudge();
      }
      return {
        deviceProxyPath,
        deviceProxySize: genResult.size,
        deviceProxyMime: genResult.mimeType,
        deviceProxyBackend: backend,
        buffer: proxyBuffer,
      };
    } finally {
      if (genResult && typeof genResult.cleanup === 'function') {
        await genResult.cleanup();
      }
      await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  return {
    async uploadDeviceProxy(req, res) {
      try {
        const lookupResult = await lookupPhotoOr404(req, res, { includeTrashed: false });
        if (!lookupResult) return undefined;

        const { hashIndex, storageDir, folderName } = req.userContext;
        const userFolder = folderName || '';
        const record = lookupResult.record;
        const masterHash = lookupResult.masterHash;
        const callerUserId =
          req.userContext.sub || req.userContext.email || req.userContext.folderName || null;
        if (record.ownerUserId && callerUserId && record.ownerUserId !== callerUserId) {
          return res.status(403).json({
            success: false,
            error: 'Forbidden: you do not own this photo.',
          });
        }

        // Tier 1: paired_video companions never receive a device proxy
        if (record.assetRole === 'paired_video') {
          return res.status(400).json({
            success: false,
            code: 'PAIRED_VIDEO_PROXY_NOT_ALLOWED',
            error: 'Device proxies are only stored for primary Live Photo stills under Tier 1.',
          });
        }

        const rawContentType = String(req.headers['content-type'] || '')
          .split(';')[0]
          .trim()
          .toLowerCase();
        const fileNameHint = String(req.headers['x-file-name'] || '').trim();
        const inferredMime = rawContentType && rawContentType !== 'application/octet-stream'
          ? rawContentType
          : inferMediaContentType(fileNameHint || record.originalName || '');
        if (!inferredMime.startsWith('image/') && !inferredMime.startsWith('video/')) {
          return res.status(400).json({
            success: false,
            error: 'Device proxy Content-Type must be a valid image/* or video/* MIME type.',
          });
        }

        // Tier 1: Live Photos & Motion Photos MUST use a static image proxy (never video/*)
        const isLiveOrMotion = Boolean(record.isLivePhoto || record.pairedVideoHash || record.isMotionPhoto);
        if (isLiveOrMotion && !STATIC_MOTION_PROXY_MIMES.has(inferredMime)) {
          return res.status(400).json({
            success: false,
            code: 'STATIC_PROXY_REQUIRED_FOR_MOTION',
            error: 'Live Photos and Motion Photos require a static image device proxy (image/jpeg, image/heic, or image/webp) under Tier 1.',
          });
        }

        const maxBytes = Number((config && config.deviceProxyMaxBytes) || 50 * 1024 * 1024);
        const contentLengthHeader = Number(req.headers['content-length'] || 0);
        if (Number.isFinite(contentLengthHeader) && contentLengthHeader > maxBytes) {
          return res.status(413).json({
            success: false,
            error: `Device proxy exceeds maximum allowed size (${Math.round(maxBytes / (1024 * 1024))} MB).`,
          });
        }
        if (req.headers['content-length'] !== undefined && contentLengthHeader === 0) {
          return res.status(400).json({
            success: false,
            error: 'Device proxy payload cannot be empty.',
          });
        }

        let targetBackend = resolveDeviceProxyBackend(req, record);
        const fallbackToS3 = !config || config.hybridFallbackToS3 !== false;

        if (targetBackend === 'home_node') {
          const health = await checkHomeNodeHealth(config);
          if (!health.online) {
            if (fallbackToS3 && isS3Configured(config.s3)) {
              targetBackend = 's3';
            } else {
              return res.status(503).json({
                success: false,
                code: 'HOME_NODE_OFFLINE',
                error: 'Home storage node is offline and S3 fallback is disabled.',
              });
            }
          }
        } else if (targetBackend === 's3' && !isS3Configured(config.s3)) {
          return res.status(503).json({
            success: false,
            error: 'S3 storage is not configured.',
          });
        }

        const ext =
          DEVICE_PROXY_EXT_BY_MIME[inferredMime] ||
          (inferredMime.startsWith('video/') ? '.mp4' : '.jpg');
        const deviceProxyPath = buildDeviceProxyPath(userFolder, masterHash, ext);

        let bytesWritten = 0;
        let deviceProxyStaged = false;
        if (targetBackend === 'home_node') {
          try {
            const putRes = await putStreamToHomeNode({
              config,
              nodePath: deviceProxyPath,
              userFolder,
              readableStream: req,
              contentLength: contentLengthHeader > 0 ? contentLengthHeader : null,
              contentType: inferredMime,
              maxBytes,
            });
            bytesWritten = putRes.size;
          } catch (putErr) {
            if (putErr && putErr.statusCode === 413) {
              return res.status(413).json({ success: false, error: putErr.message });
            }
            return res.status(503).json({
              success: false,
              code: 'HOME_NODE_OFFLINE',
              error: putErr.message || 'Home storage node upload failed.',
            });
          }
          if (bytesWritten <= 0) {
            await deleteFromHomeNode({ config, nodePath: deviceProxyPath }).catch(() => {});
            return res.status(400).json({
              success: false,
              error: 'Device proxy payload cannot be empty.',
            });
          }
        } else if (targetBackend === 's3' && ssdBufferService && ssdBufferService.enabled) {
          const staged = await ssdBufferService.writeStreamToStaging({
            s3Key: deviceProxyPath,
            readableStream: req,
            expectedSize: contentLengthHeader > 0 ? contentLengthHeader : 0,
            maxBytes,
          });
          bytesWritten = staged.size;
          if (bytesWritten <= 0) {
            await ssdBufferService.removeAllLocalCopies(deviceProxyPath).catch(() => {});
            return res.status(400).json({
              success: false,
              error: 'Device proxy payload cannot be empty.',
            });
          }
          deviceProxyStaged = true;
        } else {
          // Buffer up to maxBytes into a temp file (for direct S3 or standalone local mode)
          const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'photohub-devproxy-put-'));
          const tmpFile = path.join(workDir, `proxy${ext}`);
          try {
            await new Promise((resolve, reject) => {
              let total = 0;
              const ws = fs.createWriteStream(tmpFile);
              req.on('data', (chunk) => {
                total += chunk.length;
                if (total > maxBytes) {
                  const err = new Error('Device proxy exceeds maximum allowed size.');
                  err.statusCode = 413;
                  ws.destroy(err);
                  req.destroy(err);
                  reject(err);
                }
              });
              req.on('error', (err) => {
                ws.destroy(err);
                reject(err);
              });
              ws.on('error', reject);
              ws.on('finish', () => {
                bytesWritten = total;
                resolve();
              });
              req.pipe(ws);
            });
            if (bytesWritten <= 0) {
              return res.status(400).json({
                success: false,
                error: 'Device proxy payload cannot be empty.',
              });
            }
            await storeDeviceProxyFile({
              backend: targetBackend,
              deviceProxyPath,
              userFolder,
              storageDir,
              filePath: tmpFile,
              size: bytesWritten,
              mimeType: inferredMime,
            });
          } finally {
            await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
          }
        }

        const nowIso = new Date().toISOString();
        await hashIndex.setDeviceProxy(masterHash, {
          deviceProxyPath,
          deviceProxySize: bytesWritten,
          deviceProxyMime: inferredMime,
          deviceProxyBackend: targetBackend,
          deviceProxyStorageState: deviceProxyStaged ? 'staged' : 'synced',
          deviceProxyStagingPath: deviceProxyStaged ? deviceProxyPath : null,
          deviceProxySyncAttempts: 0,
          deviceProxySyncNextRetryAt: null,
          deviceProxySyncLastError: null,
          deviceProxySyncedAt: deviceProxyStaged ? null : nowIso,
        });
        if (deviceProxyStaged && stagingDrainWorker) {
          stagingDrainWorker.nudge();
        }

        return res.status(200).json({
          success: true,
          hash: masterHash,
          hasDeviceProxy: true,
          deviceProxyPath,
          deviceProxySize: bytesWritten,
          deviceProxyMime: inferredMime,
          deviceProxyBackend: targetBackend,
          storageState: deviceProxyStaged ? 'staged' : 'synced',
          deviceProxyStorageState: deviceProxyStaged ? 'staged' : 'synced',
        });
      } catch (err) {
        const status = err.statusCode || 500;
        return res.status(status).json({
          success: false,
          ...(err.code ? { code: err.code } : {}),
          error: err.message,
        });
      }
    },

    async downloadDeviceProxy(req, res) {
      try {
        const lookupResult = await lookupPhotoOr404(req, res, { includeTrashed: false });
        if (!lookupResult) return undefined;

        const { storageDir, folderName } = req.userContext;
        const userFolder = folderName || '';
        const record = lookupResult.record;
        const masterHash = lookupResult.masterHash;
        const callerUserId =
          req.userContext.sub || req.userContext.email || req.userContext.folderName || null;
        if (record.ownerUserId && callerUserId && record.ownerUserId !== callerUserId) {
          return res.status(403).json({
            success: false,
            error: 'Forbidden: you do not own this photo.',
          });
        }

        // Tier 1: paired_video companions never have device proxies
        if (record.assetRole === 'paired_video') {
          return res.status(400).json({
            success: false,
            code: 'PAIRED_VIDEO_PROXY_NOT_ALLOWED',
            error: 'Device proxies are only stored for primary Live Photo stills under Tier 1.',
          });
        }

        // 1. Existing pre-generated device-proxy mirror
        if (record.deviceProxyPath) {
          const proxyBackend = record.deviceProxyBackend || resolveDeviceProxyBackend(req, record);
          const proxyMime = record.deviceProxyMime || inferMediaContentType(record.deviceProxyPath);
          if (proxyBackend === 'home_node') {
            const health = await checkHomeNodeHealth(config);
            if (!health.online) {
              return res.status(503).json({
                success: false,
                code: 'HOME_NODE_OFFLINE',
                error: 'Home storage node is offline and S3 fallback is disabled.',
              });
            }
            const canonicalProxyPath = normalizeHomeNodePath(userFolder, record.deviceProxyPath);
            await streamFromHomeNode({
              config,
              nodePath: canonicalProxyPath,
              userFolder,
              req,
              res,
              contentType: proxyMime,
              cacheControl: 'private, max-age=3600',
              masterHash,
            });
            return undefined;
          }
          if (proxyBackend === 's3') {
            const served = await serveS3Object(req, res, {
              objectKey: record.deviceProxyPath,
              variant: 'device-proxy',
              masterHash,
              contentType: proxyMime,
              cacheControl: 'private, max-age=3600',
              isDeviceProxy: true,
              storageState: record.deviceProxyStorageState || 'synced',
            });
            if (!served) {
              return res.status(503).json({ success: false, error: 'S3 storage is not configured.' });
            }
            return undefined;
          }
          const localProxyFull = resolveInsideStorageDir(storageDir, record.deviceProxyPath);
          if (localProxyFull && (await fileExistsAsync(localProxyFull))) {
            const stat = await fsp.stat(localProxyFull);
            res.setHeader('Content-Type', proxyMime);
            res.setHeader('Content-Length', String(stat.size));
            res.setHeader('Cache-Control', 'private, max-age=3600');
            res.setHeader('X-Master-Sha256', masterHash);
            res.setHeader('X-Photo-Variant', 'device-proxy');
            const rs = fs.createReadStream(localProxyFull);
            res.once('close', () => rs.destroy());
            rs.on('error', () => {
              if (!res.headersSent) res.status(500).end();
            });
            rs.pipe(res);
            return undefined;
          }
        }

        // 2. Missing device proxy mirror
        const rawGen = String((req.query && req.query.generate) || '').trim().toLowerCase();
        const shouldGenerate = rawGen === '1' || rawGen === 'true';
        if (!shouldGenerate) {
          return res.status(404).json({
            success: false,
            code: 'DEVICE_PROXY_MISSING',
            error: 'Device proxy mirror is not available yet.',
          });
        }

        let targetBackend = resolveDeviceProxyBackend(req, record);
        const origBackend =
          record.storageBackend ||
          (record.storageType === 'home_node' ? 'home_node' : record.storageType === 's3' ? 's3' : 'local');
        const fallbackToS3 = !config || config.hybridFallbackToS3 !== false;

        if (targetBackend === 'home_node' || origBackend === 'home_node') {
          const health = await checkHomeNodeHealth(config);
          if (!health.online) {
            if (origBackend !== 'home_node' && fallbackToS3 && isS3Configured(config.s3)) {
              targetBackend = 's3';
            } else {
              return res.status(503).json({
                success: false,
                code: 'HOME_NODE_OFFLINE',
                error: 'Home storage node is offline and S3 fallback is disabled.',
              });
            }
          }
        }

        const isVideo = isVideoFilename(record.originalName || record.relativePath || '');
        const isLargeVideo = isVideo && (Number(record.size) || 0) >= DEVICE_PROXY_ASYNC_VIDEO_THRESHOLD;
        const inFlightKey = `${userFolder}:${masterHash}`;

        if (isLargeVideo || deviceProxyInFlight.has(inFlightKey)) {
          if (!deviceProxyInFlight.has(inFlightKey)) {
            const bgPromise = generateAndStoreDeviceProxy({
              req,
              record,
              masterHash,
              backend: targetBackend,
            })
              .catch(() => {})
              .finally(() => {
                deviceProxyInFlight.delete(inFlightKey);
              });
            deviceProxyInFlight.set(inFlightKey, bgPromise);
          }
          res.setHeader('Retry-After', '3');
          return res.status(202).json({
            success: true,
            status: 'generating',
            code: 'DEVICE_PROXY_GENERATING',
            retryAfterSeconds: 3,
          });
        }

        const genPromise = generateAndStoreDeviceProxy({
          req,
          record,
          masterHash,
          backend: targetBackend,
        });
        deviceProxyInFlight.set(inFlightKey, genPromise);
        let generated;
        try {
          generated = await genPromise;
        } finally {
          deviceProxyInFlight.delete(inFlightKey);
        }

        res.setHeader('Content-Type', generated.deviceProxyMime);
        res.setHeader('Content-Length', String(generated.buffer.length));
        res.setHeader('Cache-Control', 'private, max-age=3600');
        res.setHeader('X-Master-Sha256', masterHash);
        res.setHeader('X-Photo-Variant', 'device-proxy');
        res.setHeader('X-Storage-Backend', generated.deviceProxyBackend);
        return res.status(200).send(generated.buffer);
      } catch (err) {
        if (!res.headersSent) {
          const status = err.statusCode || 500;
          return res.status(status).json({
            success: false,
            ...(err.code ? { code: err.code } : {}),
            error: err.message,
          });
        }
        return undefined;
      }
    },

    async listPhotos(req, res) {
      try {
        const { hashIndex, folderName, storageDir } = req.userContext;
        if (req.query.sync === '1' || req.query.sync === 'true') {
          await hashIndex.syncStorageDir();
        }
        await purgeExpiredTrashIfDue(hashIndex, storageDir, false);

        const limit = Math.min(1000, Math.max(1, Number(req.query.limit) || 200));
        const offset = Math.max(0, Number(req.query.offset) || 0);
        const yearParam = req.query.year ? String(req.query.year).trim() : '';
        const mediaTypeParam = req.query.mediaType ? String(req.query.mediaType).trim() : '';
        const prefixParam = req.query.prefix ? String(req.query.prefix).trim().toLowerCase() : '';
        const favoriteParam = req.query.favorite === '1' || req.query.favorite === 'true' ? '1' : '';
        const protectedParam = req.query.protected === '1' || req.query.protected === 'true' ? '1' : '';
        const searchParam = req.query.q ? String(req.query.q).trim() : '';
        const orderParam = req.query.order === 'asc' ? 'asc' : 'desc';

        const etag = `W/"v${hashIndex.version || 1}-${hashIndex.instanceNonce || '1'}-${hashIndex.size()}-${offset}-${limit}-${yearParam}-${mediaTypeParam}-${prefixParam}-${favoriteParam}-${protectedParam}-${encodeURIComponent(searchParam)}-${orderParam}"`;
        res.setHeader('ETag', etag);
        res.setHeader('Cache-Control', 'no-store');
        const ifNoneMatch = String(req.headers['if-none-match'] || '').trim();
        if (ifNoneMatch && (ifNoneMatch === etag || ifNoneMatch.split(',').map((s) => s.trim()).includes(etag))) {
          return res.status(304).end();
        }

        let all = hashIndex.listMasters();
        const storageUsage = hashIndex.getStorageUsage();

        const yearCountsMap = new Map();
        let protectedCount = 0;
        let favoriteCount = 0;
        for (const item of all) {
          if (item.year) {
            yearCountsMap.set(item.year, (yearCountsMap.get(item.year) || 0) + 1);
          }
          if (item.keepOriginalOnDevice) protectedCount += 1;
          if (item.isFavorite) favoriteCount += 1;
        }
        const years = Array.from(yearCountsMap.entries())
          .sort((a, b) => b[0] - a[0])
          .map(([year, count]) => ({ year, count }));

        if (req.query.year && /^\d{4}$/.test(String(req.query.year).trim())) {
          const targetYear = Number(String(req.query.year).trim());
          all = all.filter((item) => item.year === targetYear);
        }
        if (req.query.mediaType === 'video' || req.query.mediaType === 'photo') {
          const wantVideo = req.query.mediaType === 'video';
          all = all.filter((item) => {
            const isVid = isVideoFilename(item.originalName || item.savedPath || '');
            return wantVideo ? isVid : !isVid;
          });
        }
        if (favoriteParam === '1') {
          all = all.filter((item) => Boolean(item.isFavorite));
        }
        if (protectedParam === '1') {
          all = all.filter((item) => Boolean(item.keepOriginalOnDevice));
        }
        if (searchParam) {
          all = all.filter((item) => matchesSmartSearchQuery(item, searchParam));
        }
        if (req.query.prefix && /^[0-9a-f]{8,64}$/i.test(String(req.query.prefix).trim())) {
          const targetPrefix = String(req.query.prefix).trim().toLowerCase();
          all = all.filter((item) => String(item.hash || '').toLowerCase().startsWith(targetPrefix));
        }
        if (req.query.order === 'asc') {
          all = all.slice().reverse();
        }

        const photos = all.slice(offset, offset + limit);
        return sendJsonOptimized(req, res, {
          success: true,
          userFolder: folderName,
          total: all.length,
          totalCount: all.length,
          trashCount: storageUsage.trashItemCount || 0,
          protectedCount,
          favoriteCount,
          hasMore: offset + photos.length < all.length,
          years,
          photos,
        });
      } catch (err) {
        return res.status(500).json({
          success: false,
          error: err.message,
        });
      }
    },

    async getMemories(req, res) {
      try {
        const { hashIndex } = req.userContext;
        const all = hashIndex.listMasters();
        const refDate = req.query.date ? String(req.query.date).trim() : null;
        const memories = buildMemories(all, { referenceDate: refDate });
        return sendJsonOptimized(req, res, {
          success: true,
          referenceDate: refDate || new Date().toISOString().slice(0, 10),
          memories,
        });
      } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
      }
    },

    async getPhotoMap(req, res) {
      try {
        const { hashIndex } = req.userContext;
        const forceRescan = req.query.rescan === '1' || req.query.rescan === 'true';
        const scanResult = await hashIndex.backfillExifGeo({
          maxFiles: forceRescan ? 5000 : 350,
          force: forceRescan,
        });

        const all = hashIndex.listMasters();
        const geoPhotos = all.filter(
          (p) => typeof p.gpsLat === 'number' && typeof p.gpsLng === 'number'
        );

        // Cluster nearby photos (~0.15 deg grid cell ~ 15km) for place filter pills & summary
        const clusterMap = new Map();
        for (const p of geoPhotos) {
          const cellLat = Math.round(p.gpsLat * 6) / 6;
          const cellLng = Math.round(p.gpsLng * 6) / 6;
          const key = p.locationLabel ? `loc:${p.locationLabel}` : `cell:${cellLat.toFixed(2)},${cellLng.toFixed(2)}`;
          if (!clusterMap.has(key)) {
            clusterMap.set(key, {
              id: key,
              label: p.locationLabel || `${p.gpsLat.toFixed(2)}, ${p.gpsLng.toFixed(2)}`,
              latSum: 0,
              lngSum: 0,
              coverHash: p.hash,
              photos: [],
            });
          }
          const c = clusterMap.get(key);
          c.latSum += p.gpsLat;
          c.lngSum += p.gpsLng;
          c.photos.push(p);
        }

        const clusters = Array.from(clusterMap.values())
          .map((c) => ({
            id: c.id,
            label: c.label,
            lat: Math.round((c.latSum / c.photos.length) * 1e6) / 1e6,
            lng: Math.round((c.lngSum / c.photos.length) * 1e6) / 1e6,
            count: c.photos.length,
            coverHash: c.coverHash,
            hashes: c.photos.map((p) => p.hash),
            latestDate: c.photos[0]?.photoDate || '',
          }))
          .sort((a, b) => b.count - a.count);

        const googleMapsApiKey = config.googleMapsApiKey || null;

        return sendJsonOptimized(req, res, {
          success: true,
          totalPhotos: all.length,
          geoTaggedCount: geoPhotos.length,
          clusterCount: clusters.length,
          scannedNow: scanResult.scanned,
          newlyFoundGps: scanResult.foundGps,
          remainingToScan: scanResult.remaining,
          mapConfig: {
            googleMapsApiKey,
            defaultProvider: googleMapsApiKey ? 'google' : 'leaflet',
            openFreeMap: true,
            openFreeMapStyles: {
              street: 'https://tiles.openfreemap.org/styles/liberty',
              bright: 'https://tiles.openfreemap.org/styles/bright',
              positron: 'https://tiles.openfreemap.org/styles/positron',
            },
          },
          clusters,
          photos: geoPhotos.slice(0, 5000),
        });
      } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
      }
    },

    async getCleanupSuggestions(req, res) {
      try {
        const { hashIndex, storageDir } = req.userContext;
        const scan = req.query.scan !== '0' && req.query.scan !== 'false';
        const blurThreshold = Number(req.query.blurThreshold) > 0 ? Number(req.query.blurThreshold) : 35;
        const maxScan = Math.min(200, Math.max(10, Number(req.query.maxScan) || 80));
        const report = await buildCleanupSuggestions({
          hashIndex,
          storageDir,
          s3Config: isS3Configured(config.s3) ? config.s3 : null,
          scan,
          maxScan,
          blurThreshold,
        });
        return sendJsonOptimized(req, res, {
          success: true,
          ...report,
        });
      } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
      }
    },

    async streamPreview(req, res) {
      try {
        const lookupResult = await lookupPhotoFastForPreview(req, res);
        if (!lookupResult) return undefined;

        const { storageDir, folderName } = req.userContext;
        const record = lookupResult.record;
        const masterHash = lookupResult.masterHash;
        const isVideo = isVideoFilename(record.originalName || record.relativePath || '');
        const thumbsDir = getThumbCacheDir(folderName, storageDir);

        const tryServeBrowserSafePreview = async ({ sourcePath = null, loadSourceBuffer = null }) => {
          const cachedPreviewPath = path.join(thumbsDir, `${masterHash}_preview.jpg`);
          try {
            const [prevStat, prevBuf] = await Promise.all([
              fsp.stat(cachedPreviewPath),
              fsp.readFile(cachedPreviewPath),
            ]);
            if (prevBuf && prevBuf.length > 0) {
              sendSmallCachedBufferFast(req, res, {
                buffer: prevBuf,
                mtimeMs: prevStat.mtimeMs,
                contentType: 'image/jpeg',
                variant: 'proxy-jpeg',
                masterHash,
                cacheStatus: 'hit',
              });
              return true;
            }
          } catch {
            // cache miss -> convert below
          }

          const sourceBuffer =
            typeof loadSourceBuffer === 'function' ? await loadSourceBuffer() : null;
          if (!sourcePath && !(Buffer.isBuffer(sourceBuffer) && sourceBuffer.length > 0)) {
            return false;
          }
          const generated = await generateBrowserSafePreview({
            sourcePath,
            sourceBuffer,
            originalName: record.originalName || record.relativePath || '',
            thumbsDir,
            masterHash,
          });
          if (generated && generated.buffer && generated.buffer.length > 0) {
            sendSmallCachedBufferFast(req, res, {
              buffer: generated.buffer,
              mtimeMs: Date.now(),
              contentType: generated.contentType || 'image/jpeg',
              variant: 'proxy-jpeg',
              masterHash,
              cacheStatus: 'generated',
            });
            return true;
          }
          return false;
        };

        const rawSize = String(req.query.size || '').trim().toLowerCase();
        const rawW = Number(req.query.w || 0);
        const wantsGridThumb = rawSize === 'thumb' || (Number.isFinite(rawW) && rawW > 0 && rawW <= 720);

        if (wantsGridThumb) {
          const targetPx = Number.isFinite(rawW) && rawW > 0 ? Math.min(720, Math.max(120, Math.round(rawW))) : 360;
          const acceptHeader = String((req.headers && req.headers.accept) || '').toLowerCase();
          const useWebp = acceptHeader.includes('image/webp');
          const ext = useWebp ? 'webp' : 'jpg';
          const suffix = targetPx === 360 ? '' : `_${targetPx}`;
          const cachedThumbPath = path.join(thumbsDir, `${masterHash}${suffix}.${ext}`);

          // Fast path: serve existing micro-thumbnail directly from local SSD (0 master/FUSE syscalls!)
          try {
            const [thumbStat, thumbBuf] = await Promise.all([
              fsp.stat(cachedThumbPath),
              fsp.readFile(cachedThumbPath),
            ]);
            if (thumbBuf && thumbBuf.length > 0) {
              return sendSmallCachedBufferFast(req, res, {
                buffer: thumbBuf,
                mtimeMs: thumbStat.mtimeMs,
                contentType: useWebp ? 'image/webp' : 'image/jpeg',
                variant: useWebp ? 'thumb-webp' : 'thumb-jpeg',
                masterHash,
                cacheStatus: 'hit',
                varyAccept: true,
              });
            }
          } catch {
            // cache miss -> generate below
          }

          // Pick fastest existing source (prefer existing proxy over huge 48MP master; also support un-proxied videos via ffmpeg!)
          let sourcePath = null;
          let sourceBuffer = null;
          let usedProxy = false;
          if (record.proxyRelativePath && record.proxyStorageType !== 's3') {
            const candidateProxy = path.join(storageDir, record.proxyRelativePath);
            if (await fileExistsAsync(candidateProxy)) {
              sourcePath = candidateProxy;
              usedProxy = true;
            }
          }
          const isMasterHomeNode =
            record.storageBackend === 'home_node' || record.storageType === 'home_node';
          if (!sourcePath && !isMasterHomeNode && record.storageType !== 's3' && record.relativePath) {
            const candidateMaster = path.join(storageDir, record.relativePath);
            if (await fileExistsAsync(candidateMaster)) {
              sourcePath = candidateMaster;
            }
          }
          if (!sourcePath && !sourceBuffer && isMasterHomeNode && !isVideo && (record.nodePath || record.relativePath)) {
            sourceBuffer = await fetchBufferFromHomeNode({
              config,
              nodePath: normalizeHomeNodePath(folderName, record.nodePath || record.relativePath),
              maxBytes: 25 * 1024 * 1024,
            }).catch(() => null);
          }
          if (!sourcePath && !sourceBuffer && isS3Configured(config.s3)) {
            const proxyInS3 = Boolean(record.proxyRelativePath && record.proxyStorageType === 's3');
            const s3Key = proxyInS3
              ? record.proxyRelativePath
              : !isVideo && record.storageType === 's3' && record.relativePath
                ? record.relativePath
                : null;
            if (s3Key) {
              usedProxy = proxyInS3;
              sourceBuffer = await fetchS3ObjectBuffer({
                s3Config: config.s3,
                objectKey: s3Key,
                maxBytes: 25 * 1024 * 1024,
              }).catch(() => null);
            }
          }

          let generated = null;
          if (sourcePath || sourceBuffer) {
            generated = await generateGridThumbnail({
              sourcePath,
              sourceBuffer,
              originalName: usedProxy
                ? (record.proxyRelativePath || '')
                : (record.originalName || record.relativePath || ''),
              thumbsDir,
              masterHash,
              width: targetPx,
              format: useWebp ? 'webp' : 'jpeg',
              isVideo: Boolean(isVideo && !usedProxy),
            });
          }

          // Fallback: if a `.heic` proxy couldn't be decoded (e.g. host without libheif) and the master is a
          // browser/sharp-decodable image (e.g. `.PNG`/`.JPG`), retry grid thumbnail generation from the master!
          if (!generated && usedProxy && !isVideo && record.relativePath) {
            let fallbackMasterPath = null;
            let fallbackMasterBuffer = null;
            if (record.storageType !== 's3') {
              const candidateMaster = path.join(storageDir, record.relativePath);
              if (candidateMaster !== sourcePath && (await fileExistsAsync(candidateMaster))) {
                fallbackMasterPath = candidateMaster;
              }
            } else if (isS3Configured(config.s3)) {
              fallbackMasterBuffer = await fetchS3ObjectBuffer({
                s3Config: config.s3,
                objectKey: record.relativePath,
                maxBytes: 25 * 1024 * 1024,
              }).catch(() => null);
            }
            if (fallbackMasterPath || fallbackMasterBuffer) {
              generated = await generateGridThumbnail({
                sourcePath: fallbackMasterPath,
                sourceBuffer: fallbackMasterBuffer,
                originalName: record.originalName || record.relativePath || '',
                thumbsDir,
                masterHash,
                width: targetPx,
                format: useWebp ? 'webp' : 'jpeg',
                isVideo: false,
              });
            }
          }

          if (generated && generated.buffer && generated.buffer.length > 0) {
            return sendSmallCachedBufferFast(req, res, {
              buffer: generated.buffer,
              mtimeMs: Date.now(),
              contentType: generated.contentType,
              variant: generated.contentType === 'image/webp' ? 'thumb-webp' : 'thumb-jpeg',
              masterHash,
              cacheStatus: 'generated',
              varyAccept: true,
            });
          }
        }

        // Full preview (Lightbox) or fallback when micro-thumb couldn't be generated
        if (record.proxyRelativePath) {
          const proxyIsNonBrowser = isNonBrowserImageFilename(record.proxyRelativePath);
          const masterIsBrowserNativeImage =
            !isVideo &&
            Boolean(record.relativePath) &&
            !isNonBrowserImageFilename(record.originalName || record.relativePath);

          if (record.proxyStorageType === 's3') {
            if (proxyIsNonBrowser && isS3Configured(config.s3)) {
              const servedConverted = await tryServeBrowserSafePreview({
                loadSourceBuffer: () =>
                  fetchS3ObjectBuffer({
                    s3Config: config.s3,
                    objectKey: record.proxyRelativePath,
                    maxBytes: 25 * 1024 * 1024,
                  }).catch(() => null),
              });
              if (servedConverted) return undefined;
              if (masterIsBrowserNativeImage) {
                // Fall through to browser-native master (e.g. PNG/JPEG) instead of serving unreadable image/heic
              } else if (
                await serveS3Object(req, res, {
                  objectKey: record.proxyRelativePath,
                  variant: 'proxy',
                  masterHash,
                  contentType: inferMediaContentType(record.proxyRelativePath),
                })
              ) {
                return undefined;
              }
            } else if (
              await serveS3Object(req, res, {
                objectKey: record.proxyRelativePath,
                variant: 'proxy',
                masterHash,
                contentType: inferMediaContentType(record.proxyRelativePath),
              })
            ) {
              return undefined;
            }
          } else {
            const proxyPath = path.join(storageDir, record.proxyRelativePath);
            try {
              const proxyStat = await fsp.stat(proxyPath);
              if (proxyStat.isFile()) {
                if (proxyIsNonBrowser) {
                  const servedConverted = await tryServeBrowserSafePreview({ sourcePath: proxyPath });
                  if (servedConverted) return undefined;
                  if (!masterIsBrowserNativeImage) {
                    return await streamImmutableFileFast(req, res, proxyPath, {
                      stat: proxyStat,
                      variant: 'proxy',
                      masterHash,
                    });
                  }
                } else {
                  return await streamImmutableFileFast(req, res, proxyPath, {
                    stat: proxyStat,
                    variant: 'proxy',
                    masterHash,
                  });
                }
              }
            } catch {
              // fall through to master check
            }
          }
        }

        if (isVideo) {
          return res.status(404).json({
            success: false,
            needsProxy: true,
            error: 'Compressed video preview not created yet',
          });
        }

        const masterIsNonBrowser = isNonBrowserImageFilename(record.originalName || record.relativePath);
        const masterIsDng = isDngFilename(record.originalName || record.relativePath);
        const isMasterHomeNodeFull =
          record.storageBackend === 'home_node' || record.storageType === 'home_node';
        if (isMasterHomeNodeFull) {
          const primaryNodePath = record.nodePath || record.relativePath;
          const fallbackPaths = buildHomeNodeCandidatePaths(folderName, record);
          if (masterIsNonBrowser) {
            const servedConverted = await tryServeBrowserSafePreview({
              loadSourceBuffer: () =>
                fetchBufferFromHomeNode({
                  config,
                  nodePath: normalizeHomeNodePath(folderName, primaryNodePath),
                  maxBytes: 25 * 1024 * 1024,
                }).catch(() => null),
            });
            if (servedConverted) return undefined;
            if (masterIsDng) {
              return res.status(422).json({
                success: false,
                error: 'DNG preview unavailable (no embedded JPEG preview found)',
              });
            }
          }
          await streamFromHomeNode({
            config,
            nodePath: primaryNodePath,
            userFolder: folderName,
            fallbackPaths,
            onResolvedPath: async (matchedPath) => {
              if (matchedPath && record.nodePath !== matchedPath) {
                record.nodePath = matchedPath;
                record.storageBackend = 'home_node';
                record.storageType = 'home_node';
                await hashIndex.set(masterHash, record);
              }
            },
            req,
            res,
            contentType: inferMediaContentType(record.originalName || record.relativePath),
            masterHash,
          });
          return undefined;
        }
        if (record.storageType === 's3') {
          if (masterIsNonBrowser && isS3Configured(config.s3)) {
            const servedConverted = await tryServeBrowserSafePreview({
              loadSourceBuffer: () =>
                fetchS3ObjectBuffer({
                  s3Config: config.s3,
                  objectKey: record.relativePath,
                  maxBytes: 25 * 1024 * 1024,
                }).catch(() => null),
            });
            if (servedConverted) return undefined;
            if (masterIsDng) {
              return res.status(422).json({
                success: false,
                error: 'DNG preview unavailable (no embedded JPEG preview found)',
              });
            }
          }
          if (
            await serveS3Object(req, res, {
              objectKey: record.relativePath,
              variant: 'master',
              masterHash,
              contentType: inferMediaContentType(record.originalName || record.relativePath),
            })
          ) {
            return undefined;
          }
        }

        const fullPath = path.join(storageDir, record.relativePath);
        try {
          const masterStat = await fsp.stat(fullPath);
          if (!masterStat.isFile()) {
            return res.status(404).json({
              success: false,
              error: 'Photo file not found on disk',
            });
          }
          if (masterIsNonBrowser) {
            const servedConverted = await tryServeBrowserSafePreview({ sourcePath: fullPath });
            if (servedConverted) return undefined;
            if (masterIsDng) {
              return res.status(422).json({
                success: false,
                error: 'DNG preview unavailable (no embedded JPEG preview found)',
              });
            }
          }
          return await streamImmutableFileFast(req, res, fullPath, {
            stat: masterStat,
            variant: 'master',
            masterHash,
          });
        } catch {
          return res.status(404).json({
            success: false,
            error: 'Photo file not found on disk',
          });
        }
      } catch (err) {
        return res.status(500).json({
          success: false,
          error: err.message,
        });
      }
    },

    async streamVideoProxy(req, res) {
      try {
        const lookupResult = await lookupPhotoOr404(req, res);
        if (!lookupResult) return undefined;

        const { storageDir } = req.userContext;
        const record = lookupResult.record;
        if (record.videoProxyRelativePath) {
          if (record.videoProxyStorageType === 's3') {
            if (
              await serveS3Object(req, res, {
                objectKey: record.videoProxyRelativePath,
                variant: 'video-proxy',
                masterHash: lookupResult.masterHash,
                contentType: 'video/mp4',
              })
            ) {
              return undefined;
            }
          } else {
            const videoProxyPath = path.join(storageDir, record.videoProxyRelativePath);
            let st = null;
            try {
              st = await fsp.stat(videoProxyPath);
            } catch {
              st = null;
            }
            if (st && st.isFile()) {
              return await streamImmutableFileFast(req, res, videoProxyPath, {
                stat: st,
                variant: 'video-proxy',
                masterHash: lookupResult.masterHash,
                contentType: 'video/mp4',
              });
            }
          }
        }

        return res.status(404).json({
          success: false,
          error: 'Compressed video proxy not available for this item',
        });
      } catch (err) {
        return res.status(500).json({
          success: false,
          error: err.message,
        });
      }
    },

    async setProtectOriginal(req, res) {
      try {
        const { hashIndex } = req.userContext;
        const body = req.body || {};
        const keepOriginal =
          body.keepOriginalOnDevice !== undefined
            ? Boolean(body.keepOriginalOnDevice)
            : body.protected !== undefined
              ? Boolean(body.protected)
              : true;

        const updated = await hashIndex.setOriginalProtected(req.params.hash, keepOriginal);
        if (!updated) {
          return res.status(404).json({
            success: false,
            error: 'Photo not found',
          });
        }

        const counts = hashIndex.getCategoryCounts();
        return res.json({
          success: true,
          keepOriginalOnDevice: Boolean(updated.keepOriginalOnDevice),
          protectedCount: counts.protectedCount,
          favoriteCount: counts.favoriteCount,
          trashCount: counts.trashCount,
          photo: hashIndex.formatMasterSummary(updated, req.params.hash),
          storage: hashIndex.getStorageUsage(),
        });
      } catch (err) {
        return res.status(500).json({
          success: false,
          error: err.message,
        });
      }
    },

    async setProtectOriginalsBatch(req, res) {
      try {
        const { hashIndex } = req.userContext;
        const body = req.body || {};
        const rawHashes = Array.isArray(body.hashes) ? body.hashes : null;
        if (!rawHashes || rawHashes.length === 0) {
          return res.status(400).json({
            success: false,
            error: 'JSON body must include a non-empty "hashes" array.',
          });
        }
        const keepOriginal =
          body.keepOriginalOnDevice !== undefined
            ? Boolean(body.keepOriginalOnDevice)
            : body.protected !== undefined
              ? Boolean(body.protected)
              : true;

        const cleaned = rawHashes.slice(0, MAX_BATCH_PROTECT_COUNT);
        const { updated, missing } = await hashIndex.setOriginalsProtectedBatch(
          cleaned,
          keepOriginal
        );

        const counts = hashIndex.getCategoryCounts();
        return sendJsonOptimized(req, res, {
          success: true,
          keepOriginalOnDevice: keepOriginal,
          updatedCount: updated.length,
          protectedCount: counts.protectedCount,
          favoriteCount: counts.favoriteCount,
          trashCount: counts.trashCount,
          photos: updated,
          missing,
          storage: hashIndex.getStorageUsage(),
        });
      } catch (err) {
        return res.status(err.statusCode || 500).json({
          success: false,
          error: err.message,
        });
      }
    },

    async setFavorite(req, res) {
      try {
        const { hashIndex } = req.userContext;
        const body = req.body || {};
        const isFav =
          body.isFavorite !== undefined
            ? Boolean(body.isFavorite)
            : body.favorite !== undefined
              ? Boolean(body.favorite)
              : true;

        const updated = await hashIndex.setFavorite(req.params.hash, isFav);
        if (!updated) {
          return res.status(404).json({
            success: false,
            error: 'Photo not found',
          });
        }

        const counts = hashIndex.getCategoryCounts();
        return res.json({
          success: true,
          isFavorite: Boolean(updated.isFavorite),
          protectedCount: counts.protectedCount,
          favoriteCount: counts.favoriteCount,
          trashCount: counts.trashCount,
          photo: hashIndex.formatMasterSummary(updated, req.params.hash),
        });
      } catch (err) {
        return res.status(500).json({
          success: false,
          error: err.message,
        });
      }
    },

    async setFavoritesBatch(req, res) {
      try {
        const { hashIndex } = req.userContext;
        const body = req.body || {};
        let updates = [];

        if (Array.isArray(body.updates)) {
          updates = body.updates
            .filter((u) => u && typeof u.hash === 'string' && u.hash.trim().length >= 8)
            .slice(0, 1000)
            .map((u) => ({
              hash: u.hash.trim(),
              isFavorite: Boolean(u.isFavorite !== undefined ? u.isFavorite : u.favorite),
            }));
        } else if (Array.isArray(body.hashes)) {
          const flag =
            body.isFavorite !== undefined
              ? Boolean(body.isFavorite)
              : body.favorite !== undefined
                ? Boolean(body.favorite)
                : true;
          updates = body.hashes
            .filter((h) => typeof h === 'string' && h.trim().length >= 8)
            .slice(0, 1000)
            .map((h) => ({ hash: h.trim(), isFavorite: flag }));
        } else {
          return res.status(400).json({
            success: false,
            error: 'Provide "updates" ([{ hash, isFavorite }]) or "hashes" (string[]).',
          });
        }

        const result = await hashIndex.setFavoritesBatch(updates);
        const counts = hashIndex.getCategoryCounts();
        return res.json({
          success: true,
          updatedCount: result.updatedCount,
          updatedHashes: result.updatedHashes,
          protectedCount: counts.protectedCount,
          favoriteCount: counts.favoriteCount,
          trashCount: counts.trashCount,
        });
      } catch (err) {
        return res.status(500).json({
          success: false,
          error: err.message,
        });
      }
    },

    async updatePhotoMetadata(req, res) {
      try {
        const { hashIndex } = req.userContext;
        const body = req.body || {};
        const patch = {};
        if (body.photoDate !== undefined) patch.photoDate = body.photoDate;
        if (body.takenAt !== undefined) patch.takenAt = body.takenAt;
        if (body.locationLabel !== undefined) patch.locationLabel = body.locationLabel;
        if (body.gpsLat !== undefined) patch.gpsLat = body.gpsLat;
        if (body.gpsLng !== undefined) patch.gpsLng = body.gpsLng;

        if (Object.keys(patch).length === 0) {
          return res.status(400).json({
            success: false,
            error: 'Provide at least one metadata field (photoDate, takenAt, locationLabel, gpsLat/gpsLng).',
          });
        }

        const updated = await hashIndex.updatePhotoMetadata(req.params.hash, patch);
        if (!updated) {
          return res.status(404).json({
            success: false,
            error: 'Photo not found',
          });
        }

        return res.json({
          success: true,
          photo: hashIndex.formatMasterSummary(updated, req.params.hash),
        });
      } catch (err) {
        const statusCode = err && err.statusCode === 400 ? 400 : 500;
        return res.status(statusCode).json({
          success: false,
          error: err.message,
        });
      }
    },

    async listTrash(req, res) {
      try {
        const { hashIndex, storageDir } = req.userContext;
        await purgeExpiredTrashIfDue(hashIndex, storageDir, true);
        const photos = hashIndex.listTrashed(TRASH_RETENTION_DAYS);
        const usage = hashIndex.getStorageUsage();
        return sendJsonOptimized(req, res, {
          success: true,
          retentionDays: TRASH_RETENTION_DAYS,
          total: photos.length,
          trashBytes: usage.trashBytes || 0,
          photos,
        });
      } catch (err) {
        return res.status(500).json({
          success: false,
          error: err.message,
        });
      }
    },

    async moveToTrash(req, res) {
      try {
        const { hashIndex } = req.userContext;
        const rawHashes = req.body && Array.isArray(req.body.hashes) ? req.body.hashes : null;
        if (!rawHashes || rawHashes.length === 0) {
          return res.status(400).json({
            success: false,
            error: 'JSON body must include a non-empty "hashes" array.',
          });
        }
        const { trashed, missing } = await hashIndex.moveToTrash(
          rawHashes.slice(0, MAX_BATCH_DELETE_COUNT)
        );
        const counts = hashIndex.getCategoryCounts();
        return res.json({
          success: true,
          mode: 'trash',
          trashed,
          deleted: trashed,
          missing,
          trashedCount: trashed.length,
          deletedCount: trashed.length,
          protectedCount: counts.protectedCount,
          favoriteCount: counts.favoriteCount,
          trashCount: counts.trashCount,
          freedBytes: 0,
          retentionDays: TRASH_RETENTION_DAYS,
          storage: hashIndex.getStorageUsage(),
        });
      } catch (err) {
        return res.status(err.statusCode || 500).json({
          success: false,
          error: err.message,
        });
      }
    },

    async restoreFromTrash(req, res) {
      try {
        const { hashIndex } = req.userContext;
        const rawHashes = req.body && Array.isArray(req.body.hashes) ? req.body.hashes : null;
        if (!rawHashes || rawHashes.length === 0) {
          return res.status(400).json({
            success: false,
            error: 'JSON body must include a non-empty "hashes" array.',
          });
        }
        const { restored, missing } = await hashIndex.restoreFromTrash(
          rawHashes.slice(0, MAX_BATCH_DELETE_COUNT)
        );
        const counts = hashIndex.getCategoryCounts();
        return res.json({
          success: true,
          restored,
          missing,
          restoredCount: restored.length,
          protectedCount: counts.protectedCount,
          favoriteCount: counts.favoriteCount,
          trashCount: counts.trashCount,
          storage: hashIndex.getStorageUsage(),
        });
      } catch (err) {
        return res.status(err.statusCode || 500).json({
          success: false,
          error: err.message,
        });
      }
    },

    async emptyTrash(req, res) {
      try {
        const { hashIndex, storageDir, folderName } = req.userContext;
        const rawHashes = req.body && Array.isArray(req.body.hashes) && req.body.hashes.length > 0
          ? req.body.hashes.slice(0, MAX_BATCH_DELETE_COUNT)
          : hashIndex.listTrashed(TRASH_RETENTION_DAYS).map((p) => p.hash);

        const callerUserId =
          req.userContext.sub || req.userContext.email || req.userContext.folderName || null;
        const { deleted, failed, freedBytes } = await purgeHashes({
          hashIndex,
          storageDir,
          folderName,
          callerUserId,
          hashes: rawHashes,
          requireTrashed: true,
        });

        const counts = hashIndex.getCategoryCounts();
        return res.json({
          success: failed.length === 0,
          deleted,
          failed,
          deletedCount: deleted.length,
          protectedCount: counts.protectedCount,
          favoriteCount: counts.favoriteCount,
          trashCount: counts.trashCount,
          freedBytes,
          storage: hashIndex.getStorageUsage(),
        });
      } catch (err) {
        return res.status(err.statusCode || 500).json({
          success: false,
          error: err.message,
        });
      }
    },

    async downloadZip(req, res) {
      try {
        const { hashIndex, storageDir } = req.userContext;
        const rawHashes = req.body && Array.isArray(req.body.hashes) ? req.body.hashes : null;
        if (!rawHashes || rawHashes.length === 0) {
          return res.status(400).json({
            success: false,
            error: 'JSON body must include a non-empty "hashes" array.',
          });
        }

        const entries = [];
        const seen = new Set();
        for (const raw of rawHashes) {
          const norm = String(raw || '').trim().toLowerCase();
          if (!norm || seen.has(norm)) continue;
          seen.add(norm);
          const found = await hashIndex.lookup(norm, { allowStatFastPath: true, includeTrashed: true });
          if (found.status === 'missing' || !found.record) continue;
          const record = found.record;
          const entryDate = record.takenAt
            ? new Date(record.takenAt)
            : record.uploadedAt
              ? new Date(record.uploadedAt)
              : new Date();
          const name = record.originalName || path.basename(record.relativePath || `${found.masterHash.slice(0, 12)}.bin`);

          if (record.storageBackend === 'home_node' || record.storageType === 'home_node') {
            const nodePath = normalizeHomeNodePath(req.userContext.folderName, record.nodePath || record.relativePath);
            if (nodePath) {
              entries.push({
                name,
                date: entryDate,
                openStream: () => createHomeNodeReadStream({ config, nodePath }),
              });
            }
          } else if (record.storageType === 's3' && isS3Configured(config.s3)) {
            entries.push({
              name,
              date: entryDate,
              openStream: () => {
                const url = createPresignedUrl({
                  s3Config: config.s3,
                  method: 'GET',
                  objectKey: record.relativePath,
                  expiresIn: 300,
                });
                return createHttpReadStream(url);
              },
            });
          } else if (record.relativePath) {
            const fullPath = resolveInsideStorageDir(storageDir, record.relativePath);
            if (fullPath && (await fileExistsAsync(fullPath))) {
              entries.push({
                name,
                date: entryDate,
                openStream: async () => createDiskReadStream(fullPath),
              });
            }
          }
          if (entries.length >= MAX_ZIP_ITEMS) break;
        }

        if (entries.length === 0) {
          return res.status(404).json({
            success: false,
            error: 'No downloadable files found for the selected items.',
          });
        }

        const stamp = new Date().toISOString().slice(0, 10);
        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', formatContentDisposition('attachment', `PhotoHub-${stamp}.zip`));
        res.setHeader('Cache-Control', 'no-store');
        return streamZipToResponse(res, entries);
      } catch (err) {
        if (!res.headersSent) {
          return res.status(500).json({ success: false, error: err.message });
        }
        return res.end();
      }
    },

    async deletePhoto(req, res) {
      try {
        const { hashIndex, storageDir, folderName } = req.userContext;
        const found = hashIndex.findMasterRecordKeys(req.params.hash);
        if (!found) {
          return res.status(404).json({
            success: false,
            error: 'Photo not found',
          });
        }

        const callerUserId =
          req.userContext.sub || req.userContext.email || req.userContext.folderName || null;
        const { deleted, failed, freedBytes } = await purgeFoundRecords({
          hashIndex,
          storageDir,
          folderName,
          callerUserId,
          foundList: [found],
        });
        if (failed.length > 0) {
          throw new Error(failed[0].error || 'Delete failed');
        }

        return res.json({
          success: true,
          hash: found.canonicalHash,
          deleted,
          freedBytes,
          storage: hashIndex.getStorageUsage(),
        });
      } catch (err) {
        return res.status(err.statusCode || 500).json({
          success: false,
          error: err.message,
        });
      }
    },

    async deletePhotosBatch(req, res) {
      try {
        const { hashIndex, storageDir, folderName } = req.userContext;
        const rawHashes =
          req.body && Array.isArray(req.body.hashes) ? req.body.hashes : null;
        if (!rawHashes) {
          return res.status(400).json({
            success: false,
            error: 'JSON body must include a "hashes" array.',
          });
        }

        // Optional 30-day soft-delete mode (`mode: 'trash'` or `soft: true`)
        if (req.body && (req.body.mode === 'trash' || req.body.soft === true)) {
          const { trashed, missing } = await hashIndex.moveToTrash(
            rawHashes.slice(0, MAX_BATCH_DELETE_COUNT)
          );
          return res.json({
            success: true,
            mode: 'trash',
            trashed,
            deleted: trashed,
            missing,
            failed: [],
            deletedCount: trashed.length,
            freedBytes: 0,
            retentionDays: TRASH_RETENTION_DAYS,
            storage: hashIndex.getStorageUsage(),
          });
        }

        const cleaned = [];
        const seenInput = new Set();
        for (const h of rawHashes) {
          const norm = String(h || '').trim().toLowerCase();
          if (!norm || seenInput.has(norm)) continue;
          seenInput.add(norm);
          cleaned.push(norm);
          if (cleaned.length >= MAX_BATCH_DELETE_COUNT) break;
        }
        if (cleaned.length === 0) {
          return res.status(400).json({
            success: false,
            error: 'At least one photo hash is required.',
          });
        }

        const { deleted, missing, failed, freedBytes } = await purgeHashes({
          hashIndex,
          storageDir,
          folderName,
          hashes: cleaned,
        });

        return res.json({
          success: failed.length === 0,
          deleted,
          missing,
          failed,
          deletedCount: deleted.length,
          freedBytes,
          storage: hashIndex.getStorageUsage(),
        });
      } catch (err) {
        return res.status(err.statusCode || 500).json({
          success: false,
          error: err.message,
        });
      }
    },

    async downloadMaster(req, res) {
      try {
        const lookupResult = await lookupPhotoOr404(req, res, { includeStat: true });
        if (!lookupResult) return undefined;

        const { storageDir } = req.userContext;
        const record = lookupResult.record;
        const rawDownloadName =
          record.originalName || path.basename(record.relativePath || 'media.bin');
        const rawDownloadQuery = String((req.query && req.query.download) || '').trim().toLowerCase();
        const isAttachment = rawDownloadQuery === '1' || rawDownloadQuery === 'true';
        const contentDisposition = formatContentDisposition(
          isAttachment ? 'attachment' : 'inline',
          rawDownloadName
        );
        const rawProxyQuery = String((req.query && req.query.proxy) || '').trim().toLowerCase();
        const wantsProxy = rawProxyQuery === '1' || rawProxyQuery === 'true';
        const userFolder = (req.userContext && req.userContext.folderName) || '';

        const effectiveBackend =
          record.storageBackend ||
          (record.storageType === 'home_node' ? 'home_node' : record.storageType === 's3' ? 's3' : 'local');

        if (effectiveBackend === 'home_node') {
          const callerUserId =
            (req.userContext && (req.userContext.sub || req.userContext.email || req.userContext.folderName)) || null;
          if (record.ownerUserId && callerUserId && record.ownerUserId !== callerUserId) {
            return res.status(403).json({
              success: false,
              error: 'Forbidden: you do not own this home storage file.',
            });
          }
          // If caller explicitly requested proxy=1 (not attachment download) and a local VPS proxy exists, serve it first
          if (wantsProxy && !isAttachment && record.proxyRelativePath && record.proxyStorageType !== 's3') {
            const localProxyPath = resolveInsideStorageDir(storageDir, record.proxyRelativePath);
            if (localProxyPath && (await fileExistsAsync(localProxyPath))) {
              return await streamImmutableFileFast(req, res, localProxyPath, {
                variant: 'proxy',
                masterHash: lookupResult.masterHash,
                contentDisposition,
              });
            }
          }
          const primaryNodePath = record.nodePath || record.relativePath;
          const fallbackPaths = buildHomeNodeCandidatePaths(userFolder, record);
          await streamFromHomeNode({
            config,
            nodePath: primaryNodePath,
            userFolder,
            fallbackPaths,
            onResolvedPath: async (matchedPath) => {
              if (matchedPath && record.nodePath !== matchedPath) {
                record.nodePath = matchedPath;
                record.storageBackend = 'home_node';
                record.storageType = 'home_node';
                await req.userContext.hashIndex.set(lookupResult.masterHash, record);
              }
            },
            req,
            res,
            contentType: inferMediaContentType(record.originalName || record.relativePath),
            contentDisposition,
            masterHash: lookupResult.masterHash,
          });
          return undefined;
        }

        if (effectiveBackend === 's3') {
          // If SSD buffer is enabled and has the object in staging/ or cache/, serve immediately without probing S3/home_node
          if (ssdBufferService && ssdBufferService.enabled && record.relativePath) {
            const localHit =
              (await ssdBufferService.findStagingFile(record.relativePath)) ||
              (await ssdBufferService.findCacheFile(record.relativePath));
            if (localHit) {
              await serveS3Object(req, res, {
                objectKey: record.relativePath,
                masterHash: lookupResult.masterHash,
                contentType: inferMediaContentType(record.originalName || record.relativePath),
                contentDisposition,
                isDeviceProxy: false,
                storageState: record.storageState || 'synced',
              });
              return undefined;
            }
          }
          let s3Missing = !isS3Configured(config.s3);
          if (!s3Missing && isHomeNodeConfigured(config)) {
            const head = await headS3Object({
              s3Config: config.s3,
              objectKey: record.relativePath,
            }).catch(() => ({ exists: false }));
            if (!head || !head.exists) {
              s3Missing = true;
            }
          }
          if (s3Missing && isHomeNodeConfigured(config)) {
            const candidates = buildHomeNodeCandidatePaths(userFolder, record);
            for (const candidate of candidates) {
              const foundOnHome = await probeHomeNodeFile({ config, nodePath: candidate });
              if (foundOnHome) {
                record.storageBackend = 'home_node';
                record.storageType = 'home_node';
                record.nodePath = candidate;
                await req.userContext.hashIndex.set(lookupResult.masterHash, record).catch(() => {});
                await streamFromHomeNode({
                  config,
                  nodePath: candidate,
                  userFolder,
                  req,
                  res,
                  contentType: inferMediaContentType(record.originalName || record.relativePath),
                  contentDisposition,
                  masterHash: lookupResult.masterHash,
                });
                return undefined;
              }
            }
          }
          if (
            await serveS3Object(req, res, {
              objectKey: record.relativePath,
              masterHash: lookupResult.masterHash,
              contentType: inferMediaContentType(record.originalName || record.relativePath),
              contentDisposition,
              isDeviceProxy: false,
              storageState: record.storageState || 'synced',
            })
          ) {
            return undefined;
          }
        }

        const fullPath = path.join(storageDir, record.relativePath);
        return await streamImmutableFileFast(req, res, fullPath, {
          stat: lookupResult.stat || null,
          masterHash: lookupResult.masterHash,
          contentDisposition,
        });
      } catch (err) {
        if (!res.headersSent) {
          return res.status(500).json({
            success: false,
            error: err.message,
          });
        }
        return undefined;
      }
    },
  };
}

module.exports = { createPhotoController };
