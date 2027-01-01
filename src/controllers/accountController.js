/**
 * ACCOUNT & QUOTA INFO CONTROLLER
 *
 * Where this belongs: `src/controllers/accountController.js`.
 * Called by: `src/routes/accountRoutes.js` (`GET /api/storage` & `GET /api/whoami`, both after `authMiddleware`).
 * Calls: `contextService.buildStorageSummary(req.userContext)` and `s3Service.isS3Configured(...)`.
 * Returns: The logged-in user's assigned folder, storage usage vs. quota, and indexed photo count.
 */

const crypto = require('crypto');
const fsp = require('fs/promises');
const path = require('path');
const { isS3Configured, isPrimaryS3Backend, deleteS3ObjectsBatch } = require('../services/s3Service');
const { selectNodeForUser } = require('../models/userModel');
const { buildClearSessionCookieHeaders, isHttpsRequest } = require('../services/sessionStoreService');
const { logger } = require('../services/loggerService');

const STORAGE_SUMMARY_TIMEOUT_MS = 2500;

function timingSafeStringEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function createAccountController({
  config,
  contextService,
  userDirectory = null,
  albumStore = null,
  shareStore = null,
  sessionStore = null,
  ssdBufferService = null,
  stagingDrainWorker = null,
}) {
  function buildFastSqliteFallbackStorage(userCtx) {
    const usage =
      userCtx && userCtx.hashIndex && typeof userCtx.hashIndex.getStorageUsage === 'function'
        ? userCtx.hashIndex.getStorageUsage()
        : { usedBytes: 0, mastersBytes: 0, proxiesBytes: 0, itemCount: 0 };
    const quotaBytes =
      typeof contextService.getQuotaBytesForContext === 'function'
        ? contextService.getQuotaBytesForContext(userCtx)
        : 0;
    const remainingBytes = quotaBytes > 0 ? Math.max(0, quotaBytes - usage.usedBytes) : null;
    return {
      plan: 'free',
      subscriptionStatus: 'none',
      isOverQuota: quotaBytes > 0 && usage.usedBytes >= quotaBytes,
      usedBytes: usage.usedBytes || 0,
      reservedBytes: 0,
      mastersBytes: usage.mastersBytes || 0,
      proxiesBytes: usage.proxiesBytes || 0,
      itemCount: usage.itemCount || 0,
      proxiedItemCount: usage.proxiedItemCount || 0,
      proxiedOriginalsBytes: usage.proxiedOriginalsBytes || 0,
      proxiedBytes: usage.proxiedBytes || 0,
      spaceSavedBytes: usage.spaceSavedBytes || usage.estimatedSpaceSavedBytes || 0,
      estimatedSpaceSavedBytes: usage.estimatedSpaceSavedBytes || 0,
      quotaBytes: quotaBytes > 0 ? quotaBytes : null,
      remainingBytes,
      diskTotalBytes: null,
      diskFreeBytes: null,
      degraded: true,
    };
  }

  async function getBoundedStorageSummary(userCtx) {
    const folderKey = (userCtx && userCtx.folderName) || '__ROOT__';
    let timer = null;
    try {
      return await Promise.race([
        contextService.buildStorageSummary(userCtx),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            const timeoutErr = new Error('Storage summary probe timed out');
            timeoutErr.code = 'STORAGE_PROBE_TIMEOUT';
            reject(timeoutErr);
          }, STORAGE_SUMMARY_TIMEOUT_MS);
          if (typeof timer.unref === 'function') timer.unref();
        }),
      ]);
    } catch (err) {
      if (err && err.code === 'STORAGE_PROBE_TIMEOUT') {
        logger.warn({ folder: folderKey, timeoutMs: STORAGE_SUMMARY_TIMEOUT_MS }, 'storage_summary_timeout_fallback');
        return buildFastSqliteFallbackStorage(userCtx);
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function isCallerAdmin(req) {
    if (req.adminContext && req.adminContext.isAdmin === true) {
      return true;
    }
    const authHeader = String((req.headers && req.headers.authorization) || '').trim();
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const providedAdminKey = String(
      (req.headers && req.headers['x-admin-key']) || (req.query && req.query.adminKey) || bearer || ''
    ).trim();
    const providedAdminToken = String(
      (req.headers && req.headers['x-admin-token']) || bearer || ''
    ).trim();

    if (config.adminKey && timingSafeStringEqual(providedAdminKey, config.adminKey)) {
      return true;
    }
    if (config.adminToken && timingSafeStringEqual(providedAdminToken, config.adminToken)) {
      return true;
    }

    const userCtx = req.userContext || {};
    const cleanEmail = String(userCtx.email || '').trim().toLowerCase();
    const userRec =
      userDirectory &&
      ((userCtx.sub && userDirectory.getBySub(userCtx.sub)) ||
        (cleanEmail && userDirectory.getByEmail(cleanEmail)));
    if (userRec && userRec.isAdmin === true) {
      return true;
    }
    if (cleanEmail && config.adminEmails instanceof Set && config.adminEmails.has(cleanEmail)) {
      return true;
    }

    // Open local dev mode ONLY when neither admin credentials nor any user auth are configured
    const hasAdminConfig = Boolean(
      config.adminKey ||
        config.adminToken ||
        (config.adminEmails instanceof Set && config.adminEmails.size > 0)
    );
    const anyUserAuthConfigured = Boolean(
      (config.userKeyMap && config.userKeyMap.size > 0) ||
        config.apiKey ||
        config.googleClientId ||
        config.requireAuth
    );
    return !hasAdminConfig && !anyUserAuthConfigured;
  }

  function requireAdminForStorage(req, res) {
    if (isCallerAdmin(req)) return true;
    res.status(403).json({
      success: false,
      code: 'ADMIN_REQUIRED',
      error: 'Admin access is required.',
    });
    return false;
  }

  return {
    async getStorage(req, res) {
      try {
        const storage = await getBoundedStorageSummary(req.userContext);
        return res.json({
          success: true,
          userFolder: req.userContext.folderName || null,
          nodeId: req.userContext.nodeId || 'primary',
          ...storage,
        });
      } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
      }
    },

    async getMySyncStatus(req, res) {
      try {
        const hashIndex = req.userContext && req.userContext.hashIndex;
        let pendingCount = 0;
        let syncingCount = 0;
        let failedCount = 0;

        if (hashIndex && hashIndex.records && typeof hashIndex.records.values === 'function') {
          for (const rec of hashIndex.records.values()) {
            if (!rec || rec.deletedAt) continue;
            const mainState = String(rec.storageState || '').toLowerCase();
            const proxyState = String(rec.deviceProxyStorageState || '').toLowerCase();
            if (mainState === 'failed' || proxyState === 'failed') {
              failedCount += 1;
            } else if (mainState === 'syncing' || proxyState === 'syncing') {
              syncingCount += 1;
            } else if (mainState === 'staged' || proxyState === 'staged') {
              pendingCount += 1;
            }
          }
        }

        const acceptingUploads = ssdBufferService && typeof ssdBufferService.isAcceptingUploads === 'function'
          ? await ssdBufferService.isAcceptingUploads()
          : true;

        return res.json({
          success: true,
          pendingCount,
          syncingCount,
          failedCount,
          acceptingUploads,
        });
      } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
      }
    },

    async getStorageBufferStatus(req, res) {
      if (!requireAdminForStorage(req, res)) return undefined;
      try {
        const bufStatus = ssdBufferService
          ? await ssdBufferService.getStatus()
          : {
              enabled: false,
              stagingFiles: 0,
              stagingBytes: 0,
              stagingMaxBytes: (config.ssdBuffer && config.ssdBuffer.stagingMaxBytes) || 0,
              cacheFiles: 0,
              cacheBytes: 0,
              cacheMaxBytes: (config.ssdBuffer && config.ssdBuffer.cacheMaxBytes) || 0,
              pinnedProxyBytes: 0,
              freeDiskBytes: null,
              minFreeBytes: (config.ssdBuffer && config.ssdBuffer.minFreeBytes) || 0,
              perUserCache: [],
            };
        const workerStatus = stagingDrainWorker
          ? stagingDrainWorker.getWorkerStatus()
          : {
              syncingCount: 0,
              failedCount: 0,
              drainActiveWorkers: 0,
              lastDrainError: null,
            };
        return res.json({
          success: true,
          ...bufStatus,
          ...workerStatus,
        });
      } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
      }
    },

    async retryFailedDrain(req, res) {
      if (!requireAdminForStorage(req, res)) return undefined;
      try {
        if (!stagingDrainWorker || !ssdBufferService || !ssdBufferService.enabled) {
          return res.json({
            success: true,
            enabled: false,
            requeued: 0,
          });
        }
        const requeued = await stagingDrainWorker.retryFailed();
        return res.json({
          success: true,
          enabled: true,
          requeued,
        });
      } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
      }
    },

    async getWhoAmI(req, res) {
      try {
        const { folderName, hashIndex, email, name, nodeId, sub } = req.userContext;
        const storage = await getBoundedStorageSummary(req.userContext);
        const cleanEmail = String(email || '').trim().toLowerCase();
        const userRec =
          userDirectory &&
          ((sub && userDirectory.getBySub(sub)) ||
            (cleanEmail && userDirectory.getByEmail(cleanEmail)));
        const isAdmin = Boolean(
          (userRec && userRec.isAdmin === true) ||
            (cleanEmail && config.adminEmails instanceof Set && config.adminEmails.has(cleanEmail))
        );
        const reqBaseUrl = contextService.resolveRequestBaseUrl(req);
        const gatewayUrl = config.clientGatewayUrl || config.publicUrl || reqBaseUrl;
        const hasClusterNodes =
          (Array.isArray(config.storageNodes) && config.storageNodes.length > 0) ||
          (config.userNodeMap instanceof Map && config.userNodeMap.size > 0);
        let resolvedServerUrl = config.publicUrl || reqBaseUrl;
        if (hasClusterNodes && (cleanEmail || sub)) {
          const resolved = selectNodeForUser({
            sub: sub || userRec?.sub,
            email: cleanEmail || userRec?.email,
            publicBaseUrl: config.publicUrl || reqBaseUrl,
            config,
            existingNodeId: userRec?.nodeId || nodeId,
            existingAssignedUrl: userRec?.assignedUrl || null,
          });
          if (resolved && resolved.serverUrl) {
            resolvedServerUrl = resolved.serverUrl;
          }
        }
        return res.json({
          success: true,
          userFolder: folderName || null,
          email: email || null,
          name: name || null,
          isAdmin,
          nodeId: hasClusterNodes ? (nodeId || 'primary') : 'primary',
          gatewayUrl,
          serverUrl: resolvedServerUrl,
          indexedPhotos: hashIndex.size(),
          storageBackend: isPrimaryS3Backend(config) ? 's3' : 'disk',
          s3Enabled: isS3Configured(config.s3),
          storage,
        });
      } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
      }
    },

    /**
     * Permanently deletes the signed-in user's account, all cloud media (disk & S3),
     * albums, share links, device sessions, and local indexes (Apple Guideline 5.1.1(v) & Google Play).
     */
    async deleteAccount(req, res) {
      try {
        const body = req.body || {};
        if (String(body.confirm || '').trim().toUpperCase() !== 'DELETE') {
          return res.status(400).json({
            success: false,
            error: 'Account deletion requires explicit confirmation: { "confirm": "DELETE" }.',
          });
        }

        const { folderName, storageDir, hashIndex, sub, email } = req.userContext;
        let deletedPhotos = 0;
        let deletedS3Objects = 0;

        // 1. Delete all indexed originals & proxies (disk and/or rate-safe batched S3)
        if (hashIndex) {
          const allRecords = Array.from(hashIndex.records.values());
          const seenPaths = new Set();
          const s3KeysToDelete = [];
          const s3Active = isS3Configured(config.s3);
          for (const rec of allRecords) {
            if (!rec || !rec.relativePath || seenPaths.has(rec.relativePath)) continue;
            seenPaths.add(rec.relativePath);
            deletedPhotos += 1;
            if (rec.storageType === 's3' && s3Active) {
              s3KeysToDelete.push(rec.relativePath);
            } else if (storageDir) {
              await fsp.rm(path.join(storageDir, rec.relativePath), { force: true }).catch(() => {});
            }
            const proxyRel = rec.proxyRelativePath || rec.proxyPath;
            if (proxyRel) {
              if (rec.proxyStorageType === 's3' && s3Active) {
                s3KeysToDelete.push(proxyRel);
              } else if (storageDir) {
                await fsp.rm(path.join(storageDir, proxyRel), { force: true }).catch(() => {});
              }
            }
            const videoProxyRel = rec.videoProxyRelativePath || rec.videoProxyPath;
            if (videoProxyRel) {
              if (rec.videoProxyStorageType === 's3' && s3Active) {
                s3KeysToDelete.push(videoProxyRel);
              } else if (storageDir) {
                await fsp.rm(path.join(storageDir, videoProxyRel), { force: true }).catch(() => {});
              }
            }
          }
          if (s3KeysToDelete.length > 0 && s3Active) {
            const batchRes = await deleteS3ObjectsBatch({
              s3Config: config.s3,
              objectKeys: s3KeysToDelete,
              batchSize: 100,
              concurrency: 4,
            });
            deletedS3Objects += batchRes.deletedCount;
          }
          hashIndex.records.clear();
          hashIndex.proxyToMaster.clear();
          hashIndex._markDirty();
          await hashIndex.persist().catch(() => {});
          if (folderName) {
            await hashIndex.flush({ close: true }).catch(() => {});
            await fsp.rm(hashIndex.hashIndexFile, { force: true }).catch(() => {});
            if (hashIndex.sqliteFile) {
              await fsp.rm(hashIndex.sqliteFile, { force: true }).catch(() => {});
              await fsp.rm(`${hashIndex.sqliteFile}-wal`, { force: true }).catch(() => {});
              await fsp.rm(`${hashIndex.sqliteFile}-shm`, { force: true }).catch(() => {});
            }
          }
        }

        // 2. Remove user's thumb-cache & isolated storage folder (never remove shared root storageDir)
        const thumbSubdir = folderName ? path.join(config.dataDir, 'thumb-cache', folderName) : null;
        if (thumbSubdir) {
          await fsp.rm(thumbSubdir, { recursive: true, force: true }).catch(() => {});
        }
        if (folderName && storageDir && storageDir !== config.storageDir) {
          await fsp.rm(storageDir, { recursive: true, force: true }).catch(() => {});
          contextService.folderContexts.delete(folderName);
        }

        // 3. Delete user's albums & revoke all public share links
        let deletedAlbums = 0;
        if (albumStore && typeof albumStore.listForOwner === 'function') {
          const userAlbums = albumStore.listForOwner(folderName || '');
          for (const alb of userAlbums) {
            if (await albumStore.delete(alb.id, folderName || '').catch(() => false)) {
              deletedAlbums += 1;
            }
          }
        }
        let revokedShares = 0;
        if (shareStore && typeof shareStore.listForOwner === 'function') {
          const userShares = shareStore.listForOwner(folderName || '');
          for (const sh of userShares) {
            if (await shareStore.revoke(sh.token, folderName || '').catch(() => false)) {
              revokedShares += 1;
            }
          }
        }

        // 4. Revoke all active device sessions & remove user profile from UserDirectory
        let revokedSessions = 0;
        if (sessionStore) {
          revokedSessions = await sessionStore.revokeAllForUser({ sub, email, folderName });
        }
        if (userDirectory && (sub || email)) {
          await userDirectory.deleteUser(sub || email).catch(() => {});
        }

        res.setHeader('Set-Cookie', buildClearSessionCookieHeaders({ secure: isHttpsRequest(req) }));
        logger.info('User account permanently deleted', {
          reqId: req.requestId || null,
          userFolder: folderName || '__ROOT__',
          deletedPhotos,
          deletedAlbums,
          revokedShares,
          revokedSessions,
        });

        return res.json({
          success: true,
          deleted: true,
          deletedPhotos,
          deletedS3Objects,
          deletedAlbums,
          revokedShares,
          revokedSessions,
        });
      } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
      }
    },
  };
}

module.exports = { createAccountController };
