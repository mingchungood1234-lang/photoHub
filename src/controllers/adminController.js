/**
 * ADMIN DASHBOARD & SERVER CAPACITY CONTROLLER
 *
 * Where this belongs: `src/controllers/adminController.js`.
 * Called by: `src/routes/adminRoutes.js` (`/admin` HTML page + `/api/admin/*` APIs after `adminAuthMiddleware`).
 * Calls: `services/contextService.js` (`getServerCapacitySummary`, `rescanFolders`),
 *        `models/userModel.js` (`UserDirectory.setQuotaOverride`), `config/env.js` (`gbToBytes`).
 */

const os = require('os');
const path = require('path');
const { isS3Configured, isPrimaryS3Backend, testS3Connection } = require('../services/s3Service');
const { checkHomeNodeHealth, isHomeNodeConfigured } = require('../services/homeNodeService');
const { getRecentErrorLogs } = require('../services/loggerService');
const { validateHttpsUrl, validateHttpOrHttpsUrl } = require('../services/runtimeConfigService');
const {
  isVideoFilename,
  isNonBrowserImageFilename,
  hasHeifConvert,
  getCapabilities: getProxyCapabilities,
} = require('../services/proxyService');
const { runStorageHygiene } = require('../services/storageHygieneService');
const {
  runMetadataBackup,
  listMetadataBackups,
  streamBackupZip,
} = require('../services/metadataBackupService');
const { gbToBytes } = require('../config/env');

const DASHBOARD_HTML_PATH = path.join(__dirname, '..', 'views', 'adminDashboard.html');

