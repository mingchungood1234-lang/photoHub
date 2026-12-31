/**
 * PHOTO STORAGE & SHA-256 VERIFICATION SERVICE
 *
 * Where this belongs: `src/services/storageService.js` (Service Layer).
 * Called by: `src/controllers/uploadController.js` (`uploadDirect`, `presignUpload`, `confirmUpload`).
 * Uses: `models/hashIndexModel.js` (`computeBufferSha256`, `computeFileSha256`, `hashIndex.lookup`/`set`).
 * Where files go on disk:
 *   Writes uploaded originals into `<storageDir>/<YYYY>/<YYYY-MM-DD>/<filename>`, reads the saved
 *   file back from disk to double-check its SHA-256 hash, and only then returns `canDelete: true`.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {
  computeBufferSha256,
  computeFileSha256,
  extractDateFromFilename,
} = require('../models/hashIndexModel');
const {
  isS3Configured,
  buildS3ObjectKey,
  putS3Buffer,
  uploadFileToS3,
  headS3Object,
} = require('./s3Service');
const { putStreamToHomeNode, normalizeHomeNodePath } = require('./homeNodeService');
const {
  EXIF_SCHEMA_VERSION,
  parseMediaExifFromBuffer,
  readMediaExifMetadata,
  normalizeGpsCoords,
  reverseGeocodeOffline,
} = require('./exifGeoService');

function resolveGeoFields({ exifMeta, gpsLat, gpsLng, locationLabel }) {
  const clientCoords = normalizeGpsCoords(gpsLat, gpsLng);
  const resolvedLat = clientCoords
    ? clientCoords.gpsLat
    : exifMeta && typeof exifMeta.gpsLat === 'number'
      ? exifMeta.gpsLat
      : null;
  const resolvedLng = clientCoords
    ? clientCoords.gpsLng
    : exifMeta && typeof exifMeta.gpsLng === 'number'
      ? exifMeta.gpsLng
      : null;
  const cleanLabel = locationLabel ? String(locationLabel).trim().slice(0, 120) : '';
  const resolvedLabel =
    cleanLabel ||
    (exifMeta && exifMeta.locationLabel) ||
    (resolvedLat !== null && resolvedLng !== null ? reverseGeocodeOffline(resolvedLat, resolvedLng) : null);
  return {
    cameraModel: (exifMeta && exifMeta.cameraModel) || null,
    gpsLat: resolvedLat,
    gpsLng: resolvedLng,
    locationLabel: resolvedLabel,
  };
}

const MIME_EXT_MAP = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'video/quicktime': '.mov',
  'video/mp4': '.mp4',
};

function sanitizeFilename(rawName, mimeType, fallbackHash) {
  let base = path.basename(String(rawName || '').trim());
  // Replace characters unsafe across Linux/macOS/Windows/FUSE filesystems
  base = base.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_');

  if (!base || base === '.' || base === '..') {
    const ext = MIME_EXT_MAP[String(mimeType || '').toLowerCase()] || '.jpg';
    return `IMG_${fallbackHash.slice(0, 8).toUpperCase()}${ext}`;
  }

  if (!path.extname(base)) {
    const ext = MIME_EXT_MAP[String(mimeType || '').toLowerCase()] || '.jpg';
    base = `${base}${ext}`;
  }

  return base;
}

function isValidCalendarYmd(y, m, d) {
  if (y < 1990 || y > 2099 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const check = new Date(Date.UTC(y, m - 1, d));
  return (
    check.getUTCFullYear() === y &&
    check.getUTCMonth() === m - 1 &&
    check.getUTCDate() === d
  );
}

/**
 * Parses a raw date input into `{ year, dateFolder, dateObj, takenAt }` without
 * shifting explicit calendar dates or timezone-offset ISO timestamps by the server's
 * local timezone. Returns `null` if `rawDate` is empty or unparseable.
 */
