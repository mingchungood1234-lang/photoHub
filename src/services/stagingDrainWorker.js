/**
 * BACKGROUND STAGING DRAIN WORKER (VPS SSD -> GARAGE S3 / S3)
 *
 * Where this belongs: `src/services/stagingDrainWorker.js`.
 * Started once in `src/app.js` when `S3_SSD_BUFFER_ENABLED=true`, stopped gracefully on
 * `SIGTERM`/`SIGINT` in `src/server.js`.
 *
 * Guarantees:
 *   - Bounded concurrency: separate slots for small/normal files (`STAGING_DRAIN_CONCURRENCY`)
 *     and large files (`STAGING_DRAIN_LARGE_CONCURRENCY` >= `STAGING_DRAIN_LARGE_THRESHOLD_MB`)
 *     so large videos never starve small photos or thrash spinning HDDs on Garage nodes.
 *   - Per-`s3Key` deduplication (`inFlightKeys`) so no file is uploaded twice concurrently.
 *   - Mandatory `HeadObject` verification (`ContentLength === expectedSize` + `Metadata.sha256`
 *     when returned) BEFORE transitioning SQLite to `"synced"` and promoting/removing the staged file.
 *   - Delete-during-upload safety: if a record is permanently deleted while uploading, the newly
 *     uploaded S3 object is deleted cleanly instead of reviving a ghost row.
 *   - Exponential backoff retries (`5s`, `15s`, `60s`, `5m`, capped at `15m`) up to
 *     `STAGING_DRAIN_MAX_RETRIES`, marking `"failed"` without ever deleting the staged file.
 */

const path = require('path');
const { isS3Configured, uploadFileToS3, headS3Object, deleteS3Object } = require('./s3Service');
const { normalizeCanonicalKey } = require('./ssdBufferService');

const DEFAULT_BACKOFF_MS = [5_000, 15_000, 60_000, 300_000, 900_000];

function inferMimeFromKey(key) {
  const ext = path.extname(String(key || '')).toLowerCase();
  const map = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.heic': 'image/heic',
    '.heif': 'image/heif',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.avif': 'image/avif',
    '.mov': 'video/quicktime',
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
  };
  return map[ext] || 'application/octet-stream';
}

class StagingDrainWorker {
  constructor({ config, contextService, ssdBufferService }) {
    this.config = config;
    this.contextService = contextService;
    this.ssdBufferService = ssdBufferService;

    const cfg = (config && config.ssdBuffer) || {};
    this.enabled = Boolean(cfg.enabled);
    this.normalConcurrency = Math.max(1, Number(cfg.drainConcurrency) || 2);
    this.largeThresholdBytes = Number(cfg.drainLargeThresholdBytes) || 50 * 1024 * 1024;
    this.largeConcurrency = Math.max(1, Number(cfg.drainLargeConcurrency) || 1);
    this.pollMs = Math.max(50, Number(cfg.drainPollMs) || 5000);
    this.maxRetries = Math.max(1, Number(cfg.drainMaxRetries) || 12);
    this.partSizeBytes = Number(cfg.multipartPartSizeBytes) || 8 * 1024 * 1024;
    this.queueSize = Number(cfg.multipartQueueSize) || 4;
    this.backoffScheduleMs = Array.isArray(cfg.backoffScheduleMs) && cfg.backoffScheduleMs.length > 0
      ? cfg.backoffScheduleMs
      : DEFAULT_BACKOFF_MS;

    this._running = false;
    this._stopped = false;
    this._pollTimer = null;
    this._nudgePending = false;
    this._scanActive = false;
    this._normalActive = 0;
    this._largeActive = 0;
    this._inFlightKeys = new Set();
    this._cancelledKeys = new Set();
    this._activePromises = new Set();
    this._lastDrainError = null;
  }

  _collectAllHashIndexes() {
    const indexes = [];
    if (!this.contextService) return indexes;
    if (this.contextService.defaultHashIndex) {
      indexes.push(this.contextService.defaultHashIndex);
    }
    if (this.contextService.folderContexts instanceof Map) {
      for (const ctx of this.contextService.folderContexts.values()) {
        if (ctx && ctx.hashIndex) indexes.push(ctx.hashIndex);
      }
    }
    return indexes;
  }

