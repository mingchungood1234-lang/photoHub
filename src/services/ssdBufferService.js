/**
 * PLAIN SSD STAGING WRITE-BACK BUFFER & LRU READ CACHE SERVICE
 *
 * Where this belongs: `src/services/ssdBufferService.js`.
 * Sits in front of Garage S3 / S3 when `S3_SSD_BUFFER_ENABLED=true`:
 *   - Absorbs incoming uploads & device-proxy uploads onto fast local VPS SSD (`staging/`)
 *     with atomic `.tmp` -> `fsync` -> `rename`, SHA-256 hashing, and hard disk watermarks
 *     (`VPS_STAGING_MAX_GB`, `VPS_MIN_FREE_GB` -> HTTP 507 `STAGING_BUFFER_FULL`).
 *   - Maintains an SQLite-backed LRU read cache (`cache/` + `cache_entries` table in
 *     `<DATA_DIR>/ssd-cache-index.sqlite`), pinning `.device-proxies/` when
 *     `CACHE_PIN_DEVICE_PROXIES=true`.
 *   - Protects active HTTP streams via an in-memory reader refcount lock (`acquireReader` /
 *     `releaseReader`) so eviction or drain cleanup never unlinks an open file mid-stream.
 */

const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { isSqliteSupported, SqliteCacheIndex } = require('./sqliteStoreService');

function normalizeCanonicalKey(rawKey) {
  const clean = String(rawKey || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/{2,}/g, '/');
  if (!clean || clean.includes('\0')) return '';
  const segments = clean.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..')) return '';
  return clean;
}

function isDeviceProxyKey(s3Key) {
  const clean = normalizeCanonicalKey(s3Key);
  if (!clean) return false;
  return clean.includes('/.device-proxies/') || clean.startsWith('.device-proxies/');
}

function resolveContainedPath(baseDir, s3Key) {
  const clean = normalizeCanonicalKey(s3Key);
  if (!clean) return null;
  const resolvedBase = path.resolve(baseDir);
  const full = path.resolve(resolvedBase, clean);
  if (full !== resolvedBase && !full.startsWith(`${resolvedBase}${path.sep}`)) {
    return null;
  }
  return full;
}

function makeBufferFullError(detail = '') {
  const err = new Error(
    detail ||
      'VPS staging buffer is full or reserved disk threshold reached. Retry after S3 sync catches up.'
  );
  err.statusCode = 507;
  err.code = 'STAGING_BUFFER_FULL';
  return err;
}

async function walkDirStats(rootDir, { ignoreTopNames = new Set() } = {}) {
  let fileCount = 0;
  let totalBytes = 0;
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = await fsp.readdir(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (cur === rootDir && ignoreTopNames.has(entry.name)) continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          const st = await fsp.stat(full);
          fileCount += 1;
          totalBytes += Number(st.size) || 0;
        } catch {
          // ignore race unlink
        }
      }
    }
  }
  return { fileCount, totalBytes };
}