function tryParseDateFolder(rawDate) {
  if (rawDate === undefined || rawDate === null) return null;
  const rawStr = String(rawDate).trim();
  if (!rawStr) return null;

  // 1. Explicit date-only string: YYYY-MM-DD (or YYYY:MM:DD)
  const ymdMatch = rawStr.match(/^(\d{4})[:-](\d{2})[:-](\d{2})$/);
  if (ymdMatch) {
    const y = Number(ymdMatch[1]);
    const m = Number(ymdMatch[2]);
    const d = Number(ymdMatch[3]);
    if (!isValidCalendarYmd(y, m, d)) return null;
    const yyyy = String(y).padStart(4, '0');
    const mm = String(m).padStart(2, '0');
    const dd = String(d).padStart(2, '0');
    return {
      year: yyyy,
      dateFolder: `${yyyy}-${mm}-${dd}`,
      dateObj: new Date(Date.UTC(y, m - 1, d, 12, 0, 0, 0)),
      takenAt: null,
    };
  }

  // 2. ISO-8601 / EXIF timestamp with date + time + optional timezone offset (Z or ±HH:MM / ±HHMM)
  const isoMatch = rawStr.match(
    /^(\d{4})[:-](\d{2})[:-](\d{2})[T\s](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/i
  );
  if (isoMatch) {
    const y = Number(isoMatch[1]);
    const m = Number(isoMatch[2]);
    const d = Number(isoMatch[3]);
    const hh = Number(isoMatch[4]);
    const mmNum = Number(isoMatch[5]);
    const ss = Number(isoMatch[6]);
    if (!isValidCalendarYmd(y, m, d) || hh > 23 || mmNum > 59 || ss > 59) return null;
    const yyyy = String(y).padStart(4, '0');
    const mm = String(m).padStart(2, '0');
    const dd = String(d).padStart(2, '0');
    const tzRaw = isoMatch[7] || '';
    let parsed = null;
    if (tzRaw) {
      const tzNorm = /^[+-]\d{4}$/.test(tzRaw)
        ? `${tzRaw.slice(0, 3)}:${tzRaw.slice(3)}`
        : tzRaw.toUpperCase();
      const normIso = `${yyyy}-${mm}-${dd}T${String(hh).padStart(2, '0')}:${String(mmNum).padStart(2, '0')}:${String(ss).padStart(2, '0')}${tzNorm}`;
      parsed = new Date(normIso);
    } else {
      parsed = new Date(y, m - 1, d, hh, mmNum, ss);
    }
    if (!parsed || Number.isNaN(parsed.getTime())) return null;
    return {
      year: yyyy,
      dateFolder: `${yyyy}-${mm}-${dd}`,
      dateObj: parsed,
      takenAt: parsed.toISOString(),
      hasTimezoneOffset: Boolean(tzRaw),
    };
  }

  // 3. Fallback: generic parseable Date string (e.g. RFC 2822)
  const parsed = new Date(rawStr);
  if (Number.isNaN(parsed.getTime())) return null;
  const yyyy = String(parsed.getUTCFullYear()).padStart(4, '0');
  const mm = String(parsed.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(parsed.getUTCDate()).padStart(2, '0');
  return {
    year: yyyy,
    dateFolder: `${yyyy}-${mm}-${dd}`,
    dateObj: parsed,
    takenAt: parsed.toISOString(),
  };
}

function parseDateFolder(rawDate) {
  const parsed = tryParseDateFolder(rawDate);
  if (parsed) return parsed;
  const now = new Date();
  const yyyy = String(now.getFullYear()).padStart(4, '0');
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  return {
    year: yyyy,
    dateFolder: `${yyyy}-${mm}-${dd}`,
    dateObj: now,
    takenAt: now.toISOString(),
  };
}

/**
 * Resolves the canonical target folder date (`year`, `dateFolder`) and `takenAt` using
 * true media-time priority:
 *   1. Embedded media capture time (`exifMeta`: EXIF DateTimeOriginal/Digitized/DateTime,
 *      QuickTime `com.apple.quicktime.creationdate`, or MP4/MOV `moov -> mvhd` `creation_time`)
 *   2. Explicit `photoDate` (`X-Photo-Date` / `body.photoDate`)
 *   3. Filename date pattern (`extractDateFromFilename`, e.g. `IMG_20240519_143022.jpg`)
 *   4. Fallback client/OS timestamp (`createdAt` / `X-Created-At`, e.g. browser `file.lastModified`)
 *   5. Server current time (`new Date()`)
 */
function resolveCaptureDate({ exifMeta = null, photoDate = '', originalName = '', createdAt = '' } = {}) {
  const parsedPhotoDate = tryParseDateFolder(photoDate);
  const photoDateHasExplicitTz = Boolean(parsedPhotoDate && parsedPhotoDate.takenAt && parsedPhotoDate.hasTimezoneOffset);
  const exifHasExplicitTz = Boolean(exifMeta && exifMeta.hasTimezoneOffset);

  const buildExifResult = () => {
    if (!exifMeta || (!exifMeta.day && !exifMeta.takenAt)) return null;
    if (exifMeta.day && /^(\d{4})-(\d{2})-(\d{2})$/.test(exifMeta.day)) {
      const y = Number(exifMeta.day.slice(0, 4));
      const m = Number(exifMeta.day.slice(5, 7));
      const d = Number(exifMeta.day.slice(8, 10));
      if (isValidCalendarYmd(y, m, d)) {
        const parsedTaken = exifMeta.takenAt ? new Date(exifMeta.takenAt) : null;
        const validTaken = parsedTaken && !Number.isNaN(parsedTaken.getTime()) ? parsedTaken : null;
        return {
          year: exifMeta.day.slice(0, 4),
          dateFolder: exifMeta.day,
          dateObj: validTaken || new Date(Date.UTC(y, m - 1, d, 12, 0, 0, 0)),
          takenAt: validTaken ? validTaken.toISOString() : null,
        };
      }
    }
    return tryParseDateFolder(exifMeta.takenAt || exifMeta.day);
  };

  // 1. Timezone-aware embedded EXIF / QuickTime capture time
  if (exifHasExplicitTz) {
    const exifRes = buildExifResult();
    if (exifRes) return exifRes;
  }

  // 2. Timezone-aware client `photoDate` (e.g., iOS PHAsset.creationDate `2026-12-05T17:30:00+08:00`)
  // takes priority over offset-less EXIF so UTC servers never shift local capture times.
  if (photoDateHasExplicitTz) {
    return parsedPhotoDate;
  }

  // 3. Offset-less embedded EXIF / QuickTime / MP4 mvhd capture time
  const exifRes = buildExifResult();
  if (exifRes) return exifRes;

  // 4. Non-TZ explicit `photoDate` (e.g., date-only `YYYY-MM-DD`)
  if (parsedPhotoDate) return parsedPhotoDate;

  // 5. Filename date pattern (screenshots, WhatsApp, Android exports without EXIF)
  const fileDate = extractDateFromFilename(originalName);
  if (fileDate && fileDate.day && /^(\d{4})-(\d{2})-(\d{2})$/.test(fileDate.day)) {
    const y = Number(fileDate.day.slice(0, 4));
    const m = Number(fileDate.day.slice(5, 7));
    const d = Number(fileDate.day.slice(8, 10));
    if (isValidCalendarYmd(y, m, d)) {
      const parsedTaken = fileDate.takenAt ? new Date(fileDate.takenAt) : null;
      const validTaken = parsedTaken && !Number.isNaN(parsedTaken.getTime()) ? parsedTaken : null;
      return {
        year: fileDate.day.slice(0, 4),
        dateFolder: fileDate.day,
        dateObj: validTaken || new Date(Date.UTC(y, m - 1, d, 12, 0, 0, 0)),
        takenAt: validTaken ? validTaken.toISOString() : null,
      };
    }
  }

  // 6. Fallback client/OS timestamp (`X-Created-At` / `body.createdAt`)
  const parsedCreatedAt = tryParseDateFolder(createdAt);
  if (parsedCreatedAt) return parsedCreatedAt;

  // 7. Server current time
  return parseDateFolder(null);
}

const TRANSIENT_LOCK_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function renameWithRetry(srcPath, destPath, maxAttempts = 6) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await fsp.rename(srcPath, destPath);
      return;
    } catch (err) {
      lastErr = err;
      if (!err || !TRANSIENT_LOCK_CODES.has(err.code) || attempt === maxAttempts) {
        throw err;
      }
      // Retry briefly when Windows Defender / Docker VirtioFS/9p holds a lock on newly written video files
      await sleep(120 * attempt);
    }
  }
  if (lastErr) throw lastErr;
}

