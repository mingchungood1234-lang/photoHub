/**
 * AUTOMATED & ON-DEMAND STORAGE HYGIENE SERVICE
 *
 * Safely reclaims disk space from transient leftovers WITHOUT ever touching real user
 * photos, videos, valid proxies, or `hash-index.json` metadata:
 *   1. Stale `.tmp` / `.tmp.jpg` / `.tmp.mp4` staging files left by interrupted uploads or transcodes
 *   2. Expired resumable chunked upload directories under `<storageDir>/.chunked-uploads/`
 *   3. Orphan SSD thumbnail cache files in `DATA_DIR/thumb-cache/<folder>/` whose canonical
 *      64-hex master hash is no longer present in that folder's `HashIndex`
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { resolveThumbCacheDir } = require('./proxyService');
const {
  isS3Configured,
  listS3Objects,
  deleteS3ObjectsBatch,
} = require('./s3Service');

const DEFAULT_MIN_TEMP_AGE_MS = 30 * 60 * 1000; // 30 minutes
const DEFAULT_CHUNK_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const TEMP_FILE_RE = /\.(?:tmp(?:-\d+-[a-f0-9]+)?|tmp\.jpg|tmp\.mp4|ff\.jpg)$/i;
const THUMB_HASH_RE = /^([a-f0-9]{64})(?:_\d+|_preview)?\.(?:webp|jpg)$/i;

async function cleanStaleTempFilesInDir(dirPath, cutoffMs) {
  let removed = 0;
  let freedBytes = 0;
  if (!dirPath || !fs.existsSync(dirPath)) return { removed, freedBytes };
  let entries;
  try {
    entries = await fsp.readdir(dirPath, { withFileTypes: true });
  } catch {
    return { removed, freedBytes };
  }
  for (const ent of entries) {
    if (!ent.isFile() || !TEMP_FILE_RE.test(ent.name)) continue;
    const full = path.join(dirPath, ent.name);
    try {
      const st = await fsp.stat(full);
      if (st.mtimeMs <= cutoffMs) {
        await fsp.unlink(full);
        removed += 1;
        freedBytes += st.size || 0;
      }
    } catch {
      // ignore race with concurrent completion
    }
  }
  return { removed, freedBytes };
}

async function computeDirSizeBytes(dirPath) {
  let total = 0;
  let entries;
  try {
    entries = await fsp.readdir(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const ent of entries) {
    const full = path.join(dirPath, ent.name);
    if (ent.isDirectory()) {
      total += await computeDirSizeBytes(full);
    } else if (ent.isFile()) {
      try {
        const st = await fsp.stat(full);
        total += st.size || 0;
      } catch {
        // ignore
      }
    }
  }
  return total;
}

async function cleanOrphanChunkDirsOnDisk(storageDir, cutoffMs) {
  let removed = 0;
  let freedBytes = 0;
  const chunkRoot = path.join(storageDir, '.chunked-uploads');
  if (!fs.existsSync(chunkRoot)) return { removed, freedBytes };
  let entries;
  try {
    entries = await fsp.readdir(chunkRoot, { withFileTypes: true });
  } catch {
    return { removed, freedBytes };
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const sessionDir = path.join(chunkRoot, ent.name);
    try {
      const metaPath = path.join(sessionDir, 'session.json');
      let lastActivityMs = 0;
      if (fs.existsSync(metaPath)) {
        const raw = await fsp.readFile(metaPath, 'utf8').catch(() => '');
        try {
          const parsed = JSON.parse(raw);
          lastActivityMs = Date.parse(parsed.updatedAt || parsed.startedAt || '') || 0;
        } catch {
          lastActivityMs = 0;
        }
        if (!lastActivityMs) {
          const st = await fsp.stat(metaPath);
          lastActivityMs = st.mtimeMs;
        }
      } else {
        const st = await fsp.stat(sessionDir);
        lastActivityMs = st.mtimeMs;
      }
      if (lastActivityMs <= cutoffMs) {
        const dirBytes = await computeDirSizeBytes(sessionDir);
        await fsp.rm(sessionDir, { recursive: true, force: true });
        removed += 1;
        freedBytes += dirBytes;
      }
    } catch {
      // ignore concurrent active session
    }
  }
  return { removed, freedBytes };
}

function collectKnownHashesFromIndex(hashIndex) {
  const known = new Set();
  if (!hashIndex || !hashIndex.records) return known;
  for (const [key, entry] of hashIndex.records.entries()) {
    if (!entry) continue;
    if (key) known.add(String(key).trim().toLowerCase());
    if (entry.hash) known.add(String(entry.hash).trim().toLowerCase());
    if (entry.diskHash) known.add(String(entry.diskHash).trim().toLowerCase());
  }
  return known;
}

function collectKnownS3KeysFromContexts(contexts) {
  const keys = new Set();
  for (const ctx of contexts) {
    if (!ctx || !ctx.hashIndex || !ctx.hashIndex.records) continue;
    for (const entry of ctx.hashIndex.records.values()) {
      if (!entry) continue;
      if (entry.relativePath) keys.add(String(entry.relativePath).trim());
      if (entry.proxyRelativePath) keys.add(String(entry.proxyRelativePath).trim());
      if (entry.videoProxyRelativePath) keys.add(String(entry.videoProxyRelativePath).trim());
    }
  }
  return keys;
}

async function runPaygDailyBillingSweep({
  config,
  contextService,
  userDirectory = null,
  billingService = null,
  today = null,
} = {}) {
  const billingDate = String(today || new Date().toISOString().slice(0, 10)).slice(0, 10);
  const freeBytes = Math.max(
    0,
    Number(config && config.freeTierQuotaBytes) || 20 * 1024 * 1024 * 1024
  );
  const rateSenPerGbMonth = Math.max(
    0.1,
    Number(config && config.billing && config.billing.paygRateSenPerGbMonth) || 4.5
  );
  const dailyRateSenPerGb = rateSenPerGbMonth / 30;

  let usersScanned = 0;
  let usersBilled = 0;
  let totalDeductedSen = 0;
  let walletsDepleted = 0;

  if (!userDirectory || !contextService) {
    return { billingDate, usersScanned, usersBilled, totalDeductedSen, walletsDepleted };
  }

  for (const user of userDirectory.listAll()) {
    if (!user || !user.sub) continue;
    const walletBalanceSen = Math.max(0, Math.round(Number(user.walletBalanceSen) || 0));
    if (user.plan !== 'payg' && walletBalanceSen <= 0) continue;
    usersScanned += 1;

    // Strictly idempotent per UTC YYYY-MM-DD
    if (user.paygLastBilledDate === billingDate) continue;

    let hashIndex = null;
    if (!user.folderName || user.folderName === '__ROOT__' || user.folderName === '/') {
      hashIndex = contextService.defaultHashIndex;
    } else {
      const ctx = await contextService.getOrCreateFolderContext(user.folderName).catch(() => null);
      hashIndex = ctx ? ctx.hashIndex : null;
    }
    if (!hashIndex) continue;

    const usage = hashIndex.getStorageUsage();
    const usedBytes = Math.max(0, Number(usage && usage.usedBytes) || 0);
    const billableBytes = Math.max(0, usedBytes - freeBytes);

    if (billableBytes <= 0 || walletBalanceSen <= 0) {
      await userDirectory.adjustUserWallet(user.sub, 0, { paygLastBilledDate: billingDate });
      continue;
    }

    const billableGb = billableBytes / (1024 * 1024 * 1024);
    const dailyChargeSen = Math.max(1, Math.ceil(billableGb * dailyRateSenPerGb));
    const actualDeductedSen = Math.min(walletBalanceSen, dailyChargeSen);

    const adj = await userDirectory.adjustUserWallet(user.sub, -actualDeductedSen, {
      paygLastBilledDate: billingDate,
    });
    usersBilled += 1;
    totalDeductedSen += actualDeductedSen;
    if (adj && adj.walletBalanceSen <= 0) {
      walletsDepleted += 1;
    }

    if (billingService && typeof billingService.recordLedgerEntry === 'function') {
      await billingService
        .recordLedgerEntry({
          userSub: user.sub,
          userEmail: user.email || '',
          kind: 'payg_daily_deduction',
          planId: 'payg',
          amountSen: -actualDeductedSen,
          status: 'paid',
          note: `Daily PAYG storage (${billableGb.toFixed(2)} GB above 20 GB free on ${billingDate})`,
          billingDate,
        })
        .catch(() => {});
    }
  }

  return {
    billingDate,
    usersScanned,
    usersBilled,
    totalDeductedSen,
    walletsDepleted,
  };
}

async function runStorageHygiene({
  config,
  contextService,
  chunkedUploadService = null,
  pendingS3UploadStore = null,
  userDirectory = null,
  billingService = null,
  minTempAgeMs = DEFAULT_MIN_TEMP_AGE_MS,
  chunkTtlMs = DEFAULT_CHUNK_TTL_MS,
  s3OrphanMaxAgeMs = null,
  sweepUnindexedS3Orphans = false,
} = {}) {
  const now = Date.now();
  const tempCutoffMs = now - Math.max(0, Number(minTempAgeMs) || 0);
  const chunkCutoffMs = now - Math.max(0, Number(chunkTtlMs) || 0);

  let expiredChunkSessions = 0;
  let removedTempFiles = 0;
  let removedOrphanThumbs = 0;
  let s3OrphansDeleted = 0;
  let s3OrphansReclaimedBytes = 0;
  let freedBytes = 0;

  if (chunkedUploadService && typeof chunkedUploadService.cleanupStaleSessions === 'function') {
    const cleaned = await chunkedUploadService.cleanupStaleSessions(chunkTtlMs).catch(() => 0);
    expiredChunkSessions += Number(cleaned) || 0;
  }

  // Ensure all discovered user folders are loaded in `contextService` before checking orphans
  if (contextService && typeof contextService.getServerCapacitySummary === 'function') {
    await contextService.getServerCapacitySummary().catch(() => {});
  }

  // Gather unique (folderName, storageDir, hashIndex) contexts
  const contexts = [];
  const seenStorageDirs = new Set();

  if (config && config.storageDir && contextService && contextService.defaultHashIndex) {
    contexts.push({
      folderName: null,
      storageDir: config.storageDir,
      hashIndex: contextService.defaultHashIndex,
    });
    seenStorageDirs.add(path.resolve(config.storageDir));
  }
  if (contextService && contextService.folderContexts) {
    for (const ctx of contextService.folderContexts.values()) {
      if (!ctx || !ctx.storageDir) continue;
      const abs = path.resolve(ctx.storageDir);
      if (seenStorageDirs.has(abs)) continue;
      seenStorageDirs.add(abs);
      contexts.push(ctx);
    }
  }

  const cleanedThumbDirs = new Set();

  for (const ctx of contexts) {
    // 1. Stale staging `.tmp` files in user root and `.proxies`
    for (const candidateDir of [ctx.storageDir, path.join(ctx.storageDir, '.proxies')]) {
      const res = await cleanStaleTempFilesInDir(candidateDir, tempCutoffMs);
      removedTempFiles += res.removed;
      freedBytes += res.freedBytes;
    }

    // 2. Orphan on-disk `.chunked-uploads/<id>` directories (e.g. from prior container restarts)
    const chunkRes = await cleanOrphanChunkDirsOnDisk(ctx.storageDir, chunkCutoffMs);
    expiredChunkSessions += chunkRes.removed;
    freedBytes += chunkRes.freedBytes;

    // 3. Orphan SSD thumbnail cache files whose canonical hash no longer exists in this folder's HashIndex
    const thumbsDir = resolveThumbCacheDir({
      dataDir: config && config.dataDir,
      folderName: ctx.folderName,
      storageDir: ctx.storageDir,
    });
    const absThumbsDir = path.resolve(thumbsDir);
    if (!cleanedThumbDirs.has(absThumbsDir) && fs.existsSync(thumbsDir) && ctx.hashIndex) {
      cleanedThumbDirs.add(absThumbsDir);
      const knownHashes = collectKnownHashesFromIndex(ctx.hashIndex);
      let entries;
      try {
        entries = await fsp.readdir(thumbsDir, { withFileTypes: true });
      } catch {
        entries = [];
      }
      for (const ent of entries) {
        if (!ent.isFile()) continue;
        const full = path.join(thumbsDir, ent.name);
        if (TEMP_FILE_RE.test(ent.name)) {
          try {
            const st = await fsp.stat(full);
            if (st.mtimeMs <= tempCutoffMs) {
              await fsp.unlink(full);
              removedTempFiles += 1;
              freedBytes += st.size || 0;
            }
          } catch {
            // ignore
          }
          continue;
        }
        const m = THUMB_HASH_RE.exec(ent.name);
        if (m) {
          const fileHash = m[1].toLowerCase();
          if (!knownHashes.has(fileHash)) {
            try {
              const st = await fsp.stat(full);
              await fsp.unlink(full);
              removedOrphanThumbs += 1;
              freedBytes += st.size || 0;
            } catch {
              // ignore
            }
          }
        }
      }
    }
  }

  // 4. Sweep expired abandoned S3 presigned uploads (and optional >24h unindexed S3 orphans)
  if (config && config.s3 && isS3Configured(config.s3)) {
    const knownS3Keys = collectKnownS3KeysFromContexts(contexts);
    const orphanGraceMs =
      s3OrphanMaxAgeMs !== null && s3OrphanMaxAgeMs !== undefined
        ? Math.max(0, Number(s3OrphanMaxAgeMs) || 0)
        : Math.max(1, Number(config.s3OrphanMaxAgeMinutes) || 60) * 60 * 1000;

    if (pendingS3UploadStore && typeof pendingS3UploadStore.listExpired === 'function') {
      const expiredPending = pendingS3UploadStore.listExpired(orphanGraceMs, now);
      if (expiredPending.length > 0) {
        const keysToDelete = [];
        const keysToPruneFromTracker = [];
        const sizeByKey = new Map();

        for (const entry of expiredPending) {
          keysToPruneFromTracker.push(entry.objectKey);
          // Safety guard: NEVER delete an S3 object if ANY active or trashed HashIndex record references it
          if (!knownS3Keys.has(entry.objectKey)) {
            keysToDelete.push(entry.objectKey);
            sizeByKey.set(entry.objectKey, Math.max(0, Number(entry.expectedSize) || 0));
          }
        }

        if (keysToDelete.length > 0) {
          const batchRes = await deleteS3ObjectsBatch({
            s3Config: config.s3,
            objectKeys: keysToDelete,
            batchSize: 100,
            concurrency: 4,
          });
          const failedSet = new Set(batchRes.failedKeys || []);
          s3OrphansDeleted += batchRes.deletedCount;
          for (const k of keysToDelete) {
            if (!failedSet.has(k)) {
              const sz = sizeByKey.get(k) || 0;
              s3OrphansReclaimedBytes += sz;
              freedBytes += sz;
            }
          }
          // Only remove tracker entries that succeeded (or were already confirmed in HashIndex)
          const removable = keysToPruneFromTracker.filter((k) => !failedSet.has(k));
          await pendingS3UploadStore.removeMany(removable);
        } else if (keysToPruneFromTracker.length > 0) {
          await pendingS3UploadStore.removeMany(keysToPruneFromTracker);
        }
      }
    }

    if (sweepUnindexedS3Orphans) {
      const unindexedCutoffMs = now - 24 * 60 * 60 * 1000;
      const basePrefix = String(config.s3.prefix || '').trim().replace(/^\/+|\/+$/g, '');
      const unindexedKeys = [];
      const sizeByKey = new Map();

      for (const ctx of contexts) {
        const folderPrefix = [basePrefix, ctx.folderName].filter(Boolean).join('/');
        if (!folderPrefix) continue;
        let token = null;
        do {
          try {
            const page = await listS3Objects({
              s3Config: config.s3,
              prefix: `${folderPrefix}/`,
              continuationToken: token,
            });
            for (const obj of page.objects) {
              if (!obj || !obj.key) continue;
              if (obj.key.includes('/.proxies/')) continue;
              if (knownS3Keys.has(obj.key)) continue;
              const lmMs = obj.lastModified ? Date.parse(obj.lastModified) : 0;
              if (lmMs > 0 && lmMs <= unindexedCutoffMs) {
                unindexedKeys.push(obj.key);
                sizeByKey.set(obj.key, obj.size || 0);
              }
            }
            token = page.isTruncated ? page.nextContinuationToken : null;
          } catch {
            token = null;
          }
        } while (token);
      }

      if (unindexedKeys.length > 0) {
        const batchRes = await deleteS3ObjectsBatch({
          s3Config: config.s3,
          objectKeys: unindexedKeys,
          batchSize: 100,
          concurrency: 4,
        });
        const failedSet = new Set(batchRes.failedKeys || []);
        s3OrphansDeleted += batchRes.deletedCount;
        for (const k of unindexedKeys) {
          if (!failedSet.has(k)) {
            const sz = sizeByKey.get(k) || 0;
            s3OrphansReclaimedBytes += sz;
            freedBytes += sz;
          }
        }
      }
    }
  }

  const paygBilling = userDirectory
    ? await runPaygDailyBillingSweep({
        config,
        contextService,
        userDirectory,
        billingService,
      }).catch(() => null)
    : null;

  return {
    removedTempFiles,
    removedOrphanThumbs,
    expiredChunkSessions,
    s3OrphansDeleted,
    s3OrphansReclaimedBytes,
    freedBytes,
    paygBilling,
    scannedFolders: contexts.length,
    ranAt: new Date().toISOString(),
  };
}

module.exports = { runStorageHygiene, runPaygDailyBillingSweep };