  /**
   * Crash-recovery on startup: resets any rows left in `"syncing"` from an abrupt restart
   * back to `"staged"`, then begins the periodic drain loop.
   */
  async start() {
    if (!this.enabled || this._running) return;
    this._stopped = false;
    this._running = true;

    for (const hashIndex of this._collectAllHashIndexes()) {
      await hashIndex.resetStuckSyncingStates().catch(() => {});
    }

    this._pollTimer = setInterval(() => {
      this._scanAndDispatch().catch(() => {});
    }, this.pollMs);
    if (typeof this._pollTimer.unref === 'function') {
      this._pollTimer.unref();
    }

    this.nudge();
  }

  nudge() {
    if (!this.enabled || this._stopped) return;
    if (this._scanActive) {
      this._nudgePending = true;
      return;
    }
    setImmediate(() => {
      if (!this._stopped) {
        this._scanAndDispatch().catch(() => {});
      }
    });
  }

  cancelKey(s3Key) {
    const clean = normalizeCanonicalKey(s3Key);
    if (!clean) return;
    this._cancelledKeys.add(clean);
  }

  _computeBackoffMs(attemptNumber) {
    const idx = Math.min(this.backoffScheduleMs.length - 1, Math.max(0, attemptNumber - 1));
    return Math.max(0, Number(this.backoffScheduleMs[idx]) || 5_000);
  }

  _isReadyForRetry(nextRetryAt, nowMs) {
    if (!nextRetryAt) return true;
    const ts = typeof nextRetryAt === 'number' ? nextRetryAt : Date.parse(String(nextRetryAt));
    if (!Number.isFinite(ts)) return true;
    return ts <= nowMs;
  }

  _findPendingTasks(nowMs) {
    const tasks = [];
    const seen = new Set();
    for (const hashIndex of this._collectAllHashIndexes()) {
      if (!hashIndex || !(hashIndex.records instanceof Map)) continue;
      for (const [key, entry] of hashIndex.records.entries()) {
        if (!entry || typeof entry !== 'object') continue;
        const canonicalHash = String(entry.diskHash || entry.hash || key).toLowerCase();

        // 1. Staged original
        const origKey = normalizeCanonicalKey(entry.stagingPath || entry.relativePath || '');
        if (
          entry.storageState === 'staged' &&
          (entry.storageBackend === 's3' || entry.storageType === 's3') &&
          origKey &&
          !seen.has(`orig:${origKey}`) &&
          !this._inFlightKeys.has(origKey) &&
          this._isReadyForRetry(entry.syncNextRetryAt, nowMs)
        ) {
          seen.add(`orig:${origKey}`);
          tasks.push({
            hashIndex,
            canonicalHash,
            s3Key: origKey,
            isDeviceProxy: false,
            expectedSize: Number(entry.size) || 0,
            expectedSha256: canonicalHash,
            mimeType: inferMimeFromKey(entry.originalName || origKey),
            syncAttempts: Number(entry.syncAttempts) || 0,
          });
        }

        // 2. Staged device-proxy mirror
        const proxyKey = normalizeCanonicalKey(entry.deviceProxyStagingPath || entry.deviceProxyPath || '');
        if (
          entry.deviceProxyStorageState === 'staged' &&
          entry.deviceProxyBackend === 's3' &&
          proxyKey &&
          !seen.has(`proxy:${proxyKey}`) &&
          !this._inFlightKeys.has(proxyKey) &&
          this._isReadyForRetry(entry.deviceProxySyncNextRetryAt, nowMs)
        ) {
          seen.add(`proxy:${proxyKey}`);
          tasks.push({
            hashIndex,
            canonicalHash,
            s3Key: proxyKey,
            isDeviceProxy: true,
            expectedSize: Number(entry.deviceProxySize) || 0,
            expectedSha256: null,
            mimeType: entry.deviceProxyMime || inferMimeFromKey(proxyKey),
            syncAttempts: Number(entry.deviceProxySyncAttempts) || 0,
          });
        }
      }
    }
    // Prefer device proxies & smaller items first so gallery previews become durable immediately
    tasks.sort((a, b) => {
      if (a.isDeviceProxy !== b.isDeviceProxy) return a.isDeviceProxy ? -1 : 1;
      return a.expectedSize - b.expectedSize;
    });
    return tasks;
  }