async function ensureTargetDateDir(storageDir, year, dateFolder) {
  try {
    await fsp.mkdir(storageDir, { recursive: true });
  } catch (err) {
    if (err.code !== 'EEXIST') {
      console.warn(`[storage] Warning: could not ensure base storageDir ${storageDir}:`, err.message);
    }
  }

  const targetDir = path.join(storageDir, year, dateFolder);
  try {
    await fsp.mkdir(targetDir, { recursive: true });
  } catch {
    // If recursive mkdir failed (e.g. FUSE/rclone mounts failing on multi-level creation), create each step sequentially
    const yearDir = path.join(storageDir, year);
    await fsp.mkdir(yearDir, { recursive: true }).catch(() => {});
    await fsp.mkdir(targetDir, { recursive: true });
  }
  return targetDir;
}

async function resolveUniqueTargetPath(targetDir, safeName, actualHash) {
  const ext = path.extname(safeName);
  const stem = path.basename(safeName, ext);
  let finalFileName = safeName;
  let targetPath = path.join(targetDir, finalFileName);

  try {
    const existingStat = await fsp.stat(targetPath);
    if (existingStat.isFile()) {
      const existingDiskHash = await computeFileSha256(targetPath);
      if (existingDiskHash !== actualHash) {
        finalFileName = `${stem}_${actualHash.slice(0, 8)}${ext}`;
        targetPath = path.join(targetDir, finalFileName);
      }
    }
  } catch {
    // Target path does not exist yet
  }

  return { finalFileName, targetPath };
}

/**
 * Writes buffer to targetPath atomically when supported by the filesystem,
 * with Windows Defender / WSL2 lock retries and FUSE fallback.
 */
async function writePhotoFile(targetDir, targetPath, finalFileName, buffer) {
  const tmpPath = path.join(
    targetDir,
    `.${finalFileName}.${crypto.randomBytes(4).toString('hex')}.tmp`
  );

  try {
    const fileHandle = await fsp.open(tmpPath, 'w');
    try {
      await fileHandle.writeFile(buffer);
    } finally {
      await fileHandle.close();
    }
    await renameWithRetry(tmpPath, targetPath);
  } catch (err) {
    await fsp.unlink(tmpPath).catch(() => {});
    // Fallback to direct write if FUSE mount does not support atomic rename
    await fsp.writeFile(targetPath, buffer);
  }
}

function assertWithinQuota(hashIndex, quotaBytes, incomingBytes = 0, reservedBytes = 0) {
  const limit = Number(quotaBytes) || 0;
  if (limit <= 0) return null;
  const usage = hashIndex.getStorageUsage();
  const reserved = Math.max(0, Number(reservedBytes) || 0);
  const incoming = Math.max(0, Number(incomingBytes) || 0);
  if (usage.usedBytes + reserved + incoming > limit) {
    const err = new Error('Storage quota exceeded. Free up space or upgrade your storage plan.');
    err.statusCode = 507;
    err.upgradeRequired = true;
    err.storage = {
      ...usage,
      reservedBytes: reserved,
      quotaBytes: limit,
      remainingBytes: Math.max(0, limit - usage.usedBytes - reserved),
      upgradeRequired: true,
    };
    throw err;
  }
  return usage;
}

async function assertMinimumFreeDisk(storageDir, minFreeDiskBytes, incomingBytes = 0) {
  const minFree = Number(minFreeDiskBytes) || 0;
  if (minFree <= 0 || typeof fsp.statfs !== 'function') return;
  try {
    await fsp.mkdir(storageDir, { recursive: true });
    const fsStats = await fsp.statfs(storageDir);
    const blockSize = Number(fsStats.bsize) || 4096;
    const diskFreeBytes = (Number(fsStats.bavail) || 0) * blockSize;
    if (diskFreeBytes - (Number(incomingBytes) || 0) < minFree) {
      const err = new Error('Server disk free space is below the safety reserve.');
      err.statusCode = 507;
      throw err;
    }
  } catch (err) {
    if (err.statusCode === 507) throw err;
  }
}

const PROXY_FILENAME_PREFIX_RE = /(?:^|_)PHOTOHUB_PROXY_([a-f0-9]{8,64})/i;
const PROXY_MARKER_RE = /(?:PhotoHubProxy|PHOTOHUB_PROXY):([a-f0-9]{8,64})/i;
const inFlightUploadLocks = new Map();

/**
 * Serializes concurrent uploads of the exact same `(storageDir, sha256)` so simultaneous
 * requests from multiple devices/tabs deduplicate cleanly instead of racing on disk.
 */
async function withUploadHashLock(lockKey, fn) {
  const prev = inFlightUploadLocks.get(lockKey) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate, () => gate);
  inFlightUploadLocks.set(lockKey, tail);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (inFlightUploadLocks.get(lockKey) === tail) {
      inFlightUploadLocks.delete(lockKey);
    }
  }
}

