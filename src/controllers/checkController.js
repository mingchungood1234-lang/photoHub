/**
 * PRE-UPLOAD DEDUPLICATION & PROXY STATUS CONTROLLER
 *
 * Where this belongs: `src/controllers/checkController.js`.
 * Called by: `src/routes/uploadRoutes.js` (`GET /api/check/:hash`, `POST /api/check`, `POST /api/check/batch`).
 * Reads from: `req.userContext.hashIndex` (`models/hashIndexModel.js`).
 * Why it exists: Before uploading a giant photo or video, the phone sends its SHA-256 hash here.
 * If the server already has the master (or recognizes it as a compressed proxy), the phone skips
 * uploading and immediately learns `canReplaceWithProxy`, `hasProxy`, `isProtectedOriginal`,
 * and Live/Motion Photo pairing state (`isLivePhoto`, `pairedVideoHash`, `isMotionPhoto`, `isTrashed`).
 */

function formatCheckPayload(lookupResult, reqHash, folderName, { trashedLookup = null, hashIndex = null } = {}) {
  const activeRecord = lookupResult && lookupResult.record;
  const trashedRecord = !activeRecord && trashedLookup && trashedLookup.record ? trashedLookup.record : null;
  const record = activeRecord || trashedRecord;
  const isTrashed = Boolean(trashedRecord && trashedRecord.deletedAt);
  const exists = Boolean(lookupResult && lookupResult.status !== 'missing');
  const isMaster = Boolean(lookupResult && lookupResult.status === 'master');
  const isProxy = Boolean(lookupResult && lookupResult.status === 'proxy');
  const keepOriginalOnDevice = Boolean(activeRecord && activeRecord.keepOriginalOnDevice);
  const hasProxy = Boolean(activeRecord && activeRecord.proxyHash);
  const proxySize = (activeRecord && (activeRecord.proxySize || activeRecord.videoProxySize)) || null;
  const pairedVideoHash = record && record.pairedVideoHash ? record.pairedVideoHash : null;
  const isLivePhoto = Boolean(record && record.isLivePhoto && pairedVideoHash);
  const isMotionPhoto = Boolean(record && record.isMotionPhoto);
  const motionPhotoFormat = (record && record.motionPhotoFormat) || null;
  const assetRole = (record && record.assetRole) || (record ? 'primary' : null);
  const liveGroupId = (record && record.liveGroupId) || null;
  const contentIdentifier = (record && record.contentIdentifier) || null;
  const originalName = record ? (record.originalName || null) : null;
  const storageState = activeRecord ? (activeRecord.storageState || 'synced') : null;
  const safeToDeleteLocal = Boolean(
    activeRecord &&
      isMaster &&
      !keepOriginalOnDevice &&
      (hashIndex && typeof hashIndex.computeSafeToDeleteLocal === 'function'
        ? hashIndex.computeSafeToDeleteLocal(activeRecord)
        : storageState === 'synced')
  );

  return {
    exists,
    isMaster,
    isProxy,
    hasProxy,
    proxySize,
    isProtectedOriginal: keepOriginalOnDevice,
    keepOriginalOnDevice,
    canDelete: isMaster && !keepOriginalOnDevice && safeToDeleteLocal,
    canReplaceWithProxy: isMaster && !keepOriginalOnDevice && safeToDeleteLocal,
    storageState,
    safeToDeleteLocal,
    syncedAt: (activeRecord && activeRecord.syncedAt) || null,
    masterHash: (lookupResult && lookupResult.masterHash) || (trashedLookup && trashedLookup.masterHash) || null,
    ...(folderName !== undefined ? { userFolder: folderName } : {}),
    ...(reqHash !== undefined ? { hash: reqHash } : {}),
    savedPath: activeRecord ? activeRecord.relativePath : null,
    originalName,
    originalFilename: originalName,
    size: record && Number.isFinite(record.size) ? record.size : null,
    isLivePhoto,
    pairedVideoHash,
    primaryPhotoHash: (record && record.primaryPhotoHash) || null,
    isMotionPhoto,
    motionPhotoFormat,
    assetRole,
    liveGroupId,
    contentIdentifier,
    isTrashed,
    inTrash: isTrashed,
  };
}

