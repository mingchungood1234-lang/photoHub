/**
 * PHOTO & VIDEO UPLOAD CONTROLLER (Direct VPS & S3 Presigned Flows)
 *
 * Where this belongs: `src/controllers/uploadController.js`.
 * Called by: `src/routes/uploadRoutes.js`:
 *   - `uploadDirect`  (`POST /api/upload` after `uploadMiddleware` parses `req.files` or raw `req.body` Buffer)
 *   - `presignUpload` (`POST /api/upload/presign` — checks duplicates/quota & returns temporary S3 PUT URL)
 *   - `confirmUpload` (`POST /api/upload/confirm` — verifies S3 object SHA-256 & records it in `hashIndex`)
 * Calls: `services/storageService.js` (saves & SHA-256 verifies on disk) and `services/s3Service.js`.
 */

const path = require('path');
const crypto = require('crypto');
const { Readable, Transform } = require('stream');
const {
  MOTION_SCAN_MAX_BYTES,
  VALID_MOTION_PHOTO_FORMATS,
  detectMotionPhotoFromBuffer,
  detectMotionPhotoFromHeadAndTail,
} = require('../services/motionPhotoService');
const {
  storeAndVerifyPhoto,
  storeAndVerifyStream,
  assertWithinQuota,
  sanitizeFilename,
  resolveCaptureDate,
  resolveGeoFields,
  extractProxyHintHex,
} = require('../services/storageService');
const {
  isS3Configured,
  isPrimaryS3Backend,
  buildS3ObjectKey,
  createPresignedUrl,
  createMultipartUpload,
  presignUploadPart,
  completeMultipartUpload,
  abortMultipartUpload,
  headS3Object,
  verifyS3ObjectChecksum,
  deleteS3Object,
} = require('../services/s3Service');
const {
  canUseHomeNode,
  normalizeHomeNodePath,
  resolveUploadBackend,
  putStreamToHomeNode,
  deleteFromHomeNode,
  createGatewayPutToken,
  verifyGatewayPutToken,
} = require('../services/homeNodeService');
const { safeDecodeURIComponent } = require('../middleware/securityMiddleware');

function parseFavoriteFlag(raw) {
  if (raw === true || raw === 1) return true;
  const s = String(raw ?? '').trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes';
}