async function readHeadAndTailSamples(filePath, sampleLimit = 256 * 1024) {
  let fh;
  try {
    fh = await fsp.open(filePath, 'r');
    const stat = await fh.stat();
    const size = stat.size || 0;
    if (size <= 0) return { head: Buffer.alloc(0), tail: Buffer.alloc(0) };
    const headLen = Math.min(size, sampleLimit);
    const head = Buffer.alloc(headLen);
    await fh.read(head, 0, headLen, 0);
    if (size <= sampleLimit) {
      return { head, tail: Buffer.alloc(0) };
    }
    const tailLen = Math.min(size - headLen, sampleLimit);
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, size - tailLen);
    return { head, tail };
  } catch {
    return { head: Buffer.alloc(0), tail: Buffer.alloc(0) };
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

function extractProxyHintHex(originalName, headBuf, tailBuf) {
  const base = path.basename(String(originalName || '').trim());
  const nameMatch = base.match(PROXY_FILENAME_PREFIX_RE);
  if (nameMatch && nameMatch[1]) {
    return nameMatch[1].toLowerCase();
  }
  for (const buf of [headBuf, tailBuf]) {
    if (!Buffer.isBuffer(buf) || buf.length === 0) continue;
    const latin = buf.toString('latin1');
    const markerMatch = latin.match(PROXY_MARKER_RE);
    if (markerMatch && markerMatch[1]) {
      return markerMatch[1].toLowerCase();
    }
  }
  return null;
}

async function detectUploadedProxyMaster({ originalName, headBuf, tailBuf, hashIndex }) {
  if (!hashIndex || typeof hashIndex.findByMasterHashPrefix !== 'function') return null;
  const hintHex = extractProxyHintHex(originalName, headBuf, tailBuf);
  if (!hintHex) return null;
  return hashIndex.findByMasterHashPrefix(hintHex);
}

/**
 * Stores a photo buffer into STORAGE_DIR/YYYY/YYYY-MM-DD/<filename>,
 * verifies its SHA-256 on disk, and updates the HashIndex.
 * Works regardless of whether the Apple Shortcut includes a Delete step or Hash step.
 */
function normalizeClientHashAndCheckStrict(expectedHash, actualHash, strictChecksum) {
  const cleanClientHash =
    expectedHash && typeof expectedHash === 'string'
      ? expectedHash.trim().toLowerCase()
      : '';

  if (strictChecksum && cleanClientHash && actualHash !== cleanClientHash) {
    const err = new Error(
      `Checksum mismatch: expected ${cleanClientHash}, got ${actualHash}`
    );
    err.statusCode = 422;
    throw err;
  }
  return cleanClientHash;
}

async function checkProxyAndDuplicate({
  actualHash,
  cleanClientHash,
  strictChecksum,
  originalName,
  headBuf,
  tailBuf,
  hashIndex,
  isFavorite = false,
}) {
  // 1. Proxy guard: never store a known proxy hash or PhotoHub-tagged compressed proxy as a new master original
  const proxyCheck = await hashIndex.lookup(actualHash, { allowStatFastPath: true });
  if (proxyCheck.status === 'proxy' && proxyCheck.record) {
    if (isFavorite && !proxyCheck.record.isFavorite && typeof hashIndex.setFavorite === 'function') {
      await hashIndex.setFavorite(proxyCheck.masterHash, true);
    }
    return {
      success: true,
      backedUp: true,
      canDelete: false,
      canReplaceWithProxy: false,
      checksumVerified: false,
      deduplicated: true,
      isDuplicate: true,
      isProxy: true,
      skipped: true,
      status: 'existing_proxy',
      message: 'Proxy media skipped; original already stored.',
      hash: actualHash,
      masterHash: proxyCheck.masterHash,
      serverSha256: proxyCheck.masterHash,
      savedPath: proxyCheck.record.relativePath,
      originalName: proxyCheck.record.originalName,
      size: proxyCheck.record.size,
    };
  }

  const taggedProxyMaster = await detectUploadedProxyMaster({
    originalName,
    headBuf,
    tailBuf,
    hashIndex,
  });
  if (taggedProxyMaster && taggedProxyMaster.record) {
    return {
      success: true,
      backedUp: true,
      canDelete: false,
      canReplaceWithProxy: false,
      checksumVerified: false,
      deduplicated: true,
      isDuplicate: true,
      isProxy: true,
      skipped: true,
      status: 'existing_proxy',
      message: 'Proxy media skipped; original already stored.',
      hash: actualHash,
      masterHash: taggedProxyMaster.masterHash,
      serverSha256: taggedProxyMaster.masterHash,
      savedPath: taggedProxyMaster.record.relativePath,
      originalName: taggedProxyMaster.record.originalName,
      size: taggedProxyMaster.record.size,
    };
  }

  // 2. Duplicate check: check both actual uploaded file hash and optional client hash
  const existingRecord =
    (await hashIndex.verifyExisting(actualHash)) ||
    (!strictChecksum && cleanClientHash
      ? await hashIndex.verifyExisting(cleanClientHash)
      : null);

  if (existingRecord) {
    // Also alias cleanClientHash if not yet recorded so future /api/check/:hash calls hit immediately
    if (cleanClientHash && cleanClientHash !== existingRecord.hash) {
      await hashIndex.set(cleanClientHash, existingRecord);
    }
    if (isFavorite && !existingRecord.isFavorite && typeof hashIndex.setFavorite === 'function') {
      await hashIndex.setFavorite(existingRecord.hash || actualHash, true);
      existingRecord.isFavorite = true;
    }
    const isProtectedOriginal = Boolean(existingRecord.keepOriginalOnDevice);
    return {
      success: true,
      backedUp: true,
      canDelete: !isProtectedOriginal,
      canReplaceWithProxy: !isProtectedOriginal,
      isProtectedOriginal,
      keepOriginalOnDevice: isProtectedOriginal,
      isFavorite: Boolean(existingRecord.isFavorite),
      checksumVerified: true,
      deduplicated: true,
      isDuplicate: true,
      status: 'duplicate_verified',
      message: 'Photo already exists on server and passed disk verification.',
      hash: actualHash,
      serverSha256: actualHash,
      savedPath: existingRecord.relativePath,
      originalName: existingRecord.originalName,
      size: existingRecord.size,
      photoDate: existingRecord.photoDate,
    };
  }

  return null;
}

function buildUploadResult(record, { actualHash, storageType = null, storageState = null, safeToDeleteLocal = null }) {
  const isS3 = storageType === 's3';
  const effectiveState = storageState || (record && record.storageState) || 'synced';
  const isStaged = effectiveState !== 'synced';
  const effectiveSafeToDelete =
    safeToDeleteLocal !== null ? Boolean(safeToDeleteLocal) : !isStaged;
  const result = {
    success: true,
    backedUp: true,
    canDelete: effectiveSafeToDelete,
    canReplaceWithProxy: effectiveSafeToDelete,
    safeToDeleteLocal: effectiveSafeToDelete,
    storageState: effectiveState,
    checksumVerified: true,
    isDuplicate: false,
    status: isStaged ? 'staged_verified' : 'stored_verified',
    message: isStaged
      ? 'Photo staged on VPS SSD and queued for S3 sync.'
      : isS3
        ? 'Photo backed up and verified in S3 object storage.'
        : 'Photo backed up and verified on disk.',
    hash: actualHash,
    serverSha256: actualHash,
    savedPath: record.relativePath,
    originalName: record.originalName,
    size: record.size,
    photoDate: record.photoDate,
    locationLabel: record.locationLabel || null,
    gpsLat: record.gpsLat,
    gpsLng: record.gpsLng,
    isFavorite: Boolean(record.isFavorite),
  };
  if (isS3) {
    result.storageType = 's3';
    result.storageBackend = 's3';
  }
  return result;
}

async function storeToS3AndIndex({
  s3Config,
  folderName,
  year,
  dateFolder,
  takenAt,
  exifMeta,
  geo,
  safeName,
  mimeType,
  actualHash,
  cleanClientHash,
  totalBytes,
  hashIndex,
  uploadToS3,
  stageToSsd = null,
  ssdBufferService = null,
  stagingDrainWorker = null,
  isFavorite = false,
}) {
  const objectKey = buildS3ObjectKey({
    folderName,
    year,
    dateFolder,
    hash: actualHash,
    fileName: safeName,
    prefix: s3Config.prefix,
  });

  const useSsdStaging = Boolean(
    ssdBufferService && ssdBufferService.enabled && typeof stageToSsd === 'function'
  );

  if (useSsdStaging) {
    await stageToSsd(objectKey);
  } else {
    await uploadToS3(objectKey, mimeType || 'application/octet-stream');

    const head = await headS3Object({ s3Config, objectKey });
    if (head.exists && head.size > 0 && head.size !== totalBytes) {
      const err = new Error('S3 verification failed: stored object size mismatch');
      err.statusCode = 502;
      throw err;
    }
  }

  const nowIso = new Date().toISOString();
  const entryData = {
    hash: actualHash,
    diskHash: actualHash,
    storageType: 's3',
    storageBackend: 's3',
    storageState: useSsdStaging ? 'staged' : 'synced',
    stagingPath: useSsdStaging ? objectKey : null,
    syncAttempts: 0,
    syncNextRetryAt: null,
    syncLastError: null,
    syncedAt: useSsdStaging ? null : nowIso,
    relativePath: objectKey,
    originalName: safeName,
    size: totalBytes,
    mtimeMs: Date.now(),
    photoDate: dateFolder,
    takenAt: takenAt || (exifMeta && exifMeta.takenAt) || null,
    cameraModel: geo.cameraModel,
    gpsLat: geo.gpsLat,
    gpsLng: geo.gpsLng,
    locationLabel: geo.locationLabel,
    _exifScanned: true,
    _exifVersion: EXIF_SCHEMA_VERSION,
    isFavorite: Boolean(isFavorite),
    favoritedAt: isFavorite ? nowIso : null,
    uploadedAt: nowIso,
  };

  const record = await hashIndex.set(actualHash, entryData);
  if (cleanClientHash && cleanClientHash !== actualHash) {
    await hashIndex.set(cleanClientHash, entryData);
  }

  if (useSsdStaging && stagingDrainWorker) {
    stagingDrainWorker.nudge();
  }

  return buildUploadResult(record, {
    actualHash,
    storageType: 's3',
    storageState: useSsdStaging ? 'staged' : 'synced',
    safeToDeleteLocal: useSsdStaging ? false : hashIndex.computeSafeToDeleteLocal(record),
  });
}

async function verifyDiskAndIndex({
  storageDir,
  year,
  dateFolder,
  dateObj,
  takenAt,
  exifMeta,
  geo,
  safeName,
  actualHash,
  cleanClientHash,
  totalBytes,
  hashIndex,
  commitToDisk,
  isFavorite = false,
}) {
  const targetDir = await ensureTargetDateDir(storageDir, year, dateFolder);
  const { finalFileName, targetPath } = await resolveUniqueTargetPath(targetDir, safeName, actualHash);

  await commitToDisk(targetDir, targetPath, finalFileName);

  // Preserve original photo timestamp on the file if supported
  try {
    await fsp.utimes(targetPath, dateObj, dateObj);
  } catch {
    // Ignore timestamp errors on FUSE/gdrive filesystems
  }

  // Read back the saved file from disk and verify SHA-256 & byte size
  const writtenStat = await fsp.stat(targetPath);
  const diskHash = await computeFileSha256(targetPath);

  if (writtenStat.size !== totalBytes || diskHash !== actualHash) {
    await fsp.unlink(targetPath).catch(() => {});
    const err = new Error('Disk verification failed after writing file');
    err.statusCode = 500;
    throw err;
  }

  const relativePath = path
    .relative(storageDir, targetPath)
    .split(path.sep)
    .join('/');

  const entryData = {
    hash: actualHash,
    diskHash: actualHash,
    relativePath,
    originalName: finalFileName,
    size: writtenStat.size,
    mtimeMs: writtenStat.mtimeMs,
    photoDate: dateFolder,
    takenAt: takenAt || (exifMeta && exifMeta.takenAt) || null,
    cameraModel: geo.cameraModel,
    gpsLat: geo.gpsLat,
    gpsLng: geo.gpsLng,
    locationLabel: geo.locationLabel,
    _exifScanned: true,
    _exifVersion: EXIF_SCHEMA_VERSION,
    isFavorite: Boolean(isFavorite),
    favoritedAt: isFavorite ? new Date().toISOString() : null,
    uploadedAt: new Date().toISOString(),
  };

  const record = await hashIndex.set(actualHash, entryData);

  // If iOS Shortcut generated a pre-transcode hash (e.g. HEIC hash before iOS converted to JPEG),
  // index that client hash too so /api/check/:hash recognizes it on future runs!
  if (cleanClientHash && cleanClientHash !== actualHash) {
    await hashIndex.set(cleanClientHash, entryData);
  }

  return buildUploadResult(record, { actualHash });
}

async function storeAndVerifyPhoto({
  buffer,
  originalName,
  mimeType,
  photoDate = '',
  createdAt = '',
  expectedHash,
  strictChecksum = false,
  storageDir,
  hashIndex,
  quotaBytes = 0,
  minFreeDiskBytes = 0,
  gpsLat = null,
  gpsLng = null,
  locationLabel = null,
  isFavorite = false,
  s3Config = null,
  homeNodeConfig = null,
  ownerUserId = null,
  folderName = null,
  quotaReservationService = null,
  ssdBufferService = null,
  stagingDrainWorker = null,
}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    const err = new Error('Uploaded photo buffer is empty');
    err.statusCode = 400;
    throw err;
  }

  const actualHash = computeBufferSha256(buffer);
  const cleanClientHash = normalizeClientHashAndCheckStrict(expectedHash, actualHash, strictChecksum);

  return withUploadHashLock(`${storageDir}|${actualHash}`, async () => {
    const headBuf = buffer.subarray(0, Math.min(buffer.length, 256 * 1024));
    const tailBuf =
      buffer.length > 256 * 1024
        ? buffer.subarray(Math.max(256 * 1024, buffer.length - 256 * 1024))
        : Buffer.alloc(0);

    const earlyResult = await checkProxyAndDuplicate({
      actualHash,
      cleanClientHash,
      strictChecksum,
      originalName,
      headBuf,
      tailBuf,
      hashIndex,
      isFavorite,
    });
    if (earlyResult) return earlyResult;

    const scopeKey = folderName || '__ROOT__';
    const reservationId = `buf_${actualHash}_${crypto.randomBytes(4).toString('hex')}`;
    let reservation = null;
    if (quotaReservationService && quotaBytes > 0) {
      const usage = hashIndex.getStorageUsage();
      reservation = quotaReservationService.reserve({
        scopeKey,
        reservationId,
        bytes: buffer.length,
        usedBytes: usage.usedBytes,
        quotaBytes,
      });
    } else {
      assertWithinQuota(hashIndex, quotaBytes, buffer.length);
    }

    try {
      const useS3 = Boolean(s3Config && isS3Configured(s3Config));
      if (!useS3) {
        await assertMinimumFreeDisk(storageDir, minFreeDiskBytes, buffer.length);
      }

      const exifMeta = parseMediaExifFromBuffer(buffer);
      const { year, dateFolder, dateObj, takenAt } = resolveCaptureDate({
        exifMeta,
        photoDate,
        originalName,
        createdAt,
      });
      const geo = resolveGeoFields({ exifMeta, gpsLat, gpsLng, locationLabel });
      const safeName = sanitizeFilename(originalName, mimeType, actualHash);

      if (useS3) {
        return await storeToS3AndIndex({
          s3Config,
          folderName,
          year,
          dateFolder,
          takenAt,
          exifMeta,
          geo,
          safeName,
          mimeType,
          actualHash,
          cleanClientHash,
          totalBytes: buffer.length,
          hashIndex,
          isFavorite,
          uploadToS3: (objectKey, contentType) =>
            putS3Buffer({ s3Config, objectKey, buffer, contentType }),
          stageToSsd:
            ssdBufferService && ssdBufferService.enabled
              ? (objectKey) => ssdBufferService.writeBufferToStaging({ s3Key: objectKey, buffer })
              : null,
          ssdBufferService,
          stagingDrainWorker,
        });
      }

      return await verifyDiskAndIndex({
        storageDir,
        year,
        dateFolder,
        dateObj,
        takenAt,
        exifMeta,
        geo,
        safeName,
        actualHash,
        cleanClientHash,
        totalBytes: buffer.length,
        hashIndex,
        isFavorite,
        commitToDisk: (targetDir, targetPath, finalFileName) =>
          writePhotoFile(targetDir, targetPath, finalFileName, buffer),
      });
    } finally {
      if (reservation) reservation.release();
    }
  });
}

