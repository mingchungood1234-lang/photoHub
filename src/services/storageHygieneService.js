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

const DEFAULT_MIN_TEMP_AGE_MS = 30 * 60 * 1000; // 30 minutes
const DEFAULT_CHUNK_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const TEMP_FILE_RE = /\.(?:tmp|tmp\.jpg|tmp\.mp4|ff\.jpg)$/i;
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

async function runStorageHygiene({
  config,
  contextService,
  chunkedUploadService = null,
  minTempAgeMs = DEFAULT_MIN_TEMP_AGE_MS,
  chunkTtlMs = DEFAULT_CHUNK_TTL_MS,
} = {}) {
  const now = Date.now();
  const tempCutoffMs = now - Math.max(0, Number(minTempAgeMs) || 0);
  const chunkCutoffMs = now - Math.max(0, Number(chunkTtlMs) || 0);

  let expiredChunkSessions = 0;
  let removedTempFiles = 0;
  let removedOrphanThumbs = 0;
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

  return {
    removedTempFiles,
    removedOrphanThumbs,
    expiredChunkSessions,
    freedBytes,
    scannedFolders: contexts.length,
    ranAt: new Date().toISOString(),
  };
}

module.exports = { runStorageHygiene };