function createUploadController({
  config,
  contextService,
  proxyQueue = null,
  chunkedUploadService = null,
  quotaReservationService = null,
  pendingS3UploadStore = null,
  ssdBufferService = null,
  stagingDrainWorker = null,
}) {
  function getPrimaryS3Config() {
    if (isPrimaryS3Backend(config)) return config.s3;
    if (config && config.ssdBuffer && config.ssdBuffer.enabled && isS3Configured(config.s3)) {
      return config.s3;
    }
    return null;
  }
  function parseMotionPhotoFields(req, bodyObj = null) {
    const body = bodyObj && typeof bodyObj === 'object' ? bodyObj : (req && req.body && typeof req.body === 'object' ? req.body : {});
    const isMotionPhoto = parseFavoriteFlag(
      body.isMotionPhoto ?? (req && req.headers && req.headers['x-is-motion-photo'])
    );
    const rawFmt = String(body.motionPhotoFormat ?? (req && req.headers && req.headers['x-motion-photo-format']) ?? '')
      .trim()
      .toLowerCase();
    const motionPhotoFormat = VALID_MOTION_PHOTO_FORMATS.has(rawFmt) ? rawFmt : null;
    return { isMotionPhoto, motionPhotoFormat };
  }
  function createMotionHeaderTapStream(mimeType, fileName) {
    const lowerMime = String(mimeType || '').toLowerCase();
    const lowerName = String(fileName || '').toLowerCase();
    const shouldScan =
      lowerMime.includes('jpeg') ||
      lowerMime.includes('jpg') ||
      lowerMime.includes('heic') ||
      lowerMime.includes('heif') ||
      lowerMime.includes('avif') ||
      /\.(?:jpe?g|heic|heif|avif)$/i.test(lowerName);
    const headChunks = [];
    let headCollected = 0;
    // Rolling tail buffer keeps the last MOTION_SCAN_MAX_BYTES without buffering large files in RAM
    let tailBuf = Buffer.alloc(0);
    let totalBytes = 0;
    const tap = new Transform({
      transform(chunk, _enc, cb) {
        if (shouldScan && chunk && chunk.length > 0) {
          totalBytes += chunk.length;
          if (headCollected < MOTION_SCAN_MAX_BYTES) {
            const remaining = MOTION_SCAN_MAX_BYTES - headCollected;
            const part = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
            headChunks.push(Buffer.from(part));
            headCollected += part.length;
          }
          if (chunk.length >= MOTION_SCAN_MAX_BYTES) {
            tailBuf = Buffer.from(chunk.subarray(chunk.length - MOTION_SCAN_MAX_BYTES));
          } else {
            const combined = tailBuf.length > 0 ? Buffer.concat([tailBuf, chunk]) : Buffer.from(chunk);
            tailBuf =
              combined.length > MOTION_SCAN_MAX_BYTES
                ? combined.subarray(combined.length - MOTION_SCAN_MAX_BYTES)
                : combined;
          }
        }
        cb(null, chunk);
      },
    });
    tap.getDetection = () => {
      if (!shouldScan || headChunks.length === 0) {
        return { isMotionPhoto: false, motionPhotoFormat: null };
      }
      const head = Buffer.concat(headChunks, headCollected);
      const tail = tailBuf.length > 0 ? tailBuf : head;
      return detectMotionPhotoFromHeadAndTail(head, tail, totalBytes || head.length);
    };
    return tap;
  }
  function mergeMotionMeta(explicitMeta, detectedMeta) {
    const isMotionPhoto = Boolean(
      (explicitMeta && explicitMeta.isMotionPhoto) || (detectedMeta && detectedMeta.isMotionPhoto)
    );
    const motionPhotoFormat =
      (detectedMeta && detectedMeta.motionPhotoFormat) ||
      (explicitMeta && explicitMeta.motionPhotoFormat) ||
      null;
    return { isMotionPhoto, motionPhotoFormat };
  }
  async function applyMotionPhotoMetadata(hashIndex, hash, motionMeta) {
    if (!hashIndex || !hash || !motionMeta || !motionMeta.isMotionPhoto) return;
    const norm = String(hash).trim().toLowerCase();
    const existing = hashIndex.records && hashIndex.records.get(norm);
    if (!existing) return;
    await hashIndex.set(norm, {
      ...existing,
      isMotionPhoto: true,
      motionPhotoFormat: motionMeta.motionPhotoFormat || existing.motionPhotoFormat || null,
    });
  }
  function parseLivePhotoFields(req, bodyObj = null) {
    const body = bodyObj && typeof bodyObj === 'object' ? bodyObj : (req && req.body && typeof req.body === 'object' ? req.body : {});
    const rawContentId =
      body.contentIdentifier ?? (req && req.headers && req.headers['x-content-identifier']) ?? '';
    const contentIdentifier = String(rawContentId || '').trim().slice(0, 160) || null;
    const rawGroup = body.liveGroupId ?? (req && req.headers && req.headers['x-live-group-id']) ?? '';
    const liveGroupId = String(rawGroup || '').trim().slice(0, 160) || contentIdentifier;
    if (!liveGroupId) {
      return { liveGroupId: null, assetRole: null, contentIdentifier: null };
    }
    const rawRole = String(body.assetRole ?? (req && req.headers && req.headers['x-asset-role']) ?? 'primary')
      .trim()
      .toLowerCase();
    const contentType = String(
      body.mimeType || body.contentType || (req && req.headers && req.headers['content-type']) || ''
    )
      .trim()
      .toLowerCase();
    const isExplicitImageMime = contentType.startsWith('image/');
    const assetRole = rawRole === 'paired_video' && !isExplicitImageMime ? 'paired_video' : 'primary';
    return { liveGroupId, assetRole, contentIdentifier };
  }
  async function applyLivePhotoMetadata(hashIndex, hash, liveMeta) {
    if (!hashIndex || !hash || !liveMeta || (!liveMeta.liveGroupId && !liveMeta.contentIdentifier)) return;
    const norm = String(hash).trim().toLowerCase();
    const existing = hashIndex.records && hashIndex.records.get(norm);
    if (!existing) return;
    await hashIndex.set(norm, {
      ...existing,
      liveGroupId: liveMeta.liveGroupId || liveMeta.contentIdentifier,
      ...(liveMeta.contentIdentifier ? { contentIdentifier: liveMeta.contentIdentifier } : {}),
      assetRole: liveMeta.assetRole || 'primary',
    });
  }
  function maybeEnqueueAutoProxy({ req, result, hashIndex, storageDir, folderName, source = 'upload' }) {
    if (!proxyQueue || !result || !result.success || result.isProxy || !result.hash) {
      return false;
    }
    const skipHeader = String((req && req.headers && req.headers['x-skip-auto-proxy']) || '').trim();
    if (skipHeader === '1' || skipHeader.toLowerCase() === 'true') {
      return false;
    }
    // Auto-generate server proxies for Web & Chunked Web uploads (or when explicitly requested);
    // mobile apps (iOS/Android) already generate & register their own optimized proxies.
    const explicitSource = String((req && req.headers && req.headers['x-upload-source']) || '').trim().toLowerCase();
    const explicitAuto = String((req && req.headers && req.headers['x-auto-proxy']) || '').trim().toLowerCase();
    const isWebUpload =
      explicitSource === 'web' ||
      explicitSource === 'chunked-web' ||
      source === 'chunked-web' ||
      explicitAuto === '1' ||
      explicitAuto === 'true';
    if (!isWebUpload) {
      return false;
    }
    return proxyQueue.enqueue({
      hashIndex,
      storageDir,
      folderName,
      masterHash: result.serverSha256 || result.hash,
      originalName: result.originalName || '',
      source: explicitSource || source,
    });
  }

  async function attachUploadSummary({ req, hashIndex, masterHash, fallbackRecord = null, mimeType = null }) {
    const cleanHash = String(masterHash || '').trim().toLowerCase();
    const record = (cleanHash && hashIndex && hashIndex.records && hashIndex.records.get(cleanHash)) || fallbackRecord;
    let photo = null;
    if (record && typeof hashIndex.formatMasterSummary === 'function') {
      const summary = hashIndex.formatMasterSummary(record, cleanHash);
      photo = {
        ...summary,
        filename: summary.originalName || '',
        mimeType: mimeType || record.mimeType || null,
        createdAt: summary.takenAt || null,
        albumIds: Array.isArray(record.albumIds) ? record.albumIds : [],
      };
    }
    let storage = null;
    if (contextService && typeof contextService.buildStorageSummary === 'function') {
      try {
        storage = await contextService.buildStorageSummary(req.userContext);
      } catch {
        storage = null;
      }
    }
    return { photo, storage };
  }

  // Fallback in-memory tracker for S3 multipart uploads if pendingS3UploadStore is not injected
  const fallbackMultipartSessions = new Map();
  const verifiedHomeNodeUploads = new Map();
  const VERIFIED_HOME_NODE_TTL_MS = 30 * 60 * 1000;
  const S3_MULTIPART_PART_SIZE_BYTES = 16 * 1024 * 1024; // 16 MiB

  function pruneVerifiedHomeNodeUploads(now = Date.now()) {
    for (const [k, entry] of verifiedHomeNodeUploads.entries()) {
      if (!entry || now - (entry.verifiedAt || 0) > VERIFIED_HOME_NODE_TTL_MS) {
        verifiedHomeNodeUploads.delete(k);
      }
    }
  }

  function resolveGatewayOrigin(req) {
    const host = req && typeof req.get === 'function' ? req.get('host') : '';
    const proto = (req && req.protocol) || 'http';
    const configured = String((config && (config.clientGatewayUrl || config.publicUrl)) || '').trim().replace(/\/+$/, '');
    if (configured) return configured;
    if (host) return `${proto}://${host}`;
    return 'http://127.0.0.1:3000';
  }

  function getMultipartSession(uploadId) {
    const cleanId = String(uploadId || '').trim();
    if (!cleanId) return null;
    if (pendingS3UploadStore && typeof pendingS3UploadStore.getByUploadId === 'function') {
      const fromStore = pendingS3UploadStore.getByUploadId(cleanId);
      if (fromStore) return fromStore;
    }
    return fallbackMultipartSessions.get(cleanId) || null;
  }

  function isMultipartOwner(entry, req) {
    if (!entry) return false;
    const reqFolder = req.userContext.folderName || null;
    const entryFolder = entry.folderName || null;
    if (entryFolder !== reqFolder) return false;
    const reqSub = req.userContext.sub || reqFolder || '__ROOT__';
    if (entry.userSub && entry.userSub !== reqSub) return false;
    return true;
  }

  return {
    async uploadDirect(req, res) {
      try {
        const contentType = String(req.headers['content-type'] || '').toLowerCase();
        const isMultipart = contentType.startsWith('multipart/form-data');

        // Raw binary uploads stream straight to disk (no 100MB+ RAM Buffer bottleneck).
        if (!isMultipart && (!Array.isArray(req.files) || req.files.length === 0)) {
          const originalName = req.headers['x-file-name']
            ? safeDecodeURIComponent(req.headers['x-file-name'])
            : '';
          const mimeType = String(req.headers['content-type'] || 'application/octet-stream');
          const photoDate = req.headers['x-photo-date'] || req.headers['x-photo-created-at'] || '';
          const createdAt = req.headers['x-photo-created-at'] || req.headers['x-created-at'] || '';
          const expectedHash =
            req.headers['x-file-sha256'] ||
            req.headers['x-file-hash'] ||
            '';
          const strictChecksum =
            String(req.headers['x-verify-checksum'] ?? req.query.strictChecksum ?? '')
              .trim()
              .toLowerCase() === 'strict' ||
            String(req.query.strictChecksum ?? '').trim().toLowerCase() === 'true';
          const gpsLat = req.headers['x-gps-lat'] !== undefined ? Number(req.headers['x-gps-lat']) : null;
          const gpsLng = req.headers['x-gps-lng'] !== undefined ? Number(req.headers['x-gps-lng']) : null;
          const locationLabel = req.headers['x-location-label']
            ? safeDecodeURIComponent(req.headers['x-location-label'])
            : null;
          const isFavorite = parseFavoriteFlag(req.headers['x-photo-favorite']);
          const liveMeta = parseLivePhotoFields(req);
          const explicitMotionMeta = parseMotionPhotoFields(req);

          const { storageDir, hashIndex, folderName } = req.userContext;
          const quotaBytes = contextService.getQuotaBytesForContext(req.userContext);

          // Server-driven hybrid/home_node routing for raw binary streaming uploads
          const rawMode = String((config && config.storageMode) || 's3').trim().toLowerCase();
          if (rawMode === 'home_node' || rawMode === 'hybrid') {
            const target = await resolveUploadBackend(config, {
              user: req.userContext,
              s3Available: isS3Configured(config.s3),
              context: 'direct_raw',
            });
            if (target.backend === 'home_node') {
              if (target.online === false) {
                return res.status(503).json({
                  success: false,
                  code: 'HOME_NODE_OFFLINE',
                  canDelete: false,
                  error: 'Home storage node is offline and S3 fallback is disabled.',
                });
              }
              const cleanExp = String(expectedHash || '').trim().toLowerCase();
              if (cleanExp && cleanExp.length === 64) {
                const dup = await hashIndex.lookup(cleanExp);
                if (dup.status !== 'missing' && dup.record) {
                  const existing = dup.record;
                  const isProxy = dup.status === 'proxy';
                  return res.status(200).json({
                    success: true,
                    status: isProxy ? 'existing_proxy' : 'duplicate_verified',
                    deduplicated: true,
                    isProxy,
                    canDelete: !isProxy && !existing.keepOriginalOnDevice,
                    hash: dup.masterHash,
                    serverSha256: existing.diskHash || existing.hash,
                    savedPath: existing.relativePath,
                    size: existing.size || 0,
                    storageType: existing.storageType || 'home_node',
                    storageBackend: existing.storageBackend || 'home_node',
                    userFolder: folderName,
                  });
                }
              }
              const contentLenHeader = Number(req.headers['content-length'] || 0);
              if (quotaBytes > 0 && contentLenHeader > 0) {
                assertWithinQuota(hashIndex, quotaBytes, contentLenHeader);
              }
              const { year, dateFolder, takenAt } = resolveCaptureDate({
                photoDate,
                originalName,
                createdAt,
              });
              const tempId = cleanExp || `home_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
              const safeName = sanitizeFilename(originalName, mimeType, tempId);
              const nodePath = normalizeHomeNodePath(
                folderName,
                buildS3ObjectKey({
                  folderName,
                  year,
                  dateFolder,
                  hash: tempId,
                  fileName: safeName,
                  prefix: '',
                })
              );
              const motionTap = createMotionHeaderTapStream(mimeType, safeName);
              req.on('error', (err) => motionTap.destroy(err));
              const tappedStream = req.pipe(motionTap);
              const putRes = await putStreamToHomeNode({
                config,
                nodePath,
                userFolder: folderName,
                readableStream: tappedStream,
                contentLength: contentLenHeader > 0 ? contentLenHeader : null,
                contentType: mimeType,
                expectedHash: cleanExp,
              });
              const resolvedMotion = mergeMotionMeta(explicitMotionMeta, motionTap.getDetection());
              if (strictChecksum && cleanExp && putRes.sha256 !== cleanExp) {
                await deleteFromHomeNode({ config, nodePath }).catch(() => {});
                return res.status(422).json({
                  success: false,
                  canDelete: false,
                  canReplaceWithProxy: false,
                  error: `Checksum mismatch: expected ${cleanExp}, got ${putRes.sha256}`,
                });
              }
              const geo = resolveGeoFields({ exifMeta: null, gpsLat, gpsLng, locationLabel });
              const callerOwnerId = req.userContext.sub || req.userContext.email || req.userContext.folderName || null;
              const record = await hashIndex.set(putRes.sha256, {
                hash: putRes.sha256,
                diskHash: putRes.sha256,
                storageType: 'home_node',
                storageBackend: 'home_node',
                ownerUserId: callerOwnerId,
                nodePath,
                relativePath: nodePath,
                originalName: safeName,
                size: putRes.size,
                photoDate: dateFolder,
                takenAt: takenAt || null,
                gpsLat: geo.gpsLat,
                gpsLng: geo.gpsLng,
                locationLabel: geo.locationLabel,
                isFavorite,
                favoritedAt: isFavorite ? new Date().toISOString() : null,
                ...(liveMeta.liveGroupId
                  ? {
                      liveGroupId: liveMeta.liveGroupId,
                      assetRole: liveMeta.assetRole,
                      ...(liveMeta.contentIdentifier ? { contentIdentifier: liveMeta.contentIdentifier } : {}),
                    }
                  : {}),
                ...(resolvedMotion.isMotionPhoto
                  ? { isMotionPhoto: true, motionPhotoFormat: resolvedMotion.motionPhotoFormat }
                  : {}),
                uploadedAt: new Date().toISOString(),
              });
              const uploadSummary = await attachUploadSummary({
                req,
                hashIndex,
                masterHash: putRes.sha256,
                fallbackRecord: record,
                mimeType,
              });
              return res.status(200).json({
                success: true,
                status: 'stored_verified',
                checksumVerified: true,
                canDelete: true,
                canReplaceWithProxy: true,
                hash: putRes.sha256,
                serverSha256: putRes.sha256,
                savedPath: nodePath,
                nodePath,
                size: putRes.size,
                storageType: 'home_node',
                storageBackend: 'home_node',
                userFolder: folderName,
                ...(uploadSummary.photo ? { photo: uploadSummary.photo } : {}),
                ...(uploadSummary.storage ? { storage: uploadSummary.storage } : {}),
              });
            }
          }

          const result = await storeAndVerifyStream({
            req,
            originalName,
            mimeType,
            photoDate,
            createdAt,
            expectedHash,
            strictChecksum,
            storageDir,
            hashIndex,
            quotaBytes,
            minFreeDiskBytes: config.minFreeDiskBytes,
            maxFileSizeBytes: config.maxFileSizeBytes,
            gpsLat,
            gpsLng,
            locationLabel,
            isFavorite,
            s3Config: getPrimaryS3Config(),
            folderName,
            quotaReservationService,
            ssdBufferService,
            stagingDrainWorker,
          });
          if (liveMeta.liveGroupId && (result.serverSha256 || result.hash)) {
            await applyLivePhotoMetadata(hashIndex, result.serverSha256 || result.hash, liveMeta);
          }
          if (explicitMotionMeta.isMotionPhoto && (result.serverSha256 || result.hash)) {
            await applyMotionPhotoMetadata(hashIndex, result.serverSha256 || result.hash, explicitMotionMeta);
          }
          if (result.storageState === 'staged' && stagingDrainWorker) {
            stagingDrainWorker.nudge();
          }

          result.userFolder = folderName;
          result.proxyQueued = maybeEnqueueAutoProxy({
            req,
            result,
            hashIndex,
            storageDir,
            folderName,
            source: 'web',
          });
          const displayPath =
            result.storageType === 's3' || !folderName
              ? result.savedPath
              : `${folderName}/${result.savedPath}`;

          console.log(
            `[${new Date().toISOString()}] ${result.status.toUpperCase()}${folderName ? ` [${folderName}]` : ''}: ${displayPath} (${result.hash.slice(0, 12)}..., ${result.size} bytes) -> canDelete=${result.canDelete}`
          );

          const uploadSummary = await attachUploadSummary({
            req,
            hashIndex,
            masterHash: result.serverSha256 || result.hash,
            mimeType: req.headers['content-type'] || null,
          });
          if (uploadSummary.photo) result.photo = uploadSummary.photo;
          if (uploadSummary.storage) result.storage = uploadSummary.storage;

          return res.status(200).json(result);
        }

        const file = Array.isArray(req.files) && req.files.length > 0 ? req.files[0] : null;
        const buffer = file ? file.buffer : null;
        const originalName = file ? file.originalname : '';
        const mimeType = file ? file.mimetype : '';

        if (!buffer || buffer.length === 0) {
          return res.status(400).json({
            success: false,
            canDelete: false,
            error:
              'No photo file received. In Apple Shortcuts, use "Form" with a File field named "photo" or "File" request body.',
          });
        }

        const bodyFields = req.body && typeof req.body === 'object' ? req.body : {};
        const photoDate =
          bodyFields.photoDate ||
          req.headers['x-photo-date'] ||
          req.headers['x-photo-created-at'] ||
          '';
        const createdAt =
          bodyFields.createdAt ||
          req.headers['x-photo-created-at'] ||
          req.headers['x-created-at'] ||
          '';
        const expectedHash =
          bodyFields.hash ||
          bodyFields.expectedHash ||
          bodyFields.sha256 ||
          req.headers['x-file-sha256'] ||
          req.headers['x-file-hash'] ||
          '';
        const customName =
          bodyFields.fileName ||
          bodyFields.filename ||
          (req.headers['x-file-name']
            ? safeDecodeURIComponent(req.headers['x-file-name'])
            : '') ||
          originalName;
        const strictChecksum =
          String(
            bodyFields.strictChecksum ??
              req.headers['x-verify-checksum'] ??
              req.query.strictChecksum ??
              ''
          )
            .trim()
            .toLowerCase() === 'strict' ||
          String(
            bodyFields.strictChecksum ?? req.query.strictChecksum ?? ''
          )
            .trim()
            .toLowerCase() === 'true';
        const isFavorite = parseFavoriteFlag(
          bodyFields.isFavorite ?? bodyFields.favorite ?? req.headers['x-photo-favorite']
        );

        const { storageDir, hashIndex, folderName } = req.userContext;
        const quotaBytes = contextService.getQuotaBytesForContext(req.userContext);

        // Support Apple Shortcuts sending multiple files in a single multipart request
        if (Array.isArray(req.files) && req.files.length > 1) {
          const results = [];
          for (const file of req.files) {
            const itemResult = await storeAndVerifyPhoto({
              buffer: file.buffer,
              originalName: file.originalname,
              mimeType: file.mimetype,
              createdAt,
              expectedHash: '',
              storageDir,
              hashIndex,
              quotaBytes,
              minFreeDiskBytes: config.minFreeDiskBytes,
              s3Config: getPrimaryS3Config(),
              folderName,
              quotaReservationService,
            });
            itemResult.userFolder = folderName;
            results.push(itemResult);
            const displayPath =
              itemResult.storageType === 's3' || !folderName
                ? itemResult.savedPath
                : `${folderName}/${itemResult.savedPath}`;
            console.log(
              `[${new Date().toISOString()}] ${itemResult.status.toUpperCase()}${folderName ? ` [${folderName}]` : ''}: ${displayPath} (${itemResult.hash.slice(0, 12)}..., ${itemResult.size} bytes)`
            );
          }
          return res.status(200).json({
            success: true,
            backedUp: true,
            canDelete: true,
            count: results.length,
            userFolder: folderName,
            files: results,
          });
        }

        const liveMeta = parseLivePhotoFields(req, bodyFields);
        const mpMotionMeta = mergeMotionMeta(
          parseMotionPhotoFields(req, bodyFields),
          detectMotionPhotoFromBuffer(buffer)
        );

        // Server-driven hybrid/home_node routing for multipart single-file uploads (e.g., Apple Shortcuts / form uploads)
        const mpMode = String((config && config.storageMode) || 's3').trim().toLowerCase();
        if (mpMode === 'home_node' || mpMode === 'hybrid') {
          const target = await resolveUploadBackend(config, {
            user: req.userContext,
            s3Available: isS3Configured(config.s3),
            context: 'direct_multipart',
          });
          if (target.backend === 'home_node') {
            if (target.online === false) {
              return res.status(503).json({
                success: false,
                code: 'HOME_NODE_OFFLINE',
                canDelete: false,
                error: 'Home storage node is offline and S3 fallback is disabled.',
              });
            }
            const actualSha = crypto.createHash('sha256').update(buffer).digest('hex');
            const cleanExp = String(expectedHash || '').trim().toLowerCase();
            if (strictChecksum && cleanExp && actualSha !== cleanExp) {
              return res.status(422).json({
                success: false,
                canDelete: false,
                canReplaceWithProxy: false,
                error: `Checksum mismatch: expected ${cleanExp}, got ${actualSha}`,
              });
            }
            const dup = await hashIndex.lookup(actualSha);
            if (dup.status !== 'missing' && dup.record) {
              const existing = dup.record;
              const isProxy = dup.status === 'proxy';
              return res.status(200).json({
                success: true,
                status: isProxy ? 'existing_proxy' : 'duplicate_verified',
                deduplicated: true,
                isProxy,
                canDelete: !isProxy && !existing.keepOriginalOnDevice,
                hash: dup.masterHash,
                serverSha256: existing.diskHash || existing.hash,
                savedPath: existing.relativePath,
                size: existing.size || 0,
                storageType: existing.storageType || 'home_node',
                storageBackend: existing.storageBackend || 'home_node',
                userFolder: folderName,
              });
            }
            if (quotaBytes > 0) {
              assertWithinQuota(hashIndex, quotaBytes, buffer.length);
            }
            const { year, dateFolder, takenAt } = resolveCaptureDate({
              photoDate,
              originalName: customName,
              createdAt,
            });
            const safeName = sanitizeFilename(customName, mimeType, actualSha);
            const nodePath = normalizeHomeNodePath(
              folderName,
              buildS3ObjectKey({
                folderName,
                year,
                dateFolder,
                hash: actualSha,
                fileName: safeName,
                prefix: '',
              })
            );
            const putRes = await putStreamToHomeNode({
              config,
              nodePath,
              userFolder: folderName,
              readableStream: Readable.from([buffer]),
              contentLength: buffer.length,
              contentType: mimeType || 'application/octet-stream',
              expectedHash: actualSha,
              maxBytes: config.maxFileSizeBytes || 0,
            });
            const geo = resolveGeoFields({
              exifMeta: null,
              gpsLat: bodyFields.gpsLat !== undefined ? Number(bodyFields.gpsLat) : null,
              gpsLng: bodyFields.gpsLng !== undefined ? Number(bodyFields.gpsLng) : null,
              locationLabel: bodyFields.locationLabel || null,
            });
            const callerOwnerId = req.userContext.sub || req.userContext.email || folderName || null;
            const record = await hashIndex.set(putRes.sha256, {
              hash: putRes.sha256,
              diskHash: putRes.sha256,
              storageType: 'home_node',
              storageBackend: 'home_node',
              ownerUserId: callerOwnerId,
              nodePath,
              relativePath: nodePath,
              originalName: safeName,
              size: putRes.size,
              photoDate: dateFolder,
              takenAt: takenAt || null,
              gpsLat: geo.gpsLat,
              gpsLng: geo.gpsLng,
              locationLabel: geo.locationLabel,
              isFavorite,
              favoritedAt: isFavorite ? new Date().toISOString() : null,
              ...(liveMeta.liveGroupId
                ? {
                    liveGroupId: liveMeta.liveGroupId,
                    assetRole: liveMeta.assetRole,
                    ...(liveMeta.contentIdentifier ? { contentIdentifier: liveMeta.contentIdentifier } : {}),
                  }
                : {}),
              ...(mpMotionMeta.isMotionPhoto
                ? { isMotionPhoto: true, motionPhotoFormat: mpMotionMeta.motionPhotoFormat }
                : {}),
              uploadedAt: new Date().toISOString(),
            });
            const uploadSummary = await attachUploadSummary({
              req,
              hashIndex,
              masterHash: putRes.sha256,
              fallbackRecord: record,
              mimeType,
            });
            return res.status(200).json({
              success: true,
              status: 'stored_verified',
              checksumVerified: true,
              canDelete: true,
              canReplaceWithProxy: true,
              hash: putRes.sha256,
              serverSha256: putRes.sha256,
              savedPath: nodePath,
              nodePath,
              size: putRes.size,
              storageType: 'home_node',
              storageBackend: 'home_node',
              userFolder: folderName,
              ...(uploadSummary.photo ? { photo: uploadSummary.photo } : {}),
              ...(uploadSummary.storage ? { storage: uploadSummary.storage } : {}),
            });
          }
        }

        const result = await storeAndVerifyPhoto({
          buffer,
          originalName: customName,
          mimeType,
          photoDate,
          createdAt,
          expectedHash,
          strictChecksum,
          isFavorite,
          storageDir,
          hashIndex,
          quotaBytes,
          minFreeDiskBytes: config.minFreeDiskBytes,
          gpsLat: bodyFields.gpsLat !== undefined ? Number(bodyFields.gpsLat) : null,
          gpsLng: bodyFields.gpsLng !== undefined ? Number(bodyFields.gpsLng) : null,
          locationLabel: bodyFields.locationLabel || null,
          s3Config: getPrimaryS3Config(),
          folderName,
          quotaReservationService,
          ssdBufferService,
          stagingDrainWorker,
        });
        if (liveMeta.liveGroupId && (result.serverSha256 || result.hash)) {
          await applyLivePhotoMetadata(hashIndex, result.serverSha256 || result.hash, liveMeta);
        }
        if (mpMotionMeta.isMotionPhoto && (result.serverSha256 || result.hash)) {
          await applyMotionPhotoMetadata(hashIndex, result.serverSha256 || result.hash, mpMotionMeta);
        }
        if (result.storageState === 'staged' && stagingDrainWorker) {
          stagingDrainWorker.nudge();
        }

        result.userFolder = folderName;
        result.proxyQueued = maybeEnqueueAutoProxy({
          req,
          result,
          hashIndex,
          storageDir,
          folderName,
          source: 'multipart',
        });
        const displayPath =
          result.storageType === 's3' || result.storageType === 'home_node' || !folderName
            ? result.savedPath
            : `${folderName}/${result.savedPath}`;

        console.log(
          `[${new Date().toISOString()}] ${result.status.toUpperCase()}${folderName ? ` [${folderName}]` : ''}: ${displayPath} (${result.hash.slice(0, 12)}..., ${result.size} bytes) -> canDelete=${result.canDelete}`
        );

        const uploadSummary = await attachUploadSummary({
          req,
          hashIndex,
          masterHash: result.serverSha256 || result.hash,
          mimeType,
        });
        if (uploadSummary.photo) result.photo = uploadSummary.photo;
        if (uploadSummary.storage) result.storage = uploadSummary.storage;

        return res.status(200).json(result);
      } catch (err) {
        const status = err.statusCode || 500;
        console.error(`[${new Date().toISOString()}] UPLOAD ERROR:`, err.message);
        if (res.headersSent || res.writableEnded || res.destroyed) {
          return;
        }
        return res.status(status).json({
          success: false,
          ...(err.code ? { code: err.code } : {}),
          canDelete: false,
          canReplaceWithProxy: false,
          checksumVerified: false,
          error: err.message,
          ...(err.upgradeRequired ? { upgradeRequired: true } : {}),
          ...(err.storage ? { storage: err.storage } : {}),
        });
      }
    },

    /**
     * Batched hash deduplication (`POST /api/upload/check-hashes`).
     * Accepts `{ hashes: string[] }` (max 200 hex hashes) and queries the user's
     * SQLite hashIndex in a single `IN (...)` statement.
     */
    async checkHashes(req, res) {
      try {
        const body = req.body || {};
        if (!Array.isArray(body.hashes)) {
          return res.status(400).json({
            success: false,
            error: '"hashes" must be an array of hex SHA-256 strings.',
          });
        }
        if (body.hashes.length > 200) {
          return res.status(400).json({
            success: false,
            error: 'Maximum 200 hashes allowed per request.',
          });
        }
        const normalized = [];
        for (const raw of body.hashes) {
          if (typeof raw !== 'string') {
            return res.status(400).json({
              success: false,
              error: 'Every entry in "hashes" must be a valid hex string.',
            });
          }
          const clean = raw.trim().toLowerCase();
          if (!/^[a-f0-9]{16,128}$/.test(clean)) {
            return res.status(400).json({
              success: false,
              error: `Invalid hex hash format: "${raw.slice(0, 32)}".`,
            });
          }
          normalized.push(clean);
        }
        const { hashIndex } = req.userContext;
        const { existing, missing } = hashIndex.findExistingHashes(normalized);
        return res.json({
          success: true,
          existing,
          missing,
        });
      } catch (err) {
        return res.status(500).json({
          success: false,
          error: err.message || 'Failed to check hashes.',
        });
      }
    },

    async presignUpload(req, res) {
      try {
        const s3Available = isS3Configured(config.s3);
        const routeDecision = await resolveUploadBackend(config, {
          user: req.userContext,
          s3Available,
          context: 'presign',
        });
        const useHomeNode = routeDecision.backend === 'home_node';

        if (useHomeNode && routeDecision.online === false) {
          return res.status(503).json({
            success: false,
            code: 'HOME_NODE_OFFLINE',
            error: 'Home storage node is offline and S3 fallback is disabled.',
          });
        }
        if (!useHomeNode && !s3Available) {
          return res.status(501).json({
            success: false,
            error:
              'S3/MinIO is not configured on this server. Use direct VPS upload via POST /api/upload.',
          });
        }

        const {
          fileName: rawBodyFileName,
          originalFilename,
          filename: rawLowerFilename,
          mimeType,
          photoDate,
          createdAt,
          expectedHash,
          fileSize,
        } = req.body || {};
        const fileName = rawBodyFileName || originalFilename || rawLowerFilename || '';
        const liveMeta = parseLivePhotoFields(req);
        const presignMotion = parseMotionPhotoFields(req);
        const gpsLat = (req.body && req.body.gpsLat !== undefined ? req.body.gpsLat : undefined) ?? req.headers['x-gps-lat'];
        const gpsLng = (req.body && req.body.gpsLng !== undefined ? req.body.gpsLng : undefined) ?? req.headers['x-gps-lng'];
        const locationLabel =
          (req.body && req.body.locationLabel !== undefined ? req.body.locationLabel : undefined) ??
          req.headers['x-location-label'];
        const isFavorite = parseFavoriteFlag(
          (req.body && (req.body.isFavorite ?? req.body.favorite)) ?? req.headers['x-photo-favorite']
        );
        const cleanHash = String(expectedHash || '').trim().toLowerCase();
        if (!cleanHash || cleanHash.length !== 64) {
          return res.status(400).json({
            success: false,
            error: 'Valid 64-character SHA-256 "expectedHash" is required.',
          });
        }

        const { hashIndex, folderName } = req.userContext;
        const lookupResult = await hashIndex.lookup(cleanHash);
        if (lookupResult.status !== 'missing' && lookupResult.record) {
          const existing = lookupResult.record;
          const isProxy = lookupResult.status === 'proxy';
          if (isFavorite && !existing.isFavorite && typeof hashIndex.setFavorite === 'function') {
            await hashIndex.setFavorite(lookupResult.masterHash, true);
            existing.isFavorite = true;
          }
          const keepOriginalOnDevice = Boolean(existing.keepOriginalOnDevice);
          return res.json({
            success: true,
            alreadyExists: true,
            deduplicated: true,
            isProxy,
            skipped: isProxy,
            isFavorite: Boolean(existing.isFavorite),
            isProtectedOriginal: keepOriginalOnDevice,
            keepOriginalOnDevice,
            checksumVerified: !isProxy,
            canDelete: !isProxy && !keepOriginalOnDevice,
            canReplaceWithProxy: !isProxy && !keepOriginalOnDevice,
            masterHash: lookupResult.masterHash,
            serverSha256: existing.diskHash || existing.hash,
            savedPath: existing.relativePath,
            ...(isProxy ? { message: 'Proxy media skipped; original already stored.' } : {}),
          });
        }

        // Proxy filename prefix guard on presign (`PHOTOHUB_PROXY_<masterPrefix>_...`)
        const proxyPrefix = extractProxyHintHex(fileName, null, null);
        if (proxyPrefix && typeof hashIndex.findByMasterHashPrefix === 'function') {
          const matchedMaster = hashIndex.findByMasterHashPrefix(proxyPrefix);
          if (matchedMaster && matchedMaster.record) {
            return res.json({
              success: true,
              alreadyExists: true,
              deduplicated: true,
              isProxy: true,
              skipped: true,
              checksumVerified: false,
              canDelete: false,
              canReplaceWithProxy: false,
              masterHash: matchedMaster.masterHash,
              serverSha256: matchedMaster.masterHash,
              savedPath: matchedMaster.record.relativePath,
              message: 'Proxy media skipped; original already stored.',
            });
          }
        }

        const quotaBytes = contextService.getQuotaBytesForContext(req.userContext);
        const parsedFileSize = Number(fileSize);
        const hasValidSize = Number.isFinite(parsedFileSize) && Number.isInteger(parsedFileSize) && parsedFileSize > 0;
        if (quotaBytes > 0 && !hasValidSize) {
          return res.status(400).json({
            success: false,
            error: 'Valid positive integer "fileSize" is required when storage quotas are enabled.',
          });
        }
        const effectiveSize = hasValidSize ? parsedFileSize : 0;
        if (config.maxFileSizeBytes > 0 && effectiveSize > config.maxFileSizeBytes) {
          return res.status(413).json({
            success: false,
            error: 'Uploaded file exceeds maximum upload size.',
          });
        }

        const { year, dateFolder } = resolveCaptureDate({
          photoDate,
          originalName: fileName,
          createdAt,
        });
        const safeName = sanitizeFilename(fileName, mimeType, cleanHash);
        const objectKey = buildS3ObjectKey({
          folderName,
          year,
          dateFolder,
          hash: cleanHash,
          fileName: safeName,
          prefix: config.s3.prefix,
        });

        const scopeKey = folderName || '__ROOT__';
        if (quotaReservationService && quotaBytes > 0 && effectiveSize > 0) {
          quotaReservationService.reserve({
            scopeKey,
            reservationId: objectKey,
            bytes: effectiveSize,
            ttlMs: 900 * 1000,
            usedBytes: hashIndex.getStorageUsage().usedBytes,
            quotaBytes,
          });
        } else {
          assertWithinQuota(hashIndex, quotaBytes, effectiveSize);
        }

        if (!useHomeNode && !isPrimaryS3Backend(config)) {
          try {
            await contextService.assertDiskFreeForUpload(effectiveSize);
          } catch (diskErr) {
            if (quotaReservationService) {
              quotaReservationService.release(scopeKey, objectKey);
            }
            throw diskErr;
          }
        }

        if (useHomeNode) {
          const canonicalNodePath = normalizeHomeNodePath(folderName, objectKey);
          const putToken = createGatewayPutToken(
            {
              objectKey: canonicalNodePath,
              folderName: folderName || '',
              ownerId: req.userContext.sub || req.userContext.email || folderName || '',
              ownerEmail: req.userContext.email || '',
              expectedHash: cleanHash,
              expectedSize: effectiveSize,
              fileName: safeName,
              mimeType: mimeType || 'application/octet-stream',
              photoDate: photoDate || '',
              createdAt: createdAt || '',
              isFavorite,
              gpsLat: gpsLat ?? null,
              gpsLng: gpsLng ?? null,
              locationLabel: locationLabel ?? null,
              liveGroupId: liveMeta.liveGroupId,
              assetRole: liveMeta.assetRole,
              contentIdentifier: liveMeta.contentIdentifier,
              isMotionPhoto: presignMotion.isMotionPhoto,
              motionPhotoFormat: presignMotion.motionPhotoFormat,
              exp: Date.now() + 900 * 1000,
            },
            config
          );
          const gatewayBase = resolveGatewayOrigin(req);
          const uploadUrl = `${gatewayBase}/api/upload/gateway-put?token=${encodeURIComponent(putToken)}`;

          if (pendingS3UploadStore) {
            await pendingS3UploadStore.record({
              objectKey: canonicalNodePath,
              folderName,
              expectedHash: cleanHash,
              expectedSize: effectiveSize,
              expiresInSeconds: 900,
              isFavorite,
              photoDate: photoDate || '',
              photoCreatedAt: createdAt || '',
              gpsLat: gpsLat ?? null,
              gpsLng: gpsLng ?? null,
              locationLabel: locationLabel ?? null,
              liveGroupId: liveMeta.liveGroupId,
              assetRole: liveMeta.assetRole,
              contentIdentifier: liveMeta.contentIdentifier,
              isMotionPhoto: presignMotion.isMotionPhoto,
              motionPhotoFormat: presignMotion.motionPhotoFormat,
              storageBackend: 'home_node',
            });
          }

          return res.json({
            success: true,
            alreadyExists: false,
            strategy: 'gateway_proxy',
            storageBackend: 'home_node',
            uploadUrl,
            objectKey: canonicalNodePath,
            expiresIn: 900,
            ...(effectiveSize > 0
              ? { requiredHeaders: { 'Content-Length': String(effectiveSize) } }
              : {}),
          });
        }

        const uploadUrl = createPresignedUrl({
          s3Config: config.s3,
          method: 'PUT',
          objectKey,
          expiresIn: 900,
          contentLength: effectiveSize > 0 ? effectiveSize : null,
        });

        if (pendingS3UploadStore) {
          await pendingS3UploadStore.record({
            objectKey,
            folderName,
            expectedHash: cleanHash,
            expectedSize: effectiveSize,
            expiresInSeconds: 900,
            isFavorite,
            photoDate: photoDate || '',
            photoCreatedAt: createdAt || '',
            gpsLat: gpsLat ?? null,
            gpsLng: gpsLng ?? null,
            locationLabel: locationLabel ?? null,
            liveGroupId: liveMeta.liveGroupId,
            assetRole: liveMeta.assetRole,
            contentIdentifier: liveMeta.contentIdentifier,
            isMotionPhoto: presignMotion.isMotionPhoto,
            motionPhotoFormat: presignMotion.motionPhotoFormat,
          });
        }

        return res.json({
          success: true,
          alreadyExists: false,
          strategy: 'direct_s3',
          storageBackend: 's3',
          uploadUrl,
          objectKey,
          expiresIn: 900,
          ...(effectiveSize > 0
            ? { requiredHeaders: { 'Content-Length': String(effectiveSize) } }
            : {}),
        });
      } catch (err) {
        return res.status(err.statusCode || 500).json({
          success: false,
          error: err.message,
          ...(err.upgradeRequired ? { upgradeRequired: true } : {}),
          ...(err.storage ? { storage: err.storage } : {}),
        });
      }
    },

    /**
     * Streaming gateway proxy PUT (`PUT /api/upload/gateway-put?token=...`)
     * Streams the request body straight to `HOME_NODE_URL` without buffering the file in RAM.
     */
    async gatewayPutUpload(req, res) {
      try {
        const token = req.query && req.query.token;
        const tokenData = verifyGatewayPutToken(token, config);
        if (!tokenData || !tokenData.objectKey) {
          const hasAuthCreds = Boolean(req.headers.authorization || req.headers['x-api-key']);
          if (hasAuthCreds) {
            return res.status(403).json({
              success: false,
              error: 'Forbidden: Home Storage Node upload is restricted to allowlisted accounts.',
            });
          }
          return res.status(401).json({
            success: false,
            error: 'Invalid or expired gateway upload token.',
          });
        }

        const tokenUser = {
          id: tokenData.ownerId || '',
          sub: tokenData.ownerId || '',
          email: tokenData.ownerEmail || '',
          folderName: tokenData.folderName || '',
        };
        if (!canUseHomeNode(tokenUser, config)) {
          return res.status(403).json({
            success: false,
            error: 'Forbidden: account is not in HOME_NODE_ALLOWED_USERS.',
          });
        }

        const scopeKey = tokenData.folderName || '__ROOT__';
        const contentLengthHeader = Number(req.headers['content-length'] || tokenData.expectedSize || 0);
        const maxAllowedBytes =
          tokenData.expectedSize > 0 && config.maxFileSizeBytes > 0
            ? Math.min(tokenData.expectedSize, config.maxFileSizeBytes)
            : tokenData.expectedSize > 0
              ? tokenData.expectedSize
              : config.maxFileSizeBytes || 0;
        if (maxAllowedBytes > 0 && contentLengthHeader > maxAllowedBytes) {
          if (quotaReservationService) {
            quotaReservationService.release(scopeKey, tokenData.objectKey);
          }
          return res.status(413).json({
            success: false,
            error: 'Uploaded file exceeds maximum allowed size for this token.',
          });
        }

        let putRes;
        const gwMotionTap = createMotionHeaderTapStream(
          req.headers['content-type'] || tokenData.mimeType || '',
          tokenData.fileName || tokenData.objectKey
        );
        try {
          req.on('error', (err) => gwMotionTap.destroy(err));
          const gwTapped = req.pipe(gwMotionTap);
          putRes = await putStreamToHomeNode({
            config,
            nodePath: tokenData.objectKey,
            userFolder: tokenData.folderName || '',
            readableStream: gwTapped,
            contentLength: contentLengthHeader > 0 ? contentLengthHeader : null,
            contentType: req.headers['content-type'] || tokenData.mimeType || 'application/octet-stream',
            expectedHash: tokenData.expectedHash || '',
            maxBytes: maxAllowedBytes,
          });
        } catch (putErr) {
          if (quotaReservationService) {
            quotaReservationService.release(scopeKey, tokenData.objectKey);
          }
          await deleteFromHomeNode({ config, nodePath: tokenData.objectKey }).catch(() => {});
          throw putErr;
        }

        if (tokenData.expectedHash && putRes.sha256 !== String(tokenData.expectedHash).toLowerCase()) {
          if (quotaReservationService) {
            quotaReservationService.release(scopeKey, tokenData.objectKey);
          }
          await deleteFromHomeNode({ config, nodePath: tokenData.objectKey }).catch(() => {});
          return res.status(422).json({
            success: false,
            error: `Checksum mismatch: expected ${tokenData.expectedHash}, got ${putRes.sha256}`,
          });
        }

        const gwMotionResolved = mergeMotionMeta(
          { isMotionPhoto: Boolean(tokenData.isMotionPhoto), motionPhotoFormat: tokenData.motionPhotoFormat || null },
          gwMotionTap.getDetection()
        );
        pruneVerifiedHomeNodeUploads();
        verifiedHomeNodeUploads.set(tokenData.objectKey, {
          objectKey: tokenData.objectKey,
          nodePath: tokenData.objectKey,
          folderName: tokenData.folderName || '',
          sha256: putRes.sha256,
          size: putRes.size,
          fileName: tokenData.fileName || path.basename(tokenData.objectKey),
          mimeType: tokenData.mimeType || 'application/octet-stream',
          photoDate: tokenData.photoDate || '',
          createdAt: tokenData.createdAt || '',
          isFavorite: Boolean(tokenData.isFavorite),
          gpsLat: tokenData.gpsLat ?? null,
          gpsLng: tokenData.gpsLng ?? null,
          locationLabel: tokenData.locationLabel ?? null,
          liveGroupId: tokenData.liveGroupId || null,
          assetRole: tokenData.assetRole || null,
          contentIdentifier: tokenData.contentIdentifier || null,
          isMotionPhoto: gwMotionResolved.isMotionPhoto,
          motionPhotoFormat: gwMotionResolved.motionPhotoFormat,
          verifiedAt: Date.now(),
        });

        return res.status(200).json({
          success: true,
          verified: true,
          storageBackend: 'home_node',
          objectKey: tokenData.objectKey,
          sha256: putRes.sha256,
          size: putRes.size,
        });
      } catch (err) {
        const status = err.statusCode || 503;
        return res.status(status).json({
          success: false,
          ...(status === 503 || status === 502 ? { code: 'HOME_NODE_OFFLINE' } : {}),
          error: err.message || 'Gateway proxy upload to home node failed.',
        });
      }
    },

    async confirmUpload(req, res) {
      let cleanObjectKey = '';
      let scopeKey = '__ROOT__';
      try {
        const {
          objectKey,
          expectedHash,
          fileName: rawConfirmFileName,
          originalFilename: confirmOrigFilename,
          filename: confirmLowerFilename,
          photoDate,
          createdAt,
        } = req.body || {};
        const fileName = rawConfirmFileName || confirmOrigFilename || confirmLowerFilename || '';
        if (!objectKey || !expectedHash) {
          return res.status(400).json({
            success: false,
            checksumVerified: false,
            canReplaceWithProxy: false,
            error: 'Both "objectKey" and "expectedHash" are required.',
          });
        }

        cleanObjectKey = String(objectKey).trim();
        const { hashIndex, folderName } = req.userContext;
        scopeKey = folderName || '__ROOT__';

        // Fast-path: Home Storage Node upload already streamed & SHA-256 verified via `/api/upload/gateway-put`
        const homeUpload = verifiedHomeNodeUploads.get(cleanObjectKey);
        if (homeUpload) {
          const expectedFolder = homeUpload.folderName || '';
          const callerFolder = folderName || '';
          if (expectedFolder && expectedFolder !== callerFolder) {
            return res.status(403).json({
              success: false,
              checksumVerified: false,
              canReplaceWithProxy: false,
              error: 'Forbidden: objectKey is outside your assigned storage prefix.',
            });
          }
          const cleanExpected = String(expectedHash || '').trim().toLowerCase();
          if (cleanExpected && homeUpload.sha256 !== cleanExpected) {
            return res.status(422).json({
              success: false,
              checksumVerified: false,
              canReplaceWithProxy: false,
              error: `Checksum mismatch: expected ${cleanExpected}, got ${homeUpload.sha256}`,
            });
          }
          const pendingEntry = pendingS3UploadStore ? pendingS3UploadStore.get(cleanObjectKey) : null;
          const resolvedPhotoDate = photoDate || homeUpload.photoDate || (pendingEntry ? pendingEntry.photoDate : '');
          const resolvedCreatedAt = createdAt || homeUpload.createdAt || (pendingEntry ? pendingEntry.photoCreatedAt : '');
          const { dateFolder, takenAt } = resolveCaptureDate({
            photoDate: resolvedPhotoDate,
            originalName: fileName || homeUpload.fileName || path.basename(cleanObjectKey),
            createdAt: resolvedCreatedAt,
          });
          const isFavorite =
            parseFavoriteFlag((req.body && (req.body.isFavorite ?? req.body.favorite)) ?? req.headers['x-photo-favorite']) ||
            Boolean(homeUpload.isFavorite) ||
            Boolean(pendingEntry && pendingEntry.isFavorite);
          const geo = resolveGeoFields({
            exifMeta: null,
            gpsLat: (req.body && req.body.gpsLat) ?? homeUpload.gpsLat ?? null,
            gpsLng: (req.body && req.body.gpsLng) ?? homeUpload.gpsLng ?? null,
            locationLabel: (req.body && req.body.locationLabel) ?? homeUpload.locationLabel ?? null,
          });
          const confirmLive = parseLivePhotoFields(req);
          const resolvedContentId =
            confirmLive.contentIdentifier || homeUpload.contentIdentifier || (pendingEntry && pendingEntry.contentIdentifier) || null;
          const resolvedLiveGroupId =
            confirmLive.liveGroupId || homeUpload.liveGroupId || (pendingEntry && pendingEntry.liveGroupId) || resolvedContentId || null;
          const resolvedAssetRole = resolvedLiveGroupId
            ? (confirmLive.assetRole || homeUpload.assetRole || (pendingEntry && pendingEntry.assetRole) || 'primary')
            : null;
          const confirmMotion = mergeMotionMeta(
            parseMotionPhotoFields(req),
            {
              isMotionPhoto: Boolean(homeUpload.isMotionPhoto || (pendingEntry && pendingEntry.isMotionPhoto)),
              motionPhotoFormat: homeUpload.motionPhotoFormat || (pendingEntry && pendingEntry.motionPhotoFormat) || null,
            }
          );
          const callerOwnerId = req.userContext.sub || req.userContext.email || folderName || null;
          const record = await hashIndex.set(homeUpload.sha256, {
            hash: homeUpload.sha256,
            diskHash: homeUpload.sha256,
            storageType: 'home_node',
            storageBackend: 'home_node',
            ownerUserId: callerOwnerId,
            nodePath: homeUpload.nodePath,
            relativePath: homeUpload.nodePath,
            originalName: sanitizeFilename(fileName || homeUpload.fileName || path.basename(cleanObjectKey), '', homeUpload.sha256),
            size: homeUpload.size,
            photoDate: dateFolder,
            takenAt: takenAt || null,
            gpsLat: geo.gpsLat,
            gpsLng: geo.gpsLng,
            locationLabel: geo.locationLabel,
            isFavorite,
            favoritedAt: isFavorite ? new Date().toISOString() : null,
            ...(resolvedLiveGroupId
              ? {
                  liveGroupId: resolvedLiveGroupId,
                  assetRole: resolvedAssetRole,
                  ...(resolvedContentId ? { contentIdentifier: resolvedContentId } : {}),
                }
              : {}),
            ...(confirmMotion.isMotionPhoto
              ? { isMotionPhoto: true, motionPhotoFormat: confirmMotion.motionPhotoFormat }
              : {}),
            uploadedAt: new Date().toISOString(),
          });
          verifiedHomeNodeUploads.delete(cleanObjectKey);
          if (pendingS3UploadStore) {
            await pendingS3UploadStore.remove(cleanObjectKey).catch(() => {});
          }
          if (quotaReservationService) {
            quotaReservationService.release(scopeKey, cleanObjectKey);
          }
          const uploadSummary = await attachUploadSummary({
            req,
            hashIndex,
            masterHash: homeUpload.sha256,
            fallbackRecord: record,
            mimeType: homeUpload.mimeType || req.body.mimeType || null,
          });
          return res.json({
            success: true,
            status: 'stored_verified',
            checksumVerified: true,
            canDelete: true,
            canReplaceWithProxy: true,
            hash: homeUpload.sha256,
            serverSha256: homeUpload.sha256,
            savedPath: homeUpload.nodePath,
            nodePath: homeUpload.nodePath,
            size: homeUpload.size,
            storageType: 'home_node',
            storageBackend: 'home_node',
            ...(uploadSummary.photo ? { photo: uploadSummary.photo } : {}),
            ...(uploadSummary.storage ? { storage: uploadSummary.storage } : {}),
          });
        }

        if (!isS3Configured(config.s3)) {
          return res.status(501).json({
            success: false,
            checksumVerified: false,
            canReplaceWithProxy: false,
            error: 'S3/MinIO is not configured on this server.',
          });
        }
        // CRITICAL: Enforce strict S3 tenant prefix & block path traversal so users cannot claim another tenant's objects
        if (
          !cleanObjectKey ||
          cleanObjectKey.startsWith('/') ||
          cleanObjectKey.includes('\\') ||
          cleanObjectKey.includes('\0') ||
          cleanObjectKey.split('/').some((seg) => seg === '..' || seg === '.')
        ) {
          return res.status(400).json({
            success: false,
            checksumVerified: false,
            canReplaceWithProxy: false,
            error: 'Invalid S3 objectKey.',
          });
        }
        const cleanS3Prefix = String((config.s3 && config.s3.prefix) || '')
          .trim()
          .replace(/\\/g, '/')
          .replace(/^\/+|\/+$/g, '');
        const requiredPrefix = [cleanS3Prefix, folderName].filter(Boolean).join('/');
        if (requiredPrefix && !cleanObjectKey.startsWith(`${requiredPrefix}/`)) {
          return res.status(403).json({
            success: false,
            checksumVerified: false,
            canReplaceWithProxy: false,
            error: 'Forbidden: objectKey is outside your assigned storage prefix.',
          });
        }

        const pendingEntry = pendingS3UploadStore ? pendingS3UploadStore.get(cleanObjectKey) : null;
        const confirmMode = (config.s3 && config.s3.confirmVerifyMode) || 'head';
        let actualSha256;
        let size;
        try {
          if (confirmMode === 'head') {
            // Zero-gateway HeadObject confirmation: verifies existence, byte size, and optional S3 SHA-256 without downloading bytes through VPS
            const head = await headS3Object({ s3Config: config.s3, objectKey: cleanObjectKey });
            if (!head.exists || head.size <= 0) {
              const notFoundErr = new Error('S3 object not found or empty during confirmation.');
              notFoundErr.statusCode = 404;
              throw notFoundErr;
            }
            const cleanExpected = String(expectedHash || '').trim().toLowerCase();
            if (head.checksumSha256 && cleanExpected) {
              const returnedHex = Buffer.from(head.checksumSha256, 'base64').toString('hex').toLowerCase();
              if (returnedHex.length === 64 && returnedHex !== cleanExpected) {
                const csErr = new Error(`S3 checksum mismatch: expected ${cleanExpected}, got ${returnedHex}`);
                csErr.statusCode = 422;
                throw csErr;
              }
            }
            if (pendingEntry && pendingEntry.expectedHash && cleanExpected && pendingEntry.expectedHash !== cleanExpected) {
              const hashErr = new Error('S3 expectedHash does not match pending presigned upload.');
              hashErr.statusCode = 422;
              throw hashErr;
            }
            actualSha256 = cleanExpected;
            size = head.size;
          } else {
            const verified = await verifyS3ObjectChecksum({
              s3Config: config.s3,
              objectKey: cleanObjectKey,
              expectedSha256: expectedHash,
            });
            actualSha256 = verified.actualSha256;
            size = verified.size;
          }

          if (pendingEntry && pendingEntry.expectedSize > 0 && size !== pendingEntry.expectedSize) {
            const sizeErr = new Error(
              `S3 object size mismatch: expected ${pendingEntry.expectedSize} bytes, got ${size} bytes.`
            );
            sizeErr.statusCode = 422;
            throw sizeErr;
          }

          const quotaBytes = contextService.getQuotaBytesForContext(req.userContext);
          const otherReserved = quotaReservationService
            ? quotaReservationService.getReservedBytes(scopeKey, { excludeReservationId: cleanObjectKey })
            : 0;
          assertWithinQuota(hashIndex, quotaBytes, size, otherReserved);
        } catch (verifyErr) {
          // Immediately delete rejected/over-quota/checksum-failed S3 objects so unindexed files never occupy paid MEGA S4 storage
          if (verifyErr.statusCode === 422 || verifyErr.statusCode === 507) {
            await deleteS3Object({ s3Config: config.s3, objectKey: cleanObjectKey }).catch((delErr) => {
              console.warn(`[S3ConfirmCleanup] Failed to delete rejected object ${cleanObjectKey}:`, delErr.message);
            });
            if (pendingS3UploadStore) {
              await pendingS3UploadStore.remove(cleanObjectKey).catch(() => {});
            }
          }
          if (quotaReservationService) {
            quotaReservationService.release(scopeKey, cleanObjectKey);
          }
          throw verifyErr;
        }

        const { dateFolder, takenAt } = resolveCaptureDate({
          photoDate: photoDate || (pendingEntry && pendingEntry.photoDate) || '',
          originalName: fileName || path.basename(cleanObjectKey),
          createdAt: createdAt || (pendingEntry && pendingEntry.photoCreatedAt) || '',
        });
        const confirmFavRaw =
          (req.body && (req.body.isFavorite ?? req.body.favorite)) ??
          req.headers['x-photo-favorite'] ??
          (pendingEntry && pendingEntry.isFavorite);
        const isFavorite = parseFavoriteFlag(confirmFavRaw);
        const resolvedGpsLat =
          (req.body && req.body.gpsLat !== undefined && req.body.gpsLat !== null ? req.body.gpsLat : undefined) ??
          req.headers['x-gps-lat'] ??
          (pendingEntry ? pendingEntry.gpsLat : null);
        const resolvedGpsLng =
          (req.body && req.body.gpsLng !== undefined && req.body.gpsLng !== null ? req.body.gpsLng : undefined) ??
          req.headers['x-gps-lng'] ??
          (pendingEntry ? pendingEntry.gpsLng : null);
        const resolvedLocationLabel =
          (req.body && req.body.locationLabel !== undefined && req.body.locationLabel !== null ? req.body.locationLabel : undefined) ??
          req.headers['x-location-label'] ??
          (pendingEntry ? pendingEntry.locationLabel : null);
        const geo = resolveGeoFields({
          exifMeta: null,
          gpsLat: resolvedGpsLat,
          gpsLng: resolvedGpsLng,
          locationLabel: resolvedLocationLabel,
        });
        const s3ConfirmLive = parseLivePhotoFields(req);
        const s3ContentId = s3ConfirmLive.contentIdentifier || (pendingEntry && pendingEntry.contentIdentifier) || null;
        const s3LiveGroupId = s3ConfirmLive.liveGroupId || (pendingEntry && pendingEntry.liveGroupId) || s3ContentId || null;
        const s3AssetRole = s3LiveGroupId
          ? (s3ConfirmLive.assetRole || (pendingEntry && pendingEntry.assetRole) || 'primary')
          : null;
        const s3Motion = mergeMotionMeta(parseMotionPhotoFields(req), {
          isMotionPhoto: Boolean(pendingEntry && pendingEntry.isMotionPhoto),
          motionPhotoFormat: (pendingEntry && pendingEntry.motionPhotoFormat) || null,
        });
        const record = await hashIndex.set(actualSha256, {
          hash: actualSha256,
          diskHash: actualSha256,
          storageType: 's3',
          storageBackend: 's3',
          relativePath: cleanObjectKey,
          originalName: sanitizeFilename(fileName || path.basename(cleanObjectKey), '', actualSha256),
          size,
          photoDate: dateFolder,
          takenAt: takenAt || null,
          gpsLat: geo.gpsLat,
          gpsLng: geo.gpsLng,
          locationLabel: geo.locationLabel,
          isFavorite,
          favoritedAt: isFavorite ? new Date().toISOString() : null,
          ...(s3LiveGroupId
            ? {
                liveGroupId: s3LiveGroupId,
                assetRole: s3AssetRole,
                ...(s3ContentId ? { contentIdentifier: s3ContentId } : {}),
              }
            : {}),
          ...(s3Motion.isMotionPhoto
            ? { isMotionPhoto: true, motionPhotoFormat: s3Motion.motionPhotoFormat }
            : {}),
          uploadedAt: new Date().toISOString(),
        });

        if (pendingS3UploadStore) {
          await pendingS3UploadStore.remove(cleanObjectKey).catch(() => {});
        }
        if (quotaReservationService) {
          quotaReservationService.release(scopeKey, cleanObjectKey);
        }

        const proxyQueued = maybeEnqueueAutoProxy({
          req,
          result: {
            success: true,
            hash: actualSha256,
            serverSha256: actualSha256,
            originalName: record.originalName,
          },
          hashIndex,
          storageDir: req.userContext.storageDir,
          folderName,
          source: 's3-presign',
        });

        const uploadSummary = await attachUploadSummary({
          req,
          hashIndex,
          masterHash: actualSha256,
          fallbackRecord: record,
          mimeType: (pendingEntry && pendingEntry.mimeType) || req.body.mimeType || null,
        });

        return res.json({
          success: true,
          backedUp: true,
          canDelete: true,
          canReplaceWithProxy: true,
          checksumVerified: true,
          storageType: 's3',
          serverSha256: actualSha256,
          hash: actualSha256,
          savedPath: record.relativePath,
          size: record.size,
          photoDate: record.photoDate,
          gpsLat: record.gpsLat ?? null,
          gpsLng: record.gpsLng ?? null,
          locationLabel: record.locationLabel ?? null,
          isFavorite: Boolean(record.isFavorite),
          userFolder: folderName,
          proxyQueued,
          ...(uploadSummary.photo ? { photo: uploadSummary.photo } : {}),
          ...(uploadSummary.storage ? { storage: uploadSummary.storage } : {}),
        });
      } catch (err) {
        const status = err.statusCode || 500;
        return res.status(status).json({
          success: false,
          checksumVerified: false,
          canReplaceWithProxy: false,
          error: err.message,
          ...(err.upgradeRequired ? { upgradeRequired: true } : {}),
          ...(err.storage ? { storage: err.storage } : {}),
        });
      }
    },

    /**
     * Initiates a direct-to-S3 Multipart Upload (`POST /api/upload/multipart/init`).
     */
    async initMultipartUpload(req, res) {
      let objectKey = '';
      let scopeKey = '__ROOT__';
      try {
        const s3Available = isS3Configured(config.s3);
        const routeDecision = await resolveUploadBackend(config, {
          user: req.userContext,
          s3Available,
          context: 'multipart_init',
        });
        const useHomeNode = routeDecision.backend === 'home_node';

        if (useHomeNode && routeDecision.online === false) {
          return res.status(503).json({
            success: false,
            code: 'HOME_NODE_OFFLINE',
            error: 'Home storage node is offline and S3 fallback is disabled.',
          });
        }
        if (!useHomeNode && !s3Available) {
          return res.status(501).json({
            success: false,
            error: 'S3/IDrive e2 is not configured on this server.',
          });
        }

        const body = req.body || {};
        const cleanHash = String(body.hash ?? body.expectedHash ?? '').trim().toLowerCase();
        if (!/^[a-f0-9]{64}$/.test(cleanHash)) {
          return res.status(400).json({
            success: false,
            error: 'Valid 64-character SHA-256 "hash" is required.',
          });
        }

        const rawFileName =
          String(body.originalFilename ?? body.filename ?? body.fileName ?? 'video.mp4').trim() || 'video.mp4';
        const mimeType = String(body.mimeType || 'application/octet-stream').trim() || 'application/octet-stream';
        const parsedSize = Number(body.sizeBytes ?? body.fileSize ?? 0);
        if (!Number.isFinite(parsedSize) || !Number.isInteger(parsedSize) || parsedSize <= 0) {
          return res.status(400).json({
            success: false,
            error: 'Valid positive integer "sizeBytes" is required.',
          });
        }
        if (config.maxFileSizeBytes > 0 && parsedSize > config.maxFileSizeBytes) {
          return res.status(413).json({
            success: false,
            error: 'Uploaded file exceeds maximum upload size.',
          });
        }

        const isFavorite = parseFavoriteFlag(
          (body.isFavorite ?? body.favorite) ?? req.headers['x-photo-favorite']
        );
        const capturedAt = body.capturedAt ?? body.photoDate ?? '';
        const createdAt = body.createdAt ?? body.capturedAt ?? '';
        const gpsLat = body.gpsLat !== undefined ? body.gpsLat : req.headers['x-gps-lat'];
        const gpsLng = body.gpsLng !== undefined ? body.gpsLng : req.headers['x-gps-lng'];
        const locationLabel = body.locationLabel !== undefined ? body.locationLabel : req.headers['x-location-label'];

        const { hashIndex, folderName, sub } = req.userContext;
        scopeKey = folderName || '__ROOT__';

        const lookupResult = await hashIndex.lookup(cleanHash);
        if (lookupResult.status !== 'missing' && lookupResult.record) {
          const existing = lookupResult.record;
          const isProxy = lookupResult.status === 'proxy';
          if (isFavorite && !existing.isFavorite && typeof hashIndex.setFavorite === 'function') {
            await hashIndex.setFavorite(lookupResult.masterHash, true);
            existing.isFavorite = true;
          }
          const keepOriginalOnDevice = Boolean(existing.keepOriginalOnDevice);
          return res.json({
            success: true,
            alreadyExists: true,
            deduplicated: true,
            isProxy,
            skipped: isProxy,
            checksumVerified: !isProxy,
            canDelete: !isProxy && !keepOriginalOnDevice,
            canReplaceWithProxy: !isProxy && !keepOriginalOnDevice,
            masterHash: lookupResult.masterHash,
            serverSha256: existing.diskHash || existing.hash,
            savedPath: existing.relativePath,
          });
        }

        const { year, dateFolder } = resolveCaptureDate({
          photoDate: capturedAt,
          originalName: rawFileName,
          createdAt,
        });
        const safeName = sanitizeFilename(rawFileName, mimeType, cleanHash);
        objectKey = buildS3ObjectKey({
          folderName,
          year,
          dateFolder,
          hash: cleanHash,
          fileName: safeName,
          prefix: config.s3.prefix,
        });

        const quotaBytes = contextService.getQuotaBytesForContext(req.userContext);
        if (quotaReservationService && quotaBytes > 0) {
          quotaReservationService.reserve({
            scopeKey,
            reservationId: objectKey,
            bytes: parsedSize,
            ttlMs: 3600 * 1000,
            usedBytes: hashIndex.getStorageUsage().usedBytes,
            quotaBytes,
          });
        } else {
          assertWithinQuota(hashIndex, quotaBytes, parsedSize);
        }

        if (useHomeNode) {
          // Release any multipart reservation and tell existing Android/iOS clients (HTTP 501)
          // to seamlessly switch to resumable 5 MB `/api/upload/chunked/*` uploads, which
          // bypass reverse-proxy body limits and stream directly to `home_node` on completion.
          if (quotaReservationService) {
            quotaReservationService.release(scopeKey, objectKey);
          }
          return res.status(501).json({
            success: false,
            strategy: 'chunked_gateway',
            storageBackend: 'home_node',
            error: 'Home storage node uses resumable chunked upload (/api/upload/chunked/*).',
          });
        }

        let created;
        try {
          created = await createMultipartUpload({
            s3Config: config.s3,
            key: objectKey,
            contentType: mimeType,
          });
        } catch (s3Err) {
          if (quotaReservationService) {
            quotaReservationService.release(scopeKey, objectKey);
          }
          throw s3Err;
        }

        const partSizeBytes = S3_MULTIPART_PART_SIZE_BYTES;
        const totalParts = Math.max(1, Math.ceil(parsedSize / partSizeBytes));
        const userSub = sub || folderName || '__ROOT__';

        const mpInitLive = parseLivePhotoFields(req, body);
        const mpInitMotion = parseMotionPhotoFields(req, body);
        const pendingPayload = {
          objectKey: created.key,
          folderName,
          userSub,
          uploadId: created.uploadId,
          fileName: safeName,
          mimeType,
          partSizeBytes,
          totalParts,
          expectedHash: cleanHash,
          expectedSize: parsedSize,
          expiresInSeconds: 3600,
          isFavorite,
          photoDate: capturedAt || '',
          photoCreatedAt: createdAt || '',
          gpsLat: gpsLat ?? null,
          gpsLng: gpsLng ?? null,
          locationLabel: locationLabel ?? null,
          liveGroupId: mpInitLive.liveGroupId,
          assetRole: mpInitLive.assetRole,
          contentIdentifier: mpInitLive.contentIdentifier,
          isMotionPhoto: mpInitMotion.isMotionPhoto,
          motionPhotoFormat: mpInitMotion.motionPhotoFormat,
        };
        if (pendingS3UploadStore) {
          await pendingS3UploadStore.record(pendingPayload);
        } else {
          fallbackMultipartSessions.set(created.uploadId, pendingPayload);
        }

        return res.json({
          success: true,
          alreadyExists: false,
          uploadId: created.uploadId,
          key: created.key,
          partSizeBytes,
          totalParts,
        });
      } catch (err) {
        return res.status(err.statusCode || 500).json({
          success: false,
          error: err.message,
          ...(err.upgradeRequired ? { upgradeRequired: true } : {}),
          ...(err.storage ? { storage: err.storage } : {}),
        });
      }
    },

    /**
     * Generates presigned PUT URLs for up to 20 multipart chunks (`POST /api/upload/multipart/part-urls`).
     */
    async getMultipartPartUrls(req, res) {
      try {
        if (!isS3Configured(config.s3)) {
          return res.status(501).json({ success: false, error: 'S3/IDrive e2 is not configured on this server.' });
        }
        const { uploadId, partNumbers } = req.body || {};
        if (!uploadId || !Array.isArray(partNumbers) || partNumbers.length === 0) {
          return res.status(400).json({
            success: false,
            error: '"uploadId" and non-empty "partNumbers" array are required.',
          });
        }
        if (partNumbers.length > 20) {
          return res.status(400).json({
            success: false,
            error: 'Maximum 20 partNumbers allowed per request.',
          });
        }

        const pending = getMultipartSession(uploadId);
        if (!pending) {
          return res.status(404).json({ success: false, error: 'Multipart upload session not found.' });
        }
        if (!isMultipartOwner(pending, req)) {
          return res.status(403).json({ success: false, error: 'Forbidden: uploadId belongs to another user.' });
        }

        const urls = [];
        for (const rawNum of partNumbers) {
          const partNumber = Number(rawNum);
          if (
            !Number.isInteger(partNumber) ||
            partNumber < 1 ||
            partNumber > 10000 ||
            (pending.totalParts > 0 && partNumber > pending.totalParts)
          ) {
            return res.status(400).json({
              success: false,
              error: `Invalid partNumber: ${rawNum}.`,
            });
          }
          const url = presignUploadPart({
            s3Config: config.s3,
            key: pending.objectKey,
            uploadId: pending.uploadId,
            partNumber,
            expiresIn: 900,
          });
          urls.push({ partNumber, url });
        }

        return res.json({
          success: true,
          uploadId: pending.uploadId,
          key: pending.objectKey,
          urls,
        });
      } catch (err) {
        return res.status(err.statusCode || 500).json({
          success: false,
          error: err.message,
        });
      }
    },

    /**
     * Completes an S3 Multipart Upload, verifies via HeadObject, indexes with GPS, and queues async proxy (`POST /api/upload/multipart/complete`).
     */
    async completeMultipartUpload(req, res) {
      try {
        if (!isS3Configured(config.s3)) {
          return res.status(501).json({ success: false, error: 'S3/IDrive e2 is not configured on this server.' });
        }
        const { uploadId, parts } = req.body || {};
        if (!uploadId || !Array.isArray(parts) || parts.length === 0) {
          return res.status(400).json({
            success: false,
            error: '"uploadId" and non-empty "parts" array are required.',
          });
        }

        const pending = getMultipartSession(uploadId);
        if (!pending) {
          return res.status(404).json({ success: false, error: 'Multipart upload session not found.' });
        }
        if (!isMultipartOwner(pending, req)) {
          return res.status(403).json({ success: false, error: 'Forbidden: uploadId belongs to another user.' });
        }

        const { hashIndex, folderName } = req.userContext;
        const scopeKey = folderName || '__ROOT__';
        const cleanObjectKey = pending.objectKey;
        const actualSha256 = pending.expectedHash;

        await completeMultipartUpload({
          s3Config: config.s3,
          key: cleanObjectKey,
          uploadId: pending.uploadId,
          parts,
        });

        let size;
        try {
          const head = await headS3Object({ s3Config: config.s3, objectKey: cleanObjectKey });
          if (!head.exists || head.size <= 0) {
            const err = new Error('Completed S3 multipart object not found or empty.');
            err.statusCode = 404;
            throw err;
          }
          size = head.size;
          if (pending.expectedSize > 0 && size !== pending.expectedSize) {
            const sizeErr = new Error(
              `S3 multipart object size mismatch: expected ${pending.expectedSize} bytes, got ${size} bytes.`
            );
            sizeErr.statusCode = 422;
            throw sizeErr;
          }
          const quotaBytes = contextService.getQuotaBytesForContext(req.userContext);
          const otherReserved = quotaReservationService
            ? quotaReservationService.getReservedBytes(scopeKey, { excludeReservationId: cleanObjectKey })
            : 0;
          assertWithinQuota(hashIndex, quotaBytes, size, otherReserved);
        } catch (verifyErr) {
          if (verifyErr.statusCode === 422 || verifyErr.statusCode === 507) {
            await deleteS3Object({ s3Config: config.s3, objectKey: cleanObjectKey }).catch(() => {});
          }
          if (pendingS3UploadStore) {
            await pendingS3UploadStore.remove(cleanObjectKey).catch(() => {});
          }
          fallbackMultipartSessions.delete(pending.uploadId);
          if (quotaReservationService) {
            quotaReservationService.release(scopeKey, cleanObjectKey);
          }
          throw verifyErr;
        }

        const { dateFolder, takenAt } = resolveCaptureDate({
          photoDate: pending.photoDate || '',
          originalName: pending.fileName || path.basename(cleanObjectKey),
          createdAt: pending.photoCreatedAt || '',
        });
        const geo = resolveGeoFields({
          exifMeta: null,
          gpsLat: pending.gpsLat,
          gpsLng: pending.gpsLng,
          locationLabel: pending.locationLabel,
        });
        const mpCompleteLive = parseLivePhotoFields(req);
        const mpContentId = mpCompleteLive.contentIdentifier || pending.contentIdentifier || null;
        const mpLiveGroupId = mpCompleteLive.liveGroupId || pending.liveGroupId || mpContentId || null;
        const mpAssetRole = mpLiveGroupId
          ? (mpCompleteLive.assetRole || pending.assetRole || 'primary')
          : null;
        const mpCompleteMotion = mergeMotionMeta(parseMotionPhotoFields(req), {
          isMotionPhoto: Boolean(pending.isMotionPhoto),
          motionPhotoFormat: pending.motionPhotoFormat || null,
        });
        const isFavorite = Boolean(pending.isFavorite);
        const record = await hashIndex.set(actualSha256, {
          hash: actualSha256,
          diskHash: actualSha256,
          storageType: 's3',
          storageBackend: 's3',
          relativePath: cleanObjectKey,
          originalName: sanitizeFilename(pending.fileName || path.basename(cleanObjectKey), pending.mimeType || '', actualSha256),
          size,
          photoDate: dateFolder,
          takenAt: takenAt || null,
          gpsLat: geo.gpsLat,
          gpsLng: geo.gpsLng,
          locationLabel: geo.locationLabel,
          isFavorite,
          favoritedAt: isFavorite ? new Date().toISOString() : null,
          ...(mpLiveGroupId
            ? {
                liveGroupId: mpLiveGroupId,
                assetRole: mpAssetRole,
                ...(mpContentId ? { contentIdentifier: mpContentId } : {}),
              }
            : {}),
          ...(mpCompleteMotion.isMotionPhoto
            ? { isMotionPhoto: true, motionPhotoFormat: mpCompleteMotion.motionPhotoFormat }
            : {}),
          uploadedAt: new Date().toISOString(),
        });

        if (pendingS3UploadStore) {
          await pendingS3UploadStore.remove(cleanObjectKey).catch(() => {});
        }
        fallbackMultipartSessions.delete(pending.uploadId);
        if (quotaReservationService) {
          quotaReservationService.release(scopeKey, cleanObjectKey);
        }

        const proxyQueued = maybeEnqueueAutoProxy({
          req,
          result: {
            success: true,
            hash: actualSha256,
            serverSha256: actualSha256,
            originalName: record.originalName,
          },
          hashIndex,
          storageDir: req.userContext.storageDir,
          folderName,
          source: 's3-multipart',
        });

        const uploadSummary = await attachUploadSummary({
          req,
          hashIndex,
          masterHash: actualSha256,
          fallbackRecord: record,
          mimeType: pending.mimeType || null,
        });

        return res.json({
          success: true,
          backedUp: true,
          canDelete: true,
          canReplaceWithProxy: true,
          checksumVerified: true,
          storageType: 's3',
          serverSha256: actualSha256,
          hash: actualSha256,
          savedPath: record.relativePath,
          size: record.size,
          photoDate: record.photoDate,
          gpsLat: record.gpsLat ?? null,
          gpsLng: record.gpsLng ?? null,
          locationLabel: record.locationLabel ?? null,
          isFavorite: Boolean(record.isFavorite),
          userFolder: folderName,
          proxyQueued,
          ...(uploadSummary.photo ? { photo: uploadSummary.photo } : {}),
          ...(uploadSummary.storage ? { storage: uploadSummary.storage } : {}),
        });
      } catch (err) {
        return res.status(err.statusCode || 500).json({
          success: false,
          checksumVerified: false,
          canReplaceWithProxy: false,
          error: err.message,
          ...(err.upgradeRequired ? { upgradeRequired: true } : {}),
          ...(err.storage ? { storage: err.storage } : {}),
        });
      }
    },

    /**
     * Aborts an in-progress S3 Multipart Upload and cleans up pending state (`POST /api/upload/multipart/abort`).
     */
    async abortMultipartUpload(req, res) {
      try {
        if (!isS3Configured(config.s3)) {
          return res.status(501).json({ success: false, error: 'S3/IDrive e2 is not configured on this server.' });
        }
        const { uploadId } = req.body || {};
        if (!uploadId) {
          return res.status(400).json({ success: false, error: '"uploadId" is required.' });
        }
        const pending = getMultipartSession(uploadId);
        if (!pending) {
          return res.status(404).json({ success: false, error: 'Multipart upload session not found.' });
        }
        if (!isMultipartOwner(pending, req)) {
          return res.status(403).json({ success: false, error: 'Forbidden: uploadId belongs to another user.' });
        }

        await abortMultipartUpload({
          s3Config: config.s3,
          key: pending.objectKey,
          uploadId: pending.uploadId,
        });

        const scopeKey = pending.folderName || '__ROOT__';
        if (pendingS3UploadStore) {
          await pendingS3UploadStore.remove(pending.objectKey).catch(() => {});
        }
        fallbackMultipartSessions.delete(pending.uploadId);
        if (quotaReservationService) {
          quotaReservationService.release(scopeKey, pending.objectKey);
        }

        return res.json({
          success: true,
          aborted: true,
          uploadId: pending.uploadId,
          key: pending.objectKey,
        });
      } catch (err) {
        return res.status(err.statusCode || 500).json({
          success: false,
          error: err.message,
        });
      }
    },

    async initChunkedUpload(req, res) {
      try {
        if (!chunkedUploadService) {
          return res.status(501).json({ success: false, error: 'Chunked uploads are not enabled.' });
        }
        const { storageDir, hashIndex, folderName } = req.userContext;
        const quotaBytes = contextService.getQuotaBytesForContext(req.userContext);
        const body = req.body || {};
        const result = await chunkedUploadService.initSession({
          storageDir,
          hashIndex,
          folderName,
          quotaBytes,
          minFreeDiskBytes: config.minFreeDiskBytes,
          maxFileSizeBytes: config.maxFileSizeBytes,
          fileName: body.originalFilename || body.fileName || body.filename || '',
          mimeType: body.mimeType || 'application/octet-stream',
          fileSize: body.fileSize,
          chunkSize: body.chunkSize,
          expectedHash: body.expectedHash || body.sha256 || '',
          strictChecksum: Boolean(body.strictChecksum),
          photoDate: body.photoDate || '',
          createdAt: body.createdAt || '',
          gpsLat: body.gpsLat,
          gpsLng: body.gpsLng,
          locationLabel: body.locationLabel,
          resumeUploadId: body.resumeUploadId || null,
        });
        return res.status(result.alreadyExists ? 200 : 201).json({
          success: true,
          ...result,
        });
      } catch (err) {
        return res.status(err.statusCode || 500).json({
          success: false,
          error: err.message,
          ...(err.storage ? { storage: err.storage } : {}),
        });
      }
    },

    async getChunkedUploadStatus(req, res) {
      try {
        if (!chunkedUploadService) {
          return res.status(501).json({ success: false, error: 'Chunked uploads are not enabled.' });
        }
        const { storageDir, folderName } = req.userContext;
        const status = await chunkedUploadService.getSessionStatus({
          uploadId: req.params.uploadId,
          storageDir,
          folderName,
        });
        if (!status) {
          return res.status(404).json({ success: false, error: 'Upload session not found.' });
        }
        return res.json({ success: true, ...status });
      } catch (err) {
        return res.status(err.statusCode || 500).json({ success: false, error: err.message });
      }
    },

    async uploadChunkPart(req, res) {
      try {
        if (!chunkedUploadService) {
          return res.status(501).json({ success: false, error: 'Chunked uploads are not enabled.' });
        }
        const { storageDir, folderName } = req.userContext;
        const expectedChunkSha256 = String(req.headers['x-chunk-sha256'] || '').trim();
        const result = await chunkedUploadService.writeChunkStream({
          uploadId: req.params.uploadId,
          chunkIndex: req.params.chunkIndex,
          req,
          storageDir,
          folderName,
          expectedChunkSha256,
        });
        return res.json({ success: true, ...result });
      } catch (err) {
        if (res.headersSent || res.writableEnded) return;
        return res.status(err.statusCode || 500).json({ success: false, error: err.message });
      }
    },

    async completeChunkedUpload(req, res) {
      try {
        if (!chunkedUploadService) {
          return res.status(501).json({ success: false, error: 'Chunked uploads are not enabled.' });
        }
        const { storageDir, hashIndex, folderName } = req.userContext;
        const quotaBytes = contextService.getQuotaBytesForContext(req.userContext);
        const body = req.body || {};

        let homeNodeConfig = null;
        let effectiveS3Config = getPrimaryS3Config();
        const chunkMode = String((config && config.storageMode) || 's3').trim().toLowerCase();
        if (chunkMode === 'home_node' || chunkMode === 'hybrid') {
          const target = await resolveUploadBackend(config, {
            user: req.userContext,
            s3Available: isS3Configured(config.s3),
            context: 'chunked_complete',
          });
          if (target.backend === 'home_node') {
            if (target.online === false) {
              return res.status(503).json({
                success: false,
                code: 'HOME_NODE_OFFLINE',
                error: 'Home storage node is offline and S3 fallback is disabled.',
              });
            }
            homeNodeConfig = config;
            effectiveS3Config = null;
          }
        }
        const callerOwnerId = req.userContext.sub || req.userContext.email || folderName || null;

        const result = await chunkedUploadService.completeSession({
          uploadId: req.params.uploadId,
          storageDir,
          hashIndex,
          folderName,
          quotaBytes,
          minFreeDiskBytes: config.minFreeDiskBytes,
          expectedHash: body.expectedHash || body.sha256 || '',
          strictChecksum: Boolean(body.strictChecksum),
          s3Config: effectiveS3Config,
          homeNodeConfig,
          ownerUserId: callerOwnerId,
        });
        const chunkLive = parseLivePhotoFields(req, body);
        if (chunkLive.liveGroupId && (result.serverSha256 || result.hash)) {
          await applyLivePhotoMetadata(hashIndex, result.serverSha256 || result.hash, chunkLive);
        }
        const chunkMotion = parseMotionPhotoFields(req, body);
        if (chunkMotion.isMotionPhoto && (result.serverSha256 || result.hash)) {
          await applyMotionPhotoMetadata(hashIndex, result.serverSha256 || result.hash, chunkMotion);
        }
        result.userFolder = folderName;
        result.proxyQueued = maybeEnqueueAutoProxy({
          req,
          result,
          hashIndex,
          storageDir,
          folderName,
          source: 'chunked-web',
        });
        const displayPath =
          result.storageType === 's3' || result.storageType === 'home_node' || !folderName
            ? result.savedPath
            : `${folderName}/${result.savedPath}`;
        console.log(
          `[${new Date().toISOString()}] CHUNKED_${result.status.toUpperCase()}${folderName ? ` [${folderName}]` : ''}: ${displayPath} (${result.hash.slice(0, 12)}..., ${result.size} bytes)`
        );
        return res.json(result);
      } catch (err) {
        return res.status(err.statusCode || 500).json({
          success: false,
          ...(err.code ? { code: err.code } : {}),
          error: err.message,
          ...(err.missingChunks ? { missingChunks: err.missingChunks } : {}),
          ...(err.storage ? { storage: err.storage } : {}),
        });
      }
    },

    async abortChunkedUpload(req, res) {
      try {
        if (!chunkedUploadService) {
          return res.status(501).json({ success: false, error: 'Chunked uploads are not enabled.' });
        }
        const { storageDir, folderName } = req.userContext;
        const ok = await chunkedUploadService.abortSession({
          uploadId: req.params.uploadId,
          storageDir,
          folderName,
        });
        return res.json({ success: true, aborted: ok });
      } catch (err) {
        return res.status(err.statusCode || 500).json({ success: false, error: err.message });
      }
    },
  };
}

module.exports = { createUploadController };