/**
 * Finalizes an already-staged upload file on disk (used by both raw streaming uploads and
 * resumable chunked 4K video uploads): enforces strict checksum, proxy/duplicate guards,
 * quota/disk limits, moves to YYYY/YYYY-MM-DD, verifies disk SHA-256, extracts EXIF/GPS,
 * and registers in `hashIndex`.
 */
async function finalizeStagedUpload({
  stagingPath,
  totalBytes,
  actualHash,
  originalName,
  mimeType,
  photoDate = '',
  createdAt = '',
  expectedHash,
  strictChecksum = false,
  storageDir,
  hashIndex,
  quotaBytes = 0,
  minFreeDiskBytes = 0,
  gpsLat = null,
  gpsLng = null,
  locationLabel = null,
  isFavorite = false,
  s3Config = null,
  homeNodeConfig = null,
  ownerUserId = null,
  folderName = null,
  quotaReservationService = null,
  reservationId = null,
  ssdBufferService = null,
  stagingDrainWorker = null,
}) {
  const cleanClientHash = normalizeClientHashAndCheckStrict(expectedHash, actualHash, strictChecksum);

  return withUploadHashLock(`${storageDir}|${actualHash}`, async () => {
    const { head, tail } = await readHeadAndTailSamples(stagingPath);
    const earlyResult = await checkProxyAndDuplicate({
      actualHash,
      cleanClientHash,
      strictChecksum,
      originalName,
      headBuf: head,
      tailBuf: tail,
      hashIndex,
      isFavorite,
    });
    if (earlyResult) {
      await fsp.unlink(stagingPath).catch(() => {});
      return earlyResult;
    }

    const useS3 = Boolean(s3Config && isS3Configured(s3Config));
    const scopeKey = folderName || '__ROOT__';
    const otherReserved = quotaReservationService
      ? quotaReservationService.getReservedBytes(scopeKey, { excludeReservationId: reservationId })
      : 0;
    assertWithinQuota(hashIndex, quotaBytes, totalBytes, otherReserved);
    if (!useS3) {
      await assertMinimumFreeDisk(storageDir, minFreeDiskBytes, totalBytes);
    }

    const exifMeta =
      (await readMediaExifMetadata(stagingPath)) ||
      parseMediaExifFromBuffer(head);
    const { year, dateFolder, dateObj, takenAt } = resolveCaptureDate({
      exifMeta,
      photoDate,
      originalName,
      createdAt,
    });
    const geo = resolveGeoFields({ exifMeta, gpsLat, gpsLng, locationLabel });
    const safeName = sanitizeFilename(originalName, mimeType, actualHash);

    const useHomeNode = Boolean(homeNodeConfig);
    if (useHomeNode) {
      const nodePath = normalizeHomeNodePath(
        folderName,
        buildS3ObjectKey({
          folderName,
          year,
          dateFolder,
          hash: actualHash,
          fileName: safeName,
          prefix: '',
        })
      );
      try {
        await putStreamToHomeNode({
          config: homeNodeConfig,
          nodePath,
          userFolder: folderName,
          readableStream: fs.createReadStream(stagingPath),
          contentLength: totalBytes,
          contentType: mimeType || 'application/octet-stream',
          expectedHash: actualHash,
        });
      } finally {
        await fsp.unlink(stagingPath).catch(() => {});
      }
      const record = await hashIndex.set(actualHash, {
        hash: actualHash,
        diskHash: actualHash,
        storageType: 'home_node',
        storageBackend: 'home_node',
        ownerUserId: ownerUserId || null,
        nodePath,
        relativePath: nodePath,
        originalName: safeName,
        size: totalBytes,
        photoDate: dateFolder,
        takenAt: takenAt || null,
        cameraModel: (exifMeta && exifMeta.cameraModel) || null,
        gpsLat: geo.gpsLat,
        gpsLng: geo.gpsLng,
        locationLabel: geo.locationLabel,
        isFavorite: Boolean(isFavorite),
        favoritedAt: isFavorite ? new Date().toISOString() : null,
        uploadedAt: new Date().toISOString(),
      });
      return {
        success: true,
        status: 'stored_verified',
        deduplicated: false,
        checksumVerified: true,
        canDelete: true,
        canReplaceWithProxy: true,
        hash: actualHash,
        serverSha256: actualHash,
        savedPath: nodePath,
        nodePath,
        size: totalBytes,
        storageType: 'home_node',
        storageBackend: 'home_node',
        photoDate: record.photoDate,
        takenAt: record.takenAt || null,
        originalName: record.originalName,
      };
    }

    if (useS3) {
      return storeToS3AndIndex({
        s3Config,
        folderName,
        year,
        dateFolder,
        takenAt,
        exifMeta,
        geo,
        safeName,
        mimeType,
        actualHash,
        cleanClientHash,
        totalBytes,
        hashIndex,
        isFavorite,
        uploadToS3: async (objectKey, contentType) => {
          try {
            await uploadFileToS3({ s3Config, objectKey, filePath: stagingPath, contentType });
          } finally {
            await fsp.unlink(stagingPath).catch(() => {});
          }
        },
        stageToSsd:
          ssdBufferService && ssdBufferService.enabled
            ? async (objectKey) => {
                try {
                  await ssdBufferService.ingestFileToStaging({
                    s3Key: objectKey,
                    sourceFilePath: stagingPath,
                  });
                } catch (err) {
                  await fsp.unlink(stagingPath).catch(() => {});
                  throw err;
                }
              }
            : null,
        ssdBufferService,
        stagingDrainWorker,
      });
    }

    return verifyDiskAndIndex({
      storageDir,
      year,
      dateFolder,
      dateObj,
      takenAt,
      exifMeta,
      geo,
      safeName,
      actualHash,
      cleanClientHash,
      totalBytes,
      hashIndex,
      isFavorite,
      commitToDisk: async (_targetDir, targetPath) => {
        try {
          await renameWithRetry(stagingPath, targetPath);
        } catch {
          await fsp.copyFile(stagingPath, targetPath);
          await fsp.unlink(stagingPath).catch(() => {});
        }
      },
    });
  });
}