async function moveFileAtomicOrCopy(srcPath, destPath) {
  await fsp.mkdir(path.dirname(destPath), { recursive: true });
  try {
    await fsp.rename(srcPath, destPath);
  } catch (err) {
    if (err && err.code === 'EXDEV') {
      const tmpDest = `${destPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      await fsp.copyFile(srcPath, tmpDest);
      await fsp.rename(tmpDest, destPath);
      await fsp.unlink(srcPath).catch(() => {});
    } else {
      throw err;
    }
  }
}

class SsdBufferService {
  constructor(config) {
    this.config = config;
    const cfg = (config && config.ssdBuffer) || {};
    this.enabled = Boolean(cfg.enabled);
    this.stagingDir = cfg.stagingDir || path.join(config.dataDir, 'staging');
    this.cacheDir = cfg.cacheDir || path.join(config.dataDir, 'cache');
    this.stagingTmpDir = path.join(this.stagingDir, '.tmp');
    this.cacheTmpDir = path.join(this.cacheDir, '.tmp');
    this.stagingMaxBytes = Number(cfg.stagingMaxBytes) || 20 * 1024 * 1024 * 1024;
    this.cacheMaxBytes = Number.isFinite(Number(cfg.cacheMaxBytes))
      ? Number(cfg.cacheMaxBytes)
      : 30 * 1024 * 1024 * 1024;
    this.minFreeBytes = Number.isFinite(Number(cfg.minFreeBytes))
      ? Number(cfg.minFreeBytes)
      : 10 * 1024 * 1024 * 1024;
    this.cachePinDeviceProxies = cfg.cachePinDeviceProxies !== false;
    this.tmpMaxAgeMs = Number.isFinite(Number(cfg.tmpMaxAgeMs)) ? Number(cfg.tmpMaxAgeMs) : 60 * 60 * 1000;
    this._statfsFn = typeof cfg.statfsFn === 'function' ? cfg.statfsFn : null;

    this.cacheIndex = null;
    this._memCacheMap = new Map(); // fallback if node:sqlite unavailable
    this._activeReaders = new Map(); // s3Key -> refcount
    this._deferredUnlinks = new Map(); // s3Key -> Set<absPath>
    this._stagingFiles = new Map(); // s3Key -> sizeBytes
    this._stagingBytes = 0;
    this._evictionInProgress = false;
    this._evictionQueued = false;
    this._evictionTimer = null;
    this._closed = false;
  }

  async init() {
    if (!this.enabled) return;
    await fsp.mkdir(this.stagingTmpDir, { recursive: true });
    await fsp.mkdir(this.cacheTmpDir, { recursive: true });

    if (isSqliteSupported()) {
      const dbPath = path.join(this.config.dataDir, 'ssd-cache-index.sqlite');
      await fsp.mkdir(path.dirname(dbPath), { recursive: true });
      this.cacheIndex = new SqliteCacheIndex(dbPath);
    }

    await this.cleanupOrphanTmpFiles();
    await this._reconcileStagingAccounting();

    this._evictionTimer = setInterval(() => {
      this.evictCacheIfNeeded().catch(() => {});
    }, 60_000);
    if (typeof this._evictionTimer.unref === 'function') {
      this._evictionTimer.unref();
    }
  }

  async cleanupOrphanTmpFiles(maxAgeMs = this.tmpMaxAgeMs) {
    const now = Date.now();
    let removed = 0;
    for (const dir of [this.stagingTmpDir, this.cacheTmpDir]) {
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const full = path.join(dir, entry.name);
        try {
          const st = await fsp.stat(full);
          if (now - st.mtimeMs >= maxAgeMs) {
            await fsp.unlink(full).catch(() => {});
            removed += 1;
          }
        } catch {
          // ignore
        }
      }
    }
    return removed;
  }

  async _reconcileStagingAccounting() {
    this._stagingFiles.clear();
    this._stagingBytes = 0;
    const stack = [this.stagingDir];
    while (stack.length > 0) {
      const cur = stack.pop();
      let entries;
      try {
        entries = await fsp.readdir(cur, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (cur === this.stagingDir && entry.name === '.tmp') continue;
        const full = path.join(cur, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.isFile()) {
          try {
            const st = await fsp.stat(full);
            const rel = normalizeCanonicalKey(path.relative(this.stagingDir, full));
            if (rel) {
              const sz = Number(st.size) || 0;
              this._stagingFiles.set(rel, sz);
              this._stagingBytes += sz;
            }
          } catch {
            // ignore
          }
        }
      }
    }
  }

  _trackStagedAdded(s3Key, sizeBytes) {
    const clean = normalizeCanonicalKey(s3Key);
    if (!clean) return;
    const prev = this._stagingFiles.get(clean) || 0;
    const next = Math.max(0, Math.floor(Number(sizeBytes) || 0));
    this._stagingFiles.set(clean, next);
    this._stagingBytes = Math.max(0, this._stagingBytes - prev + next);
  }

  _trackStagedRemoved(s3Key) {
    const clean = normalizeCanonicalKey(s3Key);
    if (!clean) return;
    const prev = this._stagingFiles.get(clean);
    if (prev !== undefined) {
      this._stagingFiles.delete(clean);
      this._stagingBytes = Math.max(0, this._stagingBytes - prev);
    }
  }

  async getFreeDiskBytes() {
    try {
      const fn = this._statfsFn || (typeof fsp.statfs === 'function' ? (d) => fsp.statfs(d) : null);
      if (!fn) return null;
      await fsp.mkdir(this.stagingDir, { recursive: true });
      const stats = await fn(this.stagingDir);
      if (!stats) return null;
      if (typeof stats.freeBytes === 'number' && Number.isFinite(stats.freeBytes)) {
        return Math.max(0, Math.floor(stats.freeBytes));
      }
      const bsize = Number(stats.bsize) || 4096;
      const bavail = Number(stats.bavail);
      if (!Number.isFinite(bavail)) return null;
      return Math.max(0, Math.floor(bavail * bsize));
    } catch {
      return null;
    }
  }

  async assertStagingCapacity(incomingBytes = 0) {
    const incoming = Math.max(0, Math.floor(Number(incomingBytes) || 0));
    if (this._stagingBytes + incoming > this.stagingMaxBytes) {
      throw makeBufferFullError();
    }
    const freeBytes = await this.getFreeDiskBytes();
    if (freeBytes !== null && freeBytes - incoming < this.minFreeBytes) {
      throw makeBufferFullError();
    }
  }

  resolveStagingPath(s3Key) {
    return resolveContainedPath(this.stagingDir, s3Key);
  }

  resolveCachePath(s3Key) {
    return resolveContainedPath(this.cacheDir, s3Key);
  }

  async findStagingFile(s3Key) {
    const full = this.resolveStagingPath(s3Key);
    if (!full) return null;
    try {
      const st = await fsp.stat(full);
      return st.isFile() ? { path: full, stat: st } : null;
    } catch {
      return null;
    }
  }

  async findCacheFile(s3Key) {
    const full = this.resolveCachePath(s3Key);
    if (!full) return null;
    try {
      const st = await fsp.stat(full);
      return st.isFile() ? { path: full, stat: st } : null;
    } catch {
      return null;
    }
  }

  acquireReader(s3Key) {
    const clean = normalizeCanonicalKey(s3Key);
    if (!clean) return;
    const prev = this._activeReaders.get(clean) || 0;
    this._activeReaders.set(clean, prev + 1);
  }

  releaseReader(s3Key) {
    const clean = normalizeCanonicalKey(s3Key);
    if (!clean) return;
    const prev = this._activeReaders.get(clean) || 0;
    if (prev <= 1) {
      this._activeReaders.delete(clean);
      const pending = this._deferredUnlinks.get(clean);
      if (pending && pending.size > 0) {
        this._deferredUnlinks.delete(clean);
        for (const absPath of pending) {
          fsp.unlink(absPath).catch(() => {});
        }
      }
    } else {
      this._activeReaders.set(clean, prev - 1);
    }
  }

  hasActiveReaders(s3Key) {
    const clean = normalizeCanonicalKey(s3Key);
    if (!clean) return false;
    return (this._activeReaders.get(clean) || 0) > 0;
  }

  async _safeUnlinkForKey(s3Key, absPath) {
    if (!absPath) return;
    const clean = normalizeCanonicalKey(s3Key);
    if (clean && this.hasActiveReaders(clean)) {
      let set = this._deferredUnlinks.get(clean);
      if (!set) {
        set = new Set();
        this._deferredUnlinks.set(clean, set);
      }
      set.add(absPath);
      return;
    }
    await fsp.unlink(absPath).catch((err) => {
      if (err && err.code !== 'ENOENT') throw err;
    });
  }

  /**
   * Streams `readableStream` directly to `staging/.tmp/<uuid>` (never buffering whole file in RAM),
   * computes SHA-256 & byte size, fsyncs, and atomically renames into `staging/<s3Key>`.
   */
  async writeStreamToStaging({
    s3Key,
    readableStream,
    expectedSize = 0,
    maxBytes = 0,
    onChunk = null,
  }) {
    const cleanKey = normalizeCanonicalKey(s3Key);
    const destPath = this.resolveStagingPath(cleanKey);
    if (!cleanKey || !destPath) {
      const err = new Error('Invalid canonical S3 key for staging write.');
      err.statusCode = 400;
      throw err;
    }

    await this.assertStagingCapacity(expectedSize);
    await fsp.mkdir(this.stagingTmpDir, { recursive: true });
    const tmpPath = path.join(this.stagingTmpDir, `${crypto.randomUUID()}.part`);

    const hasher = crypto.createHash('sha256');
    let bytesWritten = 0;
    let fh = null;

    try {
      fh = await fsp.open(tmpPath, 'w');
      await new Promise((resolve, reject) => {
        let settled = false;
        let chain = Promise.resolve();
        const fail = (err) => {
          if (settled) return;
          settled = true;
          readableStream.destroy();
          reject(err);
        };

        readableStream.on('data', (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytesWritten += buf.length;
          if (maxBytes > 0 && bytesWritten > maxBytes) {
            const err = new Error(`Upload exceeds maximum allowed size (${maxBytes} bytes).`);
            err.statusCode = 413;
            fail(err);
            return;
          }
          if (this._stagingBytes + bytesWritten > this.stagingMaxBytes) {
            fail(makeBufferFullError());
            return;
          }
          hasher.update(buf);
          if (typeof onChunk === 'function') {
            try {
              onChunk(buf);
            } catch {
              // ignore tap errors
            }
          }
          readableStream.pause();
          chain = chain
            .then(() => fh.write(buf, 0, buf.length))
            .then(() => {
              if (!settled) readableStream.resume();
            })
            .catch((writeErr) => {
              if (writeErr && writeErr.code === 'ENOSPC') {
                fail(makeBufferFullError());
              } else {
                fail(writeErr);
              }
            });
        });

        readableStream.on('error', fail);
        readableStream.on('aborted', () => {
          const err = new Error('Client aborted upload stream.');
          err.statusCode = 400;
          fail(err);
        });
        readableStream.on('end', () => {
          chain
            .then(() => {
              if (!settled) {
                settled = true;
                resolve();
              }
            })
            .catch(fail);
        });
      });

      // Final disk watermark re-check with exact received size before committing
      await this.assertStagingCapacity(bytesWritten);
      await fh.sync();
      await fh.close();
      fh = null;

      await fsp.mkdir(path.dirname(destPath), { recursive: true });
      await fsp.rename(tmpPath, destPath);
      this._trackStagedAdded(cleanKey, bytesWritten);

      return {
        s3Key: cleanKey,
        stagingPath: cleanKey,
        fullPath: destPath,
        sha256: hasher.digest('hex'),
        size: bytesWritten,
      };
    } catch (err) {
      if (fh) {
        await fh.close().catch(() => {});
        fh = null;
      }
      await fsp.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  async writeBufferToStaging({ s3Key, buffer }) {
    if (!Buffer.isBuffer(buffer)) {
      throw new Error('writeBufferToStaging requires a Buffer.');
    }
    const cleanKey = normalizeCanonicalKey(s3Key);
    const destPath = this.resolveStagingPath(cleanKey);
    if (!cleanKey || !destPath) {
      const err = new Error('Invalid canonical S3 key for staging write.');
      err.statusCode = 400;
      throw err;
    }

    await this.assertStagingCapacity(buffer.length);
    await fsp.mkdir(this.stagingTmpDir, { recursive: true });
    const tmpPath = path.join(this.stagingTmpDir, `${crypto.randomUUID()}.part`);
    let fh = null;
    try {
      fh = await fsp.open(tmpPath, 'w');
      await fh.writeFile(buffer);
      await fh.sync();
      await fh.close();
      fh = null;
      await fsp.mkdir(path.dirname(destPath), { recursive: true });
      await fsp.rename(tmpPath, destPath);
      this._trackStagedAdded(cleanKey, buffer.length);
      return {
        s3Key: cleanKey,
        stagingPath: cleanKey,
        fullPath: destPath,
        sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
        size: buffer.length,
      };
    } catch (err) {
      if (fh) await fh.close().catch(() => {});
      await fsp.unlink(tmpPath).catch(() => {});
      if (err && err.code === 'ENOSPC') {
        throw makeBufferFullError();
      }
      throw err;
    }
  }

  /**
   * Moves an existing finalized local temp file (e.g. completed chunked upload or generated device proxy)
   * atomically into `staging/<s3Key>`, enforcing hard disk watermarks.
   */
  async ingestFileToStaging({ s3Key, sourceFilePath }) {
    const cleanKey = normalizeCanonicalKey(s3Key);
    const destPath = this.resolveStagingPath(cleanKey);
    if (!cleanKey || !destPath) {
      const err = new Error('Invalid canonical S3 key for staging ingest.');
      err.statusCode = 400;
      throw err;
    }
    const stat = await fsp.stat(sourceFilePath);
    const size = Number(stat.size) || 0;
    await this.assertStagingCapacity(size);
    await moveFileAtomicOrCopy(sourceFilePath, destPath);
    this._trackStagedAdded(cleanKey, size);
    return {
      s3Key: cleanKey,
      stagingPath: cleanKey,
      fullPath: destPath,
      size,
    };
  }

  _upsertCacheEntry(s3Key, sizeBytes, isPinned) {
    const now = Date.now();
    if (this.cacheIndex) {
      this.cacheIndex.upsert({ s3Key, sizeBytes, isPinned, nowMs: now });
    } else {
      this._memCacheMap.set(s3Key, {
        s3Key,
        sizeBytes,
        lastAccessedAt: now,
        isPinned: Boolean(isPinned),
        updatedAt: now,
      });
    }
  }

  touchCacheEntry(s3Key) {
    const clean = normalizeCanonicalKey(s3Key);
    if (!clean) return;
    const now = Date.now();
    if (this.cacheIndex) {
      this.cacheIndex.touch(clean, now);
    } else {
      const entry = this._memCacheMap.get(clean);
      if (entry) {
        entry.lastAccessedAt = now;
        entry.updatedAt = now;
      }
    }
  }

  _removeCacheEntry(s3Key) {
    const clean = normalizeCanonicalKey(s3Key);
    if (!clean) return;
    if (this.cacheIndex) {
      this.cacheIndex.remove(clean);
    } else {
      this._memCacheMap.delete(clean);
    }
  }

  _getCacheSummary() {
    if (this.cacheIndex) {
      return this.cacheIndex.getSummary();
    }
    let totalFiles = 0;
    let totalBytes = 0;
    let pinnedBytes = 0;
    let unpinnedBytes = 0;
    for (const row of this._memCacheMap.values()) {
      totalFiles += 1;
      totalBytes += row.sizeBytes;
      if (row.isPinned) pinnedBytes += row.sizeBytes;
      else unpinnedBytes += row.sizeBytes;
    }
    return { totalFiles, totalBytes, pinnedBytes, unpinnedBytes };
  }

  _getPerUserCacheBreakdown(limit = 50) {
    if (!this.enabled) return [];
    if (this.cacheIndex && typeof this.cacheIndex.getPerUserBreakdown === 'function') {
      return this.cacheIndex.getPerUserBreakdown(limit);
    }
    const byUser = new Map();
    for (const row of this._memCacheMap.values()) {
      const slash = String(row.s3Key || '').indexOf('/');
      const userFolder = slash > 0 ? row.s3Key.slice(0, slash) : '_root';
      const entry = byUser.get(userFolder) || {
        userFolder,
        files: 0,
        totalBytes: 0,
        pinnedBytes: 0,
        unpinnedBytes: 0,
      };
      entry.files += 1;
      entry.totalBytes += Number(row.sizeBytes) || 0;
      if (row.isPinned) entry.pinnedBytes += Number(row.sizeBytes) || 0;
      else entry.unpinnedBytes += Number(row.sizeBytes) || 0;
      byUser.set(userFolder, entry);
    }
    return Array.from(byUser.values())
      .sort((a, b) => b.totalBytes - a.totalBytes)
      .slice(0, limit);
  }

  async isAcceptingUploads() {
    if (!this.enabled) return true;
    if (this._stagingBytes >= this.stagingMaxBytes) return false;
    const freeDiskBytes = await this.getFreeDiskBytes();
    if (freeDiskBytes !== null && freeDiskBytes <= this.minFreeBytes) return false;
    return true;
  }

  _listOldestUnpinned(limit = 100) {
    if (this.cacheIndex) {
      return this.cacheIndex.listOldestUnpinned(limit);
    }
    return Array.from(this._memCacheMap.values())
      .filter((r) => !r.isPinned)
      .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt || a.updatedAt - b.updatedAt)
      .slice(0, limit);
  }

  /**
   * Moves a verified staged file into `cache/` (atomic rename, EXDEV fallback) and updates
   * `cache_entries`. If the file is unpinned and larger than `cacheMaxBytes`, unlinks it instead.
   */
  async promoteStagedToCache({ s3Key, isDeviceProxy = false } = {}) {
    const cleanKey = normalizeCanonicalKey(s3Key);
    if (!cleanKey) return { cached: false };
    const stagedPath = this.resolveStagingPath(cleanKey);
    const cachePath = this.resolveCachePath(cleanKey);
    if (!stagedPath || !cachePath) return { cached: false };

    let st;
    try {
      st = await fsp.stat(stagedPath);
    } catch {
      this._trackStagedRemoved(cleanKey);
      return { cached: false };
    }
    const size = Number(st.size) || 0;
    const isPinned = Boolean((isDeviceProxy || isDeviceProxyKey(cleanKey)) && this.cachePinDeviceProxies);
    const freeBytes = await this.getFreeDiskBytes();
    const lowDisk = freeBytes !== null && freeBytes < this.minFreeBytes;

    // If unpinned and cannot fit in cache budget (or disk is below reserve), unlink staged copy safely
    if (!isPinned && (this.cacheMaxBytes <= 0 || size > this.cacheMaxBytes || lowDisk)) {
      this._trackStagedRemoved(cleanKey);
      await this._safeUnlinkForKey(cleanKey, stagedPath);
      return { cached: false, size };
    }

    // If readers are currently streaming from stagingPath, copy into cache & defer stagingPath unlink
    if (this.hasActiveReaders(cleanKey)) {
      await fsp.mkdir(path.dirname(cachePath), { recursive: true });
      const tmpCache = path.join(this.cacheTmpDir, `${crypto.randomUUID()}.part`);
      try {
        await fsp.copyFile(stagedPath, tmpCache);
        await fsp.rename(tmpCache, cachePath);
      } catch (err) {
        await fsp.unlink(tmpCache).catch(() => {});
        throw err;
      }
      this._trackStagedRemoved(cleanKey);
      await this._safeUnlinkForKey(cleanKey, stagedPath);
    } else {
      await moveFileAtomicOrCopy(stagedPath, cachePath);
      this._trackStagedRemoved(cleanKey);
    }

    this._upsertCacheEntry(cleanKey, size, isPinned);
    await this.evictCacheIfNeeded();
    return { cached: true, size, isPinned, cachePath };
  }

  /**
   * Opens a temporary cache write target for teeing a cold full `200 OK` S3 response into `cache/`.
   */
  async beginCacheTeeWrite(s3Key, { isDeviceProxy = false } = {}) {
    const cleanKey = normalizeCanonicalKey(s3Key);
    const cachePath = this.resolveCachePath(cleanKey);
    if (!cleanKey || !cachePath) return null;
    await fsp.mkdir(this.cacheTmpDir, { recursive: true });
    const tmpPath = path.join(this.cacheTmpDir, `${crypto.randomUUID()}.part`);
    const ws = fs.createWriteStream(tmpPath, { highWaterMark: 256 * 1024 });
    const isPinned = Boolean((isDeviceProxy || isDeviceProxyKey(cleanKey)) && this.cachePinDeviceProxies);
    let closed = false;
    let bytesWritten = 0;
    let streamError = null;
    ws.on('error', (err) => {
      streamError = err;
    });

    const self = this;
    return {
      tmpPath,
      write(chunk) {
        if (closed || streamError) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytesWritten += buf.length;
        try {
          ws.write(buf);
        } catch (err) {
          streamError = err;
        }
      },
      async commit(expectedLength = null) {
        if (closed) return false;
        closed = true;
        await new Promise((resolve) => {
          ws.end(resolve);
        });
        if (streamError) {
          await fsp.unlink(tmpPath).catch(() => {});
          return false;
        }
        if (expectedLength !== null && Number.isFinite(Number(expectedLength)) && Number(expectedLength) > 0) {
          if (bytesWritten !== Number(expectedLength)) {
            await fsp.unlink(tmpPath).catch(() => {});
            return false;
          }
        }
        if (bytesWritten <= 0) {
          await fsp.unlink(tmpPath).catch(() => {});
          return false;
        }
        if (!isPinned && (self.cacheMaxBytes <= 0 || bytesWritten > self.cacheMaxBytes)) {
          await fsp.unlink(tmpPath).catch(() => {});
          return false;
        }
        try {
          await fsp.mkdir(path.dirname(cachePath), { recursive: true });
          await fsp.rename(tmpPath, cachePath);
          self._upsertCacheEntry(cleanKey, bytesWritten, isPinned);
          await self.evictCacheIfNeeded();
          return true;
        } catch {
          await fsp.unlink(tmpPath).catch(() => {});
          return false;
        }
      },
      async abort() {
        if (closed) return;
        closed = true;
        ws.destroy();
        await fsp.unlink(tmpPath).catch(() => {});
      },
    };
  }

  /**
   * LRU eviction sweep: removes oldest unpinned `cache_entries` until both unpinned cache size
   * is within `cacheMaxBytes` AND free disk space is >= `minFreeBytes`.
   * NEVER evicts `staging/`, pinned `.device-proxies/`, or actively streaming files.
   */
  async evictCacheIfNeeded() {
    if (!this.enabled || this._closed) return 0;
    if (this._evictionInProgress) {
      this._evictionQueued = true;
      return 0;
    }
    this._evictionInProgress = true;
    let evicted = 0;
    try {
      let guard = 0;
      while (guard < 50) {
        guard += 1;
        this._evictionQueued = false;
        const summary = this._getCacheSummary();
        const freeBytes = await this.getFreeDiskBytes();
        const overCap = summary.unpinnedBytes > this.cacheMaxBytes;
        const lowDisk = freeBytes !== null && freeBytes < this.minFreeBytes;
        if (!overCap && !lowDisk) {
          if (this._evictionQueued) continue;
          break;
        }

        const candidates = this._listOldestUnpinned(100);
        if (candidates.length === 0) break;

        let evictedAnyInBatch = false;
        let currentUnpinned = summary.unpinnedBytes;
        let approxFree = freeBytes;

        for (const row of candidates) {
          if (currentUnpinned <= this.cacheMaxBytes && (approxFree === null || approxFree >= this.minFreeBytes)) {
            break;
          }
          if (row.isPinned) continue;
          if (this.hasActiveReaders(row.s3Key)) continue;

          const cachePath = this.resolveCachePath(row.s3Key);
          if (cachePath) {
            await fsp.unlink(cachePath).catch((err) => {
              if (err && err.code !== 'ENOENT') throw err;
            });
          }
          this._removeCacheEntry(row.s3Key);
          currentUnpinned = Math.max(0, currentUnpinned - row.sizeBytes);
          if (approxFree !== null) approxFree += row.sizeBytes;
          evicted += 1;
          evictedAnyInBatch = true;
        }

        if (!evictedAnyInBatch && !this._evictionQueued) {
          // All remaining unpinned candidates are actively being streamed right now
          break;
        }
      }
      return evicted;
    } finally {
      this._evictionInProgress = false;
      if (this._evictionQueued && !this._closed) {
        this._evictionQueued = false;
        await this.evictCacheIfNeeded().catch(() => {});
      }
    }
  }

  /**
   * Removes any local SSD copy in `staging/`, `cache/`, and `cache_entries` (respecting active readers).
   */
  async removeAllLocalCopies(s3Key) {
    const clean = normalizeCanonicalKey(s3Key);
    if (!clean) return;
    this._trackStagedRemoved(clean);
    this._removeCacheEntry(clean);
    const stagedPath = this.resolveStagingPath(clean);
    const cachePath = this.resolveCachePath(clean);
    if (stagedPath) await this._safeUnlinkForKey(clean, stagedPath).catch(() => {});
    if (cachePath) await this._safeUnlinkForKey(clean, cachePath).catch(() => {});
  }

  async getStatus() {
    const freeDiskBytes = await this.getFreeDiskBytes();
    const cacheSummary = this._getCacheSummary();
    const perUserCache = this._getPerUserCacheBreakdown();
    return {
      enabled: this.enabled,
      stagingFiles: this._stagingFiles.size,
      stagingBytes: this._stagingBytes,
      stagingMaxBytes: this.stagingMaxBytes,
      cacheFiles: cacheSummary.totalFiles,
      cacheBytes: cacheSummary.totalBytes,
      cacheMaxBytes: this.cacheMaxBytes,
      pinnedProxyBytes: cacheSummary.pinnedBytes,
      freeDiskBytes,
      minFreeBytes: this.minFreeBytes,
      perUserCache,
    };
  }

  close() {
    this._closed = true;
    if (this._evictionTimer) {
      clearInterval(this._evictionTimer);
      this._evictionTimer = null;
    }
    if (this.cacheIndex) {
      this.cacheIndex.close();
      this.cacheIndex = null;
    }
  }
}

module.exports = {
  SsdBufferService,
  normalizeCanonicalKey,
  isDeviceProxyKey,
  makeBufferFullError,
  walkDirStats,
};