function createCheckController() {
  async function lookupWithTrashFallback(hashIndex, normalized) {
    const lookupResult = await hashIndex.lookup(normalized);
    if (lookupResult.status !== 'missing') {
      return { lookupResult, trashedLookup: null };
    }
    const trashedLookup = await hashIndex.lookup(normalized, { includeTrashed: true });
    if (trashedLookup.status !== 'missing' && trashedLookup.record && trashedLookup.record.deletedAt) {
      return { lookupResult, trashedLookup };
    }
    return { lookupResult, trashedLookup: null };
  }

  async function checkSingleHash(req, res, rawHash) {
    try {
      const { hashIndex, folderName } = req.userContext;
      const normalized = String(rawHash || '').trim().toLowerCase();
      const { lookupResult, trashedLookup } = await lookupWithTrashFallback(hashIndex, normalized);
      return res.json({
        success: true,
        ...formatCheckPayload(lookupResult, normalized, folderName, { trashedLookup, hashIndex }),
      });
    } catch (err) {
      return res.status(500).json({
        success: false,
        exists: false,
        canDelete: false,
        canReplaceWithProxy: false,
        error: err.message,
      });
    }
  }

  return {
    checkByParam(req, res) {
      return checkSingleHash(req, res, req.params.hash);
    },

    async checkByBody(req, res) {
      if (req.body && Array.isArray(req.body.hashes)) {
        const hashes = req.body.hashes;
        if (hashes.length > 100) {
          return res.status(400).json({
            success: false,
            error: 'Maximum 100 hashes per POST /api/check batch request',
          });
        }
        try {
          const { hashIndex } = req.userContext;
          const results = {};
          for (const rawHash of hashes) {
            if (typeof rawHash !== 'string' || !rawHash.trim()) continue;
            const normalized = rawHash.trim().toLowerCase();
            const { lookupResult, trashedLookup } = await lookupWithTrashFallback(hashIndex, normalized);
            results[normalized] = formatCheckPayload(lookupResult, undefined, undefined, { trashedLookup, hashIndex });
          }
          return res.json({
            success: true,
            results,
          });
        } catch (err) {
          return res.status(500).json({
            success: false,
            error: err.message,
          });
        }
      }
      const hash = req.body && (req.body.hash || req.body.sha256);
      if (!hash || typeof hash !== 'string') {
        return res.status(400).json({
          success: false,
          exists: false,
          canDelete: false,
          canReplaceWithProxy: false,
          error: 'Missing "hash" or "hashes" field in JSON body',
        });
      }
      return checkSingleHash(req, res, hash);
    },

    async checkBatch(req, res) {
      try {
        const hashes = req.body && req.body.hashes;
        if (!Array.isArray(hashes)) {
          return res.status(400).json({
            success: false,
            error: 'Missing "hashes" array in JSON body',
          });
        }
        if (hashes.length > 500) {
          return res.status(400).json({
            success: false,
            error: 'Maximum 500 hashes per batch request',
          });
        }

        const { hashIndex } = req.userContext;
        const results = {};
        for (const rawHash of hashes) {
          if (typeof rawHash !== 'string' || !rawHash.trim()) continue;
          const normalized = rawHash.trim().toLowerCase();
          const { lookupResult, trashedLookup } = await lookupWithTrashFallback(hashIndex, normalized);
          results[normalized] = formatCheckPayload(lookupResult, undefined, undefined, { trashedLookup, hashIndex });
        }

        return res.json({
          success: true,
          results,
        });
      } catch (err) {
        return res.status(500).json({
          success: false,
          error: err.message,
        });
      }
    },
  };
}

module.exports = { createCheckController, formatCheckPayload };