/**
 * Streams a raw binary upload directly into a temporary file inside `storageDir` while
 * computing SHA-256 on the fly — preventing 100MB+–multi-GB video RAM spikes and post-100% HDD stalls.
 */
async function storeAndVerifyStream({
  req,
  originalName,
  mimeType,
  photoDate = '',
  createdAt = '',
  expectedHash,
  strictChecksum = false,
  storageDir,
  hashIndex,
  quotaBytes = 0,
  minFreeDiskBytes = 0,
  maxFileSizeBytes = 0,
  gpsLat = null,
  gpsLng = null,
  locationLabel = null,
  isFavorite = false,
  s3Config = null,
  homeNodeConfig = null,
  ownerUserId = null,
  folderName = null,
  quotaReservationService = null,
  ssdBufferService = null,
  stagingDrainWorker = null,
}) {
  if (req && req.socket && typeof req.socket.setTimeout === 'function') {
    req.socket.setTimeout(0);
  }
  const useS3 = Boolean(s3Config && isS3Configured(s3Config));
  const useSsdBuffer = Boolean(useS3 && ssdBufferService && ssdBufferService.enabled);
  const stagingBaseDir = useSsdBuffer
    ? ssdBufferService.stagingTmpDir
    : useS3
      ? path.join(os.tmpdir(), 'photohub-s3-staging')
      : storageDir;
  await fsp.mkdir(stagingBaseDir, { recursive: true });

  const declaredLen = Number(req.headers && req.headers['content-length']);
  if (maxFileSizeBytes > 0 && Number.isFinite(declaredLen) && declaredLen > maxFileSizeBytes) {
    const err = new Error('Uploaded file exceeds maximum upload size');
    err.statusCode = 413;
    throw err;
  }
  if (useSsdBuffer) {
    await ssdBufferService.assertStagingCapacity(
      Number.isFinite(declaredLen) && declaredLen > 0 ? declaredLen : 0
    );
  }

  // Reserve declared Content-Length up front (skipping if client sent expectedHash that already exists as a duplicate!)
  const scopeKey = folderName || '__ROOT__';
  const reservationId = `str_${process.pid}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  let reservation = null;
  const cleanExpectedHash =
    expectedHash && typeof expectedHash === 'string'
      ? expectedHash.trim().toLowerCase()
      : '';
  let isKnownDuplicate = false;
  if (cleanExpectedHash.length === 64 && hashIndex) {
    const existing = await hashIndex.lookup(cleanExpectedHash, { allowStatFastPath: true });
    if (existing && existing.status !== 'missing') {
      isKnownDuplicate = true;
    }
  }
  if (
    quotaReservationService &&
    quotaBytes > 0 &&
    !isKnownDuplicate &&
    Number.isFinite(declaredLen) &&
    declaredLen > 0
  ) {
    const usage = hashIndex.getStorageUsage();
    reservation = quotaReservationService.reserve({
      scopeKey,
      reservationId,
      bytes: declaredLen,
      usedBytes: usage.usedBytes,
      quotaBytes,
    });
  }

  const stagingPath = path.join(
    stagingBaseDir,
    `.upload_${process.pid}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.tmp`
  );

  let totalBytes = 0;
  let streamCompleted = false;
  const hasher = crypto.createHash('sha256');
  const streamCheckQuota = !isKnownDuplicate && quotaBytes > 0 && (!Number.isFinite(declaredLen) || declaredLen <= 0);
  const baseUsedForStream = streamCheckQuota ? hashIndex.getStorageUsage().usedBytes : 0;

  try {
    await new Promise((resolve, reject) => {
      const ws = fs.createWriteStream(stagingPath, { highWaterMark: 256 * 1024 });
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        req.unpipe(ws);
        ws.destroy();
        if (useSsdBuffer && err && err.code === 'ENOSPC') {
          const e = new Error(
            'VPS staging buffer is full or reserved disk threshold reached. Retry after S3 sync catches up.'
          );
          e.statusCode = 507;
          e.code = 'STAGING_BUFFER_FULL';
          reject(e);
          return;
        }
        reject(err);
      };

      const onAborted = () => {
        const abortErr = new Error('request aborted');
        abortErr.statusCode = 400;
        fail(abortErr);
      };

      ws.on('error', fail);
      req.on('aborted', onAborted);
      req.on('error', fail);
      req.on('close', () => {
        if (!settled && !req.complete) {
          onAborted();
        }
      });
      req.on('data', (chunk) => {
        totalBytes += chunk.length;
        if (maxFileSizeBytes > 0 && totalBytes > maxFileSizeBytes) {
          const err = new Error('Uploaded file exceeds maximum upload size');
          err.statusCode = 413;
          fail(err);
          return;
        }
        if (useSsdBuffer && ssdBufferService._stagingBytes + totalBytes > ssdBufferService.stagingMaxBytes) {
          const err = new Error(
            'VPS staging buffer is full or reserved disk threshold reached. Retry after S3 sync catches up.'
          );
          err.statusCode = 507;
          err.code = 'STAGING_BUFFER_FULL';
          fail(err);
          return;
        }
        if (streamCheckQuota) {
          const otherReserved = quotaReservationService
            ? quotaReservationService.getReservedBytes(scopeKey, { excludeReservationId: reservationId })
            : 0;
          if (baseUsedForStream + otherReserved + totalBytes > quotaBytes) {
            const err = new Error('Storage quota exceeded. Free up space or upgrade your storage plan.');
            err.statusCode = 507;
            err.upgradeRequired = true;
            err.storage = {
              usedBytes: baseUsedForStream,
              reservedBytes: otherReserved,
              quotaBytes,
              remainingBytes: Math.max(0, quotaBytes - baseUsedForStream - otherReserved),
              upgradeRequired: true,
            };
            fail(err);
            return;
          }
        }
        hasher.update(chunk);
      });
      ws.on('finish', () => {
        if (settled) return;
        settled = true;
        streamCompleted = true;
        resolve();
      });
      req.pipe(ws);
    });

    if (!streamCompleted || totalBytes === 0) {
      const err = new Error(
        'No photo file received. In Apple Shortcuts, use "Form" with a File field named "photo" or "File" request body.'
      );
      err.statusCode = 400;
      throw err;
    }

    const actualHash = hasher.digest('hex');
    return await finalizeStagedUpload({
      stagingPath,
      totalBytes,
      actualHash,
      originalName,
      mimeType,
      photoDate,
      createdAt,
      expectedHash,
      strictChecksum,
      storageDir,
      hashIndex,
      quotaBytes,
      minFreeDiskBytes,
      gpsLat,
      gpsLng,
      locationLabel,
      isFavorite,
      s3Config,
      folderName,
      quotaReservationService,
      reservationId,
      ssdBufferService,
      stagingDrainWorker,
    });
  } catch (err) {
    await fsp.unlink(stagingPath).catch(() => {});
    throw err;
  } finally {
    if (reservation) reservation.release();
  }
}

module.exports = {
  storeAndVerifyPhoto,
  storeAndVerifyStream,
  finalizeStagedUpload,
  assertWithinQuota,
  assertMinimumFreeDisk,
  sanitizeFilename,
  extractProxyHintHex,
  parseDateFolder,
  resolveCaptureDate,
  resolveGeoFields,
};