function createAdminController({
  config,
  runtimeConfigService = null,
  contextService,
  userDirectory,
  nodeAllocationService = null,
  shareStore = null,
  albumStore = null,
  proxyQueue = null,
  chunkedUploadService = null,
  pendingS3UploadStore = null,
  billingService = null,
  quotaReservationService = null,
}) {
  function getHashIndexForFolderKey(folderKey) {
    if (!folderKey || folderKey === '__ROOT__' || folderKey === '/') {
      return {
        folderName: null,
        storageDir: config.storageDir,
        hashIndex: contextService.defaultHashIndex,
      };
    }
    return contextService.folderContexts.get(folderKey) || null;
  }

  return {
    getDashboardPage(req, res) {
      return res.sendFile(DASHBOARD_HTML_PATH, { dotfiles: 'allow' });
    },

    async getOverview(req, res) {
      try {
        const reqBaseUrl = contextService.resolveRequestBaseUrl(req);
        const capacity = await contextService.getServerCapacitySummary({ publicBaseUrl: reqBaseUrl });
        const nodeTelemetry = nodeAllocationService
          ? await nodeAllocationService.probeAllStorageNodes({ publicBaseUrl: reqBaseUrl })
          : [];
        const nodes = nodeTelemetry.map((entry) => ({
          id: entry.node.id,
          url: entry.node.url,
          isLocal: entry.isLocal,
          reachable: entry.reachable,
          error: entry.error,
          isFullForNewUsers: entry.capacity ? entry.capacity.isFullForNewUsers : null,
          newSignupBlockReason: entry.capacity ? entry.capacity.newSignupBlockReason : null,
          totalUsedBytes: entry.capacity ? entry.capacity.totalUsedBytes : null,
          totalAllocatedQuotaBytes: entry.capacity ? entry.capacity.totalAllocatedQuotaBytes : null,
          diskFreeBytes: entry.capacity ? entry.capacity.diskFreeBytes : null,
          registeredUserCount: entry.capacity ? entry.capacity.registeredUserCount : null,
          maxUsers: entry.capacity ? entry.capacity.maxUsers : null,
        }));

        const albumStats = albumStore
          ? albumStore.getStatsByFolder()
          : { totalAlbums: 0, countsByFolder: new Map() };

        // Enrich per-user rows & global analytics (photos vs videos, proxy coverage, GPS, trash, albums)
        let totalPhotosCount = 0;
        let totalVideosCount = 0;
        let totalGeoTagged = 0;
        let totalWithProxy = 0;
        let totalLegacyHeicProxies = 0;
        let totalTrashBytes = 0;
        let totalTrashItems = 0;
        const countedFolders = new Set();

        for (const row of capacity.users || []) {
          const ctx = getHashIndexForFolderKey(row.folderKey);
          row.albumCount = albumStats.countsByFolder.get(row.folderKey) || 0;
          const userRec =
            (row.id && userDirectory.getBySub(row.id)) ||
            (row.email && userDirectory.getByEmail(row.email)) ||
            null;
          row.reservedBytes = quotaReservationService
            ? quotaReservationService.getReservedBytes(row.folderKey || '__ROOT__')
            : 0;
          row.plan = (userRec && userRec.plan) || 'free';
          row.subscriptionStatus = (userRec && userRec.subscriptionStatus) || 'none';
          row.subscriptionInterval = (userRec && userRec.subscriptionInterval) || null;
          row.subscriptionExpiresAt = (userRec && userRec.subscriptionExpiresAt) || null;
          row.walletBalanceSen = Math.max(0, Math.round(Number(userRec && userRec.walletBalanceSen) || 0));
          row.paygLastBilledDate = (userRec && userRec.paygLastBilledDate) || null;
          row.effectiveQuotaBytes = row.quotaBytes !== undefined ? row.quotaBytes : null;
          row.isOverQuota = Boolean(row.quotaBytes && row.quotaBytes > 0 && row.usedBytes >= row.quotaBytes);
          if (ctx && ctx.hashIndex) {
            const usage = ctx.hashIndex.getStorageUsage();
            row.trashBytes = usage.trashBytes || 0;
            row.trashItemCount = usage.trashItemCount || 0;
            const masters = ctx.hashIndex.listMasters();
            let withProxy = 0;
            let vidCnt = 0;
            let geoCnt = 0;
            let heicProxyCnt = 0;
            for (const m of masters) {
              if (m.hasProxy || m.hasPreview) withProxy += 1;
              if (isVideoFilename(m.originalName || m.savedPath || '')) vidCnt += 1;
              if (typeof m.gpsLat === 'number' && typeof m.gpsLng === 'number') geoCnt += 1;
            }
            for (const { entry } of ctx.hashIndex._getUniqueMasterRecords()) {
              if (
                entry &&
                !entry.deletedAt &&
                entry.proxyRelativePath &&
                isNonBrowserImageFilename(entry.proxyRelativePath)
              ) {
                heicProxyCnt += 1;
              }
            }
            row.videoCount = vidCnt;
            row.photoCount = masters.length - vidCnt;
            row.geoTaggedCount = geoCnt;
            row.legacyHeicProxyCount = heicProxyCnt;
            row.proxyCoveragePct =
              masters.length > 0 ? Math.round((withProxy / masters.length) * 100) : 100;

            if (!countedFolders.has(row.folderKey)) {
              countedFolders.add(row.folderKey);
              totalVideosCount += vidCnt;
              totalPhotosCount += masters.length - vidCnt;
              totalGeoTagged += geoCnt;
              totalWithProxy += withProxy;
              totalLegacyHeicProxies += heicProxyCnt;
              totalTrashBytes += usage.trashBytes || 0;
              totalTrashItems += usage.trashItemCount || 0;
            }
          } else {
            row.trashBytes = 0;
            row.trashItemCount = 0;
            row.videoCount = 0;
            row.photoCount = row.itemCount || 0;
            row.geoTaggedCount = 0;
            row.legacyHeicProxyCount = 0;
            row.proxyCoveragePct = 100;
          }
        }

        const totalActiveMedia = totalPhotosCount + totalVideosCount;
        const proxyQueueStatus = proxyQueue
          ? await proxyQueue.getStatus()
          : { queued: 0, active: 0, completed: 0, skipped: 0, failed: 0, recentJobs: [], capabilities: await getProxyCapabilities() };
        const activeShares = shareStore ? shareStore.listAll() : [];
        const chunkedUploads = chunkedUploadService ? chunkedUploadService.listActiveSessions() : [];
        const billingOrders = billingService ? billingService.listAllOrders({ limit: 50 }) : [];
        const pendingBillingOrdersCount = billingOrders.filter(
          (o) => o.status === 'pending_payment' || o.status === 'pending'
        ).length;
        const mem = process.memoryUsage();
        let sqliteJournalMode = 'json';
        try {
          const defIdx = contextService.defaultHashIndex;
          if (defIdx && defIdx.storageEngine === 'sqlite' && defIdx.sqliteStore && defIdx.sqliteStore.db) {
            const row = defIdx.sqliteStore.db.prepare('PRAGMA journal_mode').get();
            sqliteJournalMode = String((row && (row.journal_mode || Object.values(row)[0])) || 'wal').toLowerCase();
          }
        } catch {
          sqliteJournalMode = 'unknown';
        }

        const homeNodeHealth = isHomeNodeConfigured(config)
          ? await checkHomeNodeHealth(config)
          : { configured: false, online: false, latencyMs: null, error: null, cached: false };

        return res.json({
          success: true,
          server: {
            storageDir: config.storageDir,
            storageBackend: isPrimaryS3Backend(config) ? 's3' : 'disk',
            storageMode: config.storageMode || 's3',
            homeNodeHealth,
            s3Enabled: isS3Configured(config.s3),
            s3StreamProxy: Boolean(config.s3 && config.s3.streamProxy !== false),
            s3Bucket: (config.s3 && config.s3.bucket) || '',
            s3Region: (config.s3 && config.s3.region) || 'us-east-1',
            sqliteJournalMode,
            googleEnabled: Boolean(config.googleClientId && config.googleClientSecret),
            nodeCount: config.storageNodes.length || 1,
            nodeAllocationMode: config.nodeAllocationMode || 'ordered',
          },
          runtimeConfig: runtimeConfigService ? runtimeConfigService.getEffectiveConfig() : null,
          recentErrorLogs: getRecentErrorLogs(50),
          billing: {
            provider: billingService ? billingService.getActiveProvider() : 'manual',
            currency: (config.billing && config.billing.currency) || 'MYR',
            pendingCount: pendingBillingOrdersCount,
            orders: billingOrders,
          },
          system: {
            nodeVersion: process.version,
            platform: `${os.platform()} ${os.arch()}`,
            uptimeSeconds: Math.round(process.uptime()),
            rssBytes: mem.rss,
            heapUsedBytes: mem.heapUsed,
            heapTotalBytes: mem.heapTotal,
            cpuCount: os.cpus().length,
            loadAvg: os.loadavg ? os.loadavg().map((n) => Math.round(n * 100) / 100) : [0, 0, 0],
            sqliteJournalMode,
            capabilities: proxyQueueStatus.capabilities,
          },
          analytics: {
            totalPhotosCount,
            totalVideosCount,
            totalGeoTagged,
            totalAlbums: albumStats.totalAlbums,
            totalTrashBytes,
            totalTrashItems,
            proxyCoveragePct:
              totalActiveMedia > 0 ? Math.round((totalWithProxy / totalActiveMedia) * 100) : 100,
            legacyHeicProxyCount: totalLegacyHeicProxies,
            activeShareCount: activeShares.length,
            totalShareViews: activeShares.reduce((s, x) => s + (Number(x.viewCount) || 0), 0),
          },
          proxyQueue: proxyQueueStatus,
          activeShares,
          chunkedUploads,
          capacity,
          nodes,
        });
      } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
      }
    },

    async rescanStorage(req, res) {
      try {
        const folderKey = req.body && req.body.folderKey ? String(req.body.folderKey) : null;
        const rescanned = await contextService.rescanFolders(folderKey);
        return res.json({ success: true, rescanned });
      } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
      }
    },

    async generateMissingProxies(req, res) {
      try {
        if (!proxyQueue) {
          return res.status(501).json({ success: false, error: 'Background proxy queue is not enabled.' });
        }
        const folderKey = req.body && req.body.folderKey ? String(req.body.folderKey) : null;
        await contextService.getServerCapacitySummary();
        let queuedCount = 0;
        if (folderKey) {
          const ctx = getHashIndexForFolderKey(folderKey);
          if (ctx) {
            queuedCount += proxyQueue.enqueueMissingForContext(ctx);
          }
        } else {
          queuedCount += proxyQueue.enqueueMissingForContext({
            folderName: null,
            storageDir: config.storageDir,
            hashIndex: contextService.defaultHashIndex,
          });
          for (const ctx of contextService.folderContexts.values()) {
            queuedCount += proxyQueue.enqueueMissingForContext(ctx);
          }
        }
        return res.json({
          success: true,
          queuedCount,
          proxyQueue: await proxyQueue.getStatus(),
        });
      } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
      }
    },

    async migrateHeicProxies(req, res) {
      try {
        if (!proxyQueue) {
          return res.status(501).json({ success: false, error: 'Background proxy queue is not enabled.' });
        }
        const folderKey = req.body && req.body.folderKey ? String(req.body.folderKey) : null;
        const warmThumbs = !(req.body && req.body.warmThumbs === false);
        const limit = Math.min(5000, Math.max(1, Number((req.body && req.body.limit) || 1000)));
        const heicSupported = await hasHeifConvert();

        await contextService.getServerCapacitySummary();
        let queuedCount = 0;
        let heicQueued = 0;
        let thumbWarmQueued = 0;

        const enqueueFor = (ctx) => {
          if (!ctx) return;
          const remaining = Math.max(0, limit - queuedCount);
          if (remaining <= 0) return;
          const out = proxyQueue.enqueueHeicMigrationForContext(ctx, {
            limit: remaining,
            warmThumbs,
          });
          queuedCount += out.queuedCount || 0;
          heicQueued += out.heicQueued || 0;
          thumbWarmQueued += out.thumbWarmQueued || 0;
        };

        if (folderKey) {
          enqueueFor(getHashIndexForFolderKey(folderKey));
        } else {
          enqueueFor({
            folderName: null,
            storageDir: config.storageDir,
            hashIndex: contextService.defaultHashIndex,
          });
          for (const ctx of contextService.folderContexts.values()) {
            enqueueFor(ctx);
          }
        }

        return res.json({
          success: true,
          queuedCount,
          heicQueued,
          thumbWarmQueued,
          heicSupported,
          proxyQueue: await proxyQueue.getStatus(),
        });
      } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
      }
    },

    async cleanupHygiene(req, res) {
      try {
        const minTempAgeMs =
          req.body && req.body.minTempAgeMs !== undefined
            ? Math.max(0, Number(req.body.minTempAgeMs) || 0)
            : 30 * 60 * 1000;
        const sweepUnindexedS3Orphans = Boolean(req.body && req.body.sweepUnindexedS3Orphans);
        const s3OrphanMaxAgeMs =
          req.body && req.body.s3OrphanMaxAgeMs !== undefined
            ? Math.max(0, Number(req.body.s3OrphanMaxAgeMs) || 0)
            : null;
        const report = await runStorageHygiene({
          config,
          contextService,
          chunkedUploadService,
          pendingS3UploadStore,
          minTempAgeMs,
          s3OrphanMaxAgeMs,
          sweepUnindexedS3Orphans,
        });
        return res.json({
          success: true,
          ...report,
        });
      } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
      }
    },

    async revokeShareAdmin(req, res) {
      try {
        if (!shareStore) {
          return res.status(501).json({ success: false, error: 'Share store unavailable.' });
        }
        const ok = await shareStore.adminRevokeShare(req.params.token);
        if (!ok) {
          return res.status(404).json({ success: false, error: 'Share link not found.' });
        }
        return res.json({ success: true, revoked: true });
      } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
      }
    },

    async abortChunkedUploadAdmin(req, res) {
      try {
        if (!chunkedUploadService) {
          return res.status(501).json({ success: false, error: 'Chunked upload service unavailable.' });
        }
        const ok = await chunkedUploadService.adminAbortSession(req.params.uploadId);
        if (!ok) {
          return res.status(404).json({ success: false, error: 'Upload session not found.' });
        }
        return res.json({ success: true, aborted: true });
      } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
      }
    },

    async updateUserQuota(req, res) {
      try {
        const body = req.body || {};
        const paramId = req.params && req.params.id ? decodeURIComponent(req.params.id) : '';
        const target = String(paramId || body.sub || body.email || '').trim();
        if (!target) {
          return res.status(400).json({
            success: false,
            error: 'Missing user identifier ("id" param, "sub", or "email").',
          });
        }

        const updatePayload = {};
        if (body.plan !== undefined) {
          updatePayload.plan = body.plan;
        }
        if (body.subscriptionStatus !== undefined) {
          updatePayload.subscriptionStatus = body.subscriptionStatus;
        }
        if (body.subscriptionInterval !== undefined) {
          updatePayload.subscriptionInterval = body.subscriptionInterval;
        }
        if (body.subscriptionExpiresAt !== undefined) {
          updatePayload.subscriptionExpiresAt = body.subscriptionExpiresAt;
        }
        if (body.resetToDefault === true) {
          updatePayload.resetToDefault = true;
        } else if (body.unlimited === true) {
          updatePayload.unlimited = true;
        } else if (body.quotaBytes !== undefined) {
          if (body.quotaBytes === null) {
            updatePayload.quotaBytes = null;
          } else {
            const parsedBytes = Number(body.quotaBytes);
            if (!Number.isFinite(parsedBytes) || parsedBytes < 0) {
              return res.status(400).json({
                success: false,
                error: '"quotaBytes" must be a non-negative number or null.',
              });
            }
            updatePayload.quotaBytes = Math.floor(parsedBytes);
          }
        } else if (body.quotaGb !== undefined) {
          const parsedGb = Number(body.quotaGb);
          if (!Number.isFinite(parsedGb) || parsedGb < 0) {
            return res.status(400).json({
              success: false,
              error: '"quotaGb" must be a non-negative number (0 resets to default/free tier).',
            });
          }
          updatePayload.quotaBytes = parsedGb === 0 ? null : gbToBytes(parsedGb);
        }

        const hasWalletDelta =
          body.walletCreditDeltaSen !== undefined &&
          body.walletCreditDeltaSen !== null &&
          Number(body.walletCreditDeltaSen) !== 0;

        if (
          Object.keys(updatePayload).length === 0 &&
          !hasWalletDelta
        ) {
          return res.status(400).json({
            success: false,
            error:
              'Provide at least one of "plan", "quotaGb", "quotaBytes", "unlimited", "resetToDefault", "walletCreditDeltaSen", or "subscriptionExpiresAt".',
          });
        }

        let updated = null;
        if (Object.keys(updatePayload).length > 0) {
          updated = await userDirectory.updateUserQuota(target, updatePayload);
          if (!updated) {
            return res.status(404).json({
              success: false,
              error: 'User record not found in users.json.',
            });
          }
        }

        if (hasWalletDelta) {
          const deltaSen = Math.round(Number(body.walletCreditDeltaSen));
          if (!Number.isFinite(deltaSen)) {
            return res.status(400).json({
              success: false,
              error: '"walletCreditDeltaSen" must be an integer number of sen/cents.',
            });
          }
          const existingBefore = updated || userDirectory.getBySub(target) || userDirectory.getByEmail(target);
          if (!existingBefore) {
            return res.status(404).json({
              success: false,
              error: 'User record not found in users.json.',
            });
          }
          const shouldActivatePayg =
            body.plan === 'payg' ||
            (body.plan === undefined && deltaSen > 0 && (!existingBefore.plan || existingBefore.plan === 'free'));
          const adj = await userDirectory.adjustUserWallet(target, deltaSen, {
            activatePayg: shouldActivatePayg,
          });
          updated = adj ? adj.user : existingBefore;
          if (billingService && typeof billingService.recordLedgerEntry === 'function') {
            await billingService.recordLedgerEntry({
              userSub: updated.sub,
              userEmail: updated.email || '',
              kind: 'admin_adjustment',
              planId: updated.plan || 'payg',
              amountSen: adj ? adj.actualDeltaSen : deltaSen,
              status: 'paid',
              note: body.note ? String(body.note).slice(0, 200) : 'Admin wallet adjustment',
            });
          }
        }

        const effectiveQuotaBytes = contextService.getQuotaBytesForContext({
          folderName: updated.folderName,
          email: updated.email,
          sub: updated.sub,
        });
        return res.json({
          success: true,
          user: updated,
          effectiveQuotaBytes,
        });
      } catch (err) {
        return res.status(err.statusCode || 500).json({ success: false, error: err.message });
      }
    },

    async listBillingOrders(req, res) {
      try {
        if (!billingService) {
          return res.status(501).json({ success: false, error: 'Billing service unavailable.' });
        }
        const status = req.query && req.query.status ? String(req.query.status).trim() : null;
        const orders = billingService.listAllOrders({ status, limit: 200 });
        return res.json({
          success: true,
          provider: billingService.getActiveProvider(),
          total: orders.length,
          orders,
        });
      } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
      }
    },

    async approveBillingOrder(req, res) {
      try {
        if (!billingService) {
          return res.status(501).json({ success: false, error: 'Billing service unavailable.' });
        }
        const orderId = String((req.params && req.params.orderId) || '').trim();
        const result = await billingService.activateOrder(orderId);
        return res.json({
          success: true,
          alreadyProcessed: Boolean(result.alreadyProcessed),
          order: result.order,
          user: result.user,
        });
      } catch (err) {
        return res.status(err.statusCode || 500).json({ success: false, error: err.message });
      }
    },

    async rejectBillingOrder(req, res) {
      try {
        if (!billingService) {
          return res.status(501).json({ success: false, error: 'Billing service unavailable.' });
        }
        const orderId = String((req.params && req.params.orderId) || '').trim();
        const note = req.body && req.body.note ? String(req.body.note).slice(0, 240) : 'Rejected via Admin Dashboard';
        const order = await billingService.rejectOrder(orderId, note);
        return res.json({
          success: true,
          order,
        });
      } catch (err) {
        return res.status(err.statusCode || 500).json({ success: false, error: err.message });
      }
    },

    async listBackups(_req, res) {
      try {
        const backups = await listMetadataBackups({ config });
        return res.json({
          success: true,
          total: backups.length,
          backups,
        });
      } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
      }
    },

    async runBackup(req, res) {
      try {
        const body = req.body || {};
        const keepCount = body.keepCount !== undefined ? Number(body.keepCount) : null;
        const result = await runMetadataBackup({
          config,
          contextService,
          keepCount: Number.isFinite(keepCount) && keepCount >= 1 ? keepCount : null,
        });
        return res.json(result);
      } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
      }
    },

    async downloadBackupZip(req, res) {
      try {
        const name = req.query && req.query.name ? String(req.query.name) : null;
        await streamBackupZip({ res, config, contextService, name });
      } catch (err) {
        if (!res.headersSent) {
          const code = err && err.statusCode ? err.statusCode : 500;
          return res.status(code).json({ success: false, error: err.message });
        }
        res.end();
      }
    },

    async updateConfig(req, res) {
      try {
        if (!runtimeConfigService) {
          return res.status(501).json({ success: false, error: 'Runtime config service is unavailable.' });
        }
        const updated = await runtimeConfigService.update(req.body || {});
        return res.json({
          success: true,
          config: updated,
          s3Enabled: isS3Configured(config.s3),
        });
      } catch (err) {
        return res.status(400).json({ success: false, error: err.message || 'Invalid config update.' });
      }
    },

    async resetConfig(req, res) {
      try {
        if (!runtimeConfigService) {
          return res.status(501).json({ success: false, error: 'Runtime config service is unavailable.' });
        }
        const body = req.body || {};
        const keys = body.keys !== undefined ? body.keys : body.key !== undefined ? body.key : null;
        const updated = await runtimeConfigService.reset(keys);
        return res.json({
          success: true,
          config: updated,
          s3Enabled: isS3Configured(config.s3),
        });
      } catch (err) {
        return res.status(400).json({ success: false, error: err.message || 'Could not reset config.' });
      }
    },

    async testS3(req, res) {
      try {
        const draft = req.body && typeof req.body === 'object' ? req.body : {};
        const active = config.s3 || {};
        let endpoint = active.endpoint || '';
        if (draft.s3Endpoint !== undefined) {
          endpoint = validateHttpsUrl(draft.s3Endpoint, 's3Endpoint');
        }
        const candidateS3 = {
          endpoint,
          region: String(draft.s3Region !== undefined ? draft.s3Region : active.region || 'us-east-1').trim() || 'us-east-1',
          bucket: String(draft.s3Bucket !== undefined ? draft.s3Bucket : active.bucket || '').trim(),
          forcePathStyle:
            draft.s3ForcePathStyle !== undefined
              ? Boolean(draft.s3ForcePathStyle)
              : active.forcePathStyle !== false,
          accessKeyId:
            draft.s3AccessKeyId && String(draft.s3AccessKeyId).trim()
              ? String(draft.s3AccessKeyId).trim()
              : active.accessKeyId || '',
          secretAccessKey:
            draft.s3SecretAccessKey && String(draft.s3SecretAccessKey).trim()
              ? String(draft.s3SecretAccessKey).trim()
              : active.secretAccessKey || '',
        };
        const result = await testS3Connection(candidateS3);
        return res.json({ success: true, result });
      } catch (err) {
        return res.status(400).json({ success: false, error: err.message || 'S3 test failed.' });
      }
    },

    async testHomeNode(req, res) {
      try {
        const draft = req.body && typeof req.body === 'object' ? req.body : {};
        const active = (config && config.homeNode) || {};
        let url = active.url || '';
        if (draft.homeNodeUrl !== undefined) {
          url = validateHttpOrHttpsUrl(draft.homeNodeUrl, 'homeNodeUrl');
        }
        const apiKey =
          draft.homeNodeApiKey && String(draft.homeNodeApiKey).trim()
            ? String(draft.homeNodeApiKey).trim()
            : active.apiKey || '';
        const result = await checkHomeNodeHealth({ url, apiKey }, { force: true });
        return res.json({ success: true, result });
      } catch (err) {
        return res.status(400).json({ success: false, error: err.message || 'Home node test failed.' });
      }
    },

    async retryFailedJobs(req, res) {
      try {
        if (!proxyQueue) {
          return res.status(501).json({ success: false, error: 'Background media queue is unavailable.' });
        }
        const requeuedCount = proxyQueue.retryFailedJobs();
        return res.json({
          success: true,
          requeuedCount,
          proxyQueue: await proxyQueue.getStatus(),
        });
      } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
      }
    },
  };
}

module.exports = { createAdminController };