  async _scanAndDispatch() {
    if (!this.enabled || this._stopped || this._scanActive) return;
    if (!isS3Configured(this.config && this.config.s3)) return;

    this._scanActive = true;
    try {
      const nowMs = Date.now();
      const pending = this._findPendingTasks(nowMs);

      for (const task of pending) {
        if (this._stopped) break;
        const isLarge = task.expectedSize >= this.largeThresholdBytes;
        if (isLarge) {
          if (this._largeActive >= this.largeConcurrency) continue;
          this._largeActive += 1;
        } else {
          if (this._normalActive >= this.normalConcurrency) continue;
          this._normalActive += 1;
        }

        this._inFlightKeys.add(task.s3Key);
        this._cancelledKeys.delete(task.s3Key);

        const p = this._executeTask(task, isLarge)
          .catch(() => {})
          .finally(() => {
            this._inFlightKeys.delete(task.s3Key);
            this._cancelledKeys.delete(task.s3Key);
            if (isLarge) {
              this._largeActive = Math.max(0, this._largeActive - 1);
            } else {
              this._normalActive = Math.max(0, this._normalActive - 1);
            }
            this._activePromises.delete(p);
            if (!this._stopped) {
              this.nudge();
            }
          });
        this._activePromises.add(p);
      }
    } finally {
      this._scanActive = false;
      if (this._nudgePending && !this._stopped) {
        this._nudgePending = false;
        this.nudge();
      }
    }
  }

  async _executeTask(task) {
    const { hashIndex, canonicalHash, s3Key, isDeviceProxy, expectedSha256, mimeType } = task;
    const s3Config = this.config.s3;

    // 1. Verify record still exists before marking syncing
    const currentFound = hashIndex.findMasterRecordKeys(canonicalHash);
    if (!currentFound || !currentFound.record) {
      await this.ssdBufferService.removeAllLocalCopies(s3Key);
      return;
    }

    const stagedInfo = await this.ssdBufferService.findStagingFile(s3Key);
    if (!stagedInfo) {
      // If file already exists in S3 with matching size, self-heal state to synced; else mark failed
      const existingHead = await headS3Object({ s3Config, objectKey: s3Key }).catch(() => ({ exists: false }));
      if (existingHead && existingHead.exists && (task.expectedSize <= 0 || existingHead.size === task.expectedSize)) {
        await hashIndex.updateSyncState(
          canonicalHash,
          {
            storageState: 'synced',
            stagingPath: null,
            syncedAt: new Date().toISOString(),
            syncLastError: null,
            syncNextRetryAt: null,
          },
          { isDeviceProxy }
        );
        return;
      }
      await this._recordTaskFailure(task, new Error(`Staged file missing on VPS SSD: ${s3Key}`), { permanent: true });
      return;
    }

    const actualSize = Number(stagedInfo.stat.size) || task.expectedSize;
    await hashIndex.updateSyncState(
      canonicalHash,
      { storageState: 'syncing', syncNextRetryAt: null },
      { isDeviceProxy }
    );

    try {
      // 2. Upload staged file from VPS SSD to Garage S3 / S3
      await uploadFileToS3({
        s3Config,
        objectKey: s3Key,
        filePath: stagedInfo.path,
        contentType: mimeType,
        multipartThresholdBytes: this.partSizeBytes,
        partSizeBytes: this.partSizeBytes,
        queueSize: this.queueSize,
        metadata: expectedSha256 ? { sha256: expectedSha256 } : null,
      });

      // 3. Mandatory HeadObject verification before touching staged file
      const head = await headS3Object({ s3Config, objectKey: s3Key });
      if (!head || !head.exists) {
        throw new Error(`HeadObject verification failed: ${s3Key} not found after upload.`);
      }
      if (head.size !== actualSize) {
        throw new Error(
          `HeadObject size mismatch for ${s3Key}: expected ${actualSize}, got ${head.size}.`
        );
      }
      if (
        expectedSha256 &&
        head.metadata &&
        head.metadata.sha256 &&
        String(head.metadata.sha256).trim().toLowerCase() !== expectedSha256.toLowerCase()
      ) {
        throw new Error(
          `HeadObject metadata sha256 mismatch for ${s3Key}: expected ${expectedSha256}, got ${head.metadata.sha256}.`
        );
      }

      // 4. Verify record was NOT permanently deleted mid-upload (avoid reviving ghost objects)
      const stillPresent = hashIndex.findMasterRecordKeys(canonicalHash);
      if (!stillPresent || !stillPresent.record || this._cancelledKeys.has(s3Key)) {
        await deleteS3Object({ s3Config, objectKey: s3Key }).catch(() => {});
        await this.ssdBufferService.removeAllLocalCopies(s3Key);
        return;
      }

      // 5. Promote verified staged file into LRU cache (or unlink if unpinned & over cap)
      await this.ssdBufferService.promoteStagedToCache({
        s3Key,
        isDeviceProxy,
      });

      // 6. Commit synced state in SQLite
      await hashIndex.updateSyncState(
        canonicalHash,
        {
          storageState: 'synced',
          stagingPath: null,
          syncedAt: new Date().toISOString(),
          syncLastError: null,
          syncNextRetryAt: null,
        },
        { isDeviceProxy }
      );
    } catch (err) {
      // If shutting down mid-upload, revert cleanly to 'staged' without consuming a retry attempt
      if (this._stopped) {
        await hashIndex
          .updateSyncState(
            canonicalHash,
            { storageState: 'staged', syncNextRetryAt: null },
            { isDeviceProxy }
          )
          .catch(() => {});
        return;
      }
      await this._recordTaskFailure(task, err);
    }
  }

  async _recordTaskFailure(task, err, { permanent = false } = {}) {
    const { hashIndex, canonicalHash, isDeviceProxy } = task;
    const message = String((err && err.message) || err || 'S3 sync failed').slice(0, 300);
    this._lastDrainError = message;

    const stillPresent = hashIndex.findMasterRecordKeys(canonicalHash);
    if (!stillPresent || !stillPresent.record) return;

    const nextAttempts = (Number(task.syncAttempts) || 0) + 1;
    const exhausted = permanent || nextAttempts >= this.maxRetries;

    await hashIndex
      .updateSyncState(
        canonicalHash,
        {
          storageState: exhausted ? 'failed' : 'staged',
          syncAttempts: nextAttempts,
          syncNextRetryAt: exhausted
            ? null
            : new Date(Date.now() + this._computeBackoffMs(nextAttempts)).toISOString(),
          syncLastError: message,
        },
        { isDeviceProxy }
      )
      .catch(() => {});
  }

  async retryFailed() {
    let requeued = 0;
    for (const hashIndex of this._collectAllHashIndexes()) {
      requeued += await hashIndex.retryFailedSyncs();
    }
    if (requeued > 0) {
      this._lastDrainError = null;
      this.nudge();
    }
    return requeued;
  }

  getWorkerStatus() {
    let syncingCount = 0;
    let failedCount = 0;
    const seen = new Set();
    for (const hashIndex of this._collectAllHashIndexes()) {
      if (!hashIndex || !(hashIndex.records instanceof Map)) continue;
      for (const [key, entry] of hashIndex.records.entries()) {
        if (!entry || typeof entry !== 'object') continue;
        const canonical = String(entry.diskHash || entry.hash || key).toLowerCase();
        if (!seen.has(canonical)) {
          seen.add(canonical);
          if (entry.storageState === 'syncing') syncingCount += 1;
          else if (entry.storageState === 'failed') failedCount += 1;
          if (entry.deviceProxyStorageState === 'syncing') syncingCount += 1;
          else if (entry.deviceProxyStorageState === 'failed') failedCount += 1;
        }
      }
    }
    return {
      syncingCount,
      failedCount,
      drainActiveWorkers: this._normalActive + this._largeActive,
      lastDrainError: this._lastDrainError,
    };
  }

  async waitForIdle(timeoutMs = 5000) {
    if (this._activePromises.size === 0) return true;
    const deadline = Date.now() + Math.max(100, Number(timeoutMs) || 5000);
    while (this._activePromises.size > 0 && Date.now() < deadline) {
      const batch = Array.from(this._activePromises);
      await Promise.race([
        Promise.allSettled(batch),
        new Promise((r) => setTimeout(r, Math.min(200, Math.max(10, deadline - Date.now())))),
      ]);
    }
    return this._activePromises.size === 0;
  }

  async stop(timeoutMs = 5000) {
    this._stopped = true;
    this._running = false;
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
    await this.waitForIdle(timeoutMs);
  }
}

module.exports = { StagingDrainWorker, DEFAULT_BACKOFF_MS };
