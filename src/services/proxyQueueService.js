/**
 * ASYNCHRONOUS BACKGROUND PROXY & VISUAL-INDEX QUEUE
 *
 * Automatically generates lightweight server-side preview proxies (JPEG / MP4 poster+proxy)
 * and visual fingerprints (`dHash`, `blurScore`) in the background right after Web or Chunked
 * uploads complete — without delaying the HTTP upload response.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {
  isVideoFilename,
  isNonBrowserImageFilename,
  resolveThumbCacheDir,
  hasHeifConvert,
  convertHeicFileToJpegBuffer,
  getCapabilities,
  generateServerSideProxy,
  generateGridThumbnail,
} = require('./proxyService');
const { analyzePhotoFile } = require('./mediaAnalysisService');
const {
  isS3Configured,
  isPrimaryS3Backend,
  buildS3ProxyKey,
  uploadFileToS3,
  downloadS3ObjectToFile,
  deleteS3Object,
} = require('./s3Service');

const MAX_RECENT_JOBS = 25;

class ProxyQueueService {
  constructor({ concurrency = 2, config = null } = {}) {
    this.concurrency = Math.max(1, Number(concurrency) || 2);
    this.config = config;
    this.queue = [];
    this.pendingKeys = new Set();
    this.activeCount = 0;
    this.stats = {
      enqueued: 0,
      completed: 0,
      skipped: 0,
      failed: 0,
    };
    this.recentJobs = [];
    this.failedJobSpecs = new Map();
    this._idleWaiters = [];
  }

  setConcurrency(nextConcurrency) {
    const clean = Math.min(8, Math.max(1, Math.floor(Number(nextConcurrency) || 1)));
    this.concurrency = clean;
    this._drain();
    return this.concurrency;
  }

  retryFailedJobs() {
    const specs = Array.from(this.failedJobSpecs.values());
    this.failedJobSpecs.clear();
    let requeued = 0;
    for (const spec of specs) {
      if (this.enqueue(spec)) {
        requeued += 1;
      }
    }
    return requeued;
  }

  _recordJob(entry) {
    this.recentJobs.unshift({
      ...entry,
      finishedAt: new Date().toISOString(),
    });
    if (this.recentJobs.length > MAX_RECENT_JOBS) {
      this.recentJobs.length = MAX_RECENT_JOBS;
    }
  }

  _notifyIdleIfNeeded() {
    if (this.activeCount === 0 && this.queue.length === 0 && this._idleWaiters.length > 0) {
      const waiters = this._idleWaiters.splice(0);
      for (const resolve of waiters) resolve();
    }
  }

  enqueue({
    hashIndex,
    storageDir,
    folderName = null,
    masterHash,
    originalName = '',
    source = 'web',
    migrateHeic = false,
    warmThumb = true,
  }) {
    const normHash = String(masterHash || '').trim().toLowerCase();
    if (!hashIndex || !storageDir || !normHash) return false;

    const jobKey = `${storageDir}|${normHash}`;
    if (this.pendingKeys.has(jobKey)) return false;
    this.pendingKeys.add(jobKey);
    this.stats.enqueued += 1;

    this.queue.push({
      jobKey,
      hashIndex,
      storageDir,
      rawFolderName: folderName || null,
      folderName: folderName || '/',
      masterHash: normHash,
      originalName,
      source,
      migrateHeic: Boolean(migrateHeic),
      warmThumb: Boolean(warmThumb),
      enqueuedAt: new Date().toISOString(),
    });

    this._drain();
    return true;
  }

  enqueueMissingForContext({ hashIndex, storageDir, folderName = null }, { limit = 500 } = {}) {
    if (!hashIndex || !storageDir) return 0;
    const s3Ready = Boolean(this.config && isS3Configured(this.config.s3));
    let count = 0;
    const unique = hashIndex._getUniqueMasterRecords();
    for (const { canonicalHash, entry } of unique) {
      if (count >= limit) break;
      if (entry.storageType === 's3' && !s3Ready) continue;
      const isVid = isVideoFilename(entry.originalName || entry.relativePath || '');
      const hasLegacyHeicProxy = Boolean(
        !isVid && entry.proxyRelativePath && isNonBrowserImageFilename(entry.proxyRelativePath)
      );
      const needsProxy = isVid
        ? !entry.proxyRelativePath || !entry.videoProxyRelativePath
        : !entry.proxyRelativePath || hasLegacyHeicProxy || typeof entry.dHash !== 'string';
      if (!needsProxy) continue;
      if (
        this.enqueue({
          hashIndex,
          storageDir,
          folderName,
          masterHash: canonicalHash,
          originalName: entry.originalName || '',
          source: hasLegacyHeicProxy ? 'heic-migrate' : 'backfill',
          migrateHeic: hasLegacyHeicProxy,
          warmThumb: true,
        })
      ) {
        count += 1;
      }
    }
    return count;
  }

  /**
   * Enqueues background jobs to:
   *  1) Convert legacy iOS `.proxies/<hash>.heic` / `.heif` proxies into universal `.jpg`
   *     (preserving the original iOS `proxyHash` in `record.proxyHashes` for dedup!), AND
   *  2) Optionally pre-warm missing 360px `.webp` grid thumbnails on local SSD (`DATA_DIR/thumb-cache`).
   */
  enqueueHeicMigrationForContext(
    { hashIndex, storageDir, folderName = null },
    { limit = 1000, warmThumbs = true } = {}
  ) {
    if (!hashIndex || !storageDir) return { queuedCount: 0, heicQueued: 0, thumbWarmQueued: 0 };
    const s3Ready = Boolean(this.config && isS3Configured(this.config.s3));
    const thumbsDir = resolveThumbCacheDir({
      dataDir: this.config && this.config.dataDir,
      folderName,
      storageDir,
    });
    let queuedCount = 0;
    let heicQueued = 0;
    let thumbWarmQueued = 0;
    const unique = hashIndex._getUniqueMasterRecords();

    // Pass 1: prioritize legacy .heic/.heif proxy conversions first
    for (const { canonicalHash, entry } of unique) {
      if (queuedCount >= limit) break;
      if (!entry || entry.deletedAt) continue;
      if ((entry.storageType === 's3' || entry.proxyStorageType === 's3') && !s3Ready) continue;
      const isVid = isVideoFilename(entry.originalName || entry.relativePath || '');
      const hasLegacyHeicProxy = Boolean(
        !isVid && entry.proxyRelativePath && isNonBrowserImageFilename(entry.proxyRelativePath)
      );
      if (!hasLegacyHeicProxy) continue;
      if (
        this.enqueue({
          hashIndex,
          storageDir,
          folderName,
          masterHash: canonicalHash,
          originalName: entry.originalName || '',
          source: 'heic-migrate',
          migrateHeic: true,
          warmThumb: Boolean(warmThumbs),
        })
      ) {
        queuedCount += 1;
        heicQueued += 1;
      }
    }

    // Pass 2: pre-warm any missing 360px grid thumbnails so gallery scrolling is instant
    if (warmThumbs && queuedCount < limit) {
      for (const { canonicalHash, entry } of unique) {
        if (queuedCount >= limit) break;
        if (!entry || entry.deletedAt) continue;
        if (entry.storageType === 's3' && entry.proxyStorageType === 's3' && !s3Ready) continue;
        const webpPath = path.join(thumbsDir, `${canonicalHash}.webp`);
        const jpgPath = path.join(thumbsDir, `${canonicalHash}.jpg`);
        if (fs.existsSync(webpPath) || fs.existsSync(jpgPath)) continue;
        if (
          this.enqueue({
            hashIndex,
            storageDir,
            folderName,
            masterHash: canonicalHash,
            originalName: entry.originalName || '',
            source: 'thumb-warm',
            migrateHeic: false,
            warmThumb: true,
          })
        ) {
          queuedCount += 1;
          thumbWarmQueued += 1;
        }
      }
    }

    return { queuedCount, heicQueued, thumbWarmQueued };
  }

  _drain() {
    while (this.activeCount < this.concurrency && this.queue.length > 0) {
      const job = this.queue.shift();
      this.activeCount += 1;
      this._processJob(job)
        .catch(() => {})
        .finally(() => {
          this.pendingKeys.delete(job.jobKey);
          this.activeCount -= 1;
          this._drain();
          this._notifyIdleIfNeeded();
        });
    }
  }

  async _processJob(job) {
    const startedAt = Date.now();
    let tmpWorkDir = null;
    try {
      const lookup = await job.hashIndex.lookup(job.masterHash, { allowStatFastPath: true });
      if (lookup.status === 'missing' || !lookup.record || lookup.record.deletedAt) {
        this.stats.skipped += 1;
        return;
      }

      const record = lookup.record;
      if (!record.relativePath) {
        this.stats.skipped += 1;
        return;
      }

      const isMasterS3 = record.storageType === 's3';
      const s3Config = this.config && isS3Configured(this.config.s3) ? this.config.s3 : null;
      if (isMasterS3 && !s3Config) {
        this.stats.skipped += 1;
        return;
      }

      const storeInS3 = Boolean(s3Config && (isPrimaryS3Backend(this.config) || isMasterS3));
      const isVid = isVideoFilename(record.originalName || record.relativePath || '');
      const hasLegacyHeicProxy = Boolean(
        !isVid && record.proxyRelativePath && isNonBrowserImageFilename(record.proxyRelativePath)
      );
      const needsHeicMigration = Boolean(hasLegacyHeicProxy && job.migrateHeic);
      const needsProxy = isVid
        ? !record.proxyRelativePath || !record.videoProxyRelativePath
        : !record.proxyRelativePath;
      const needsMetrics =
        !isVid && (typeof record.dHash !== 'string' || typeof record.blurScore !== 'number');
      const thumbsDir = resolveThumbCacheDir({
        dataDir: this.config && this.config.dataDir,
        folderName: job.rawFolderName,
        storageDir: job.storageDir,
      });
      const cachedWebpPath = path.join(thumbsDir, `${lookup.masterHash}.webp`);
      const cachedJpgPath = path.join(thumbsDir, `${lookup.masterHash}.jpg`);
      const needsThumbWarm = Boolean(
        job.warmThumb && !fs.existsSync(cachedWebpPath) && !fs.existsSync(cachedJpgPath)
      );

      if (!needsProxy && !needsHeicMigration && !needsMetrics && !needsThumbWarm) {
        this.stats.skipped += 1;
        return;
      }

      let fullPath = null;
      if (isMasterS3 || storeInS3 || record.proxyStorageType === 's3') {
        tmpWorkDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'photohub-queue-'));
      }

      const ensureSourceFile = async () => {
        if (fullPath) return fullPath;
        if (isMasterS3) {
          const safeSrcName = path
            .basename(record.originalName || record.relativePath || 'source.bin')
            .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_');
          const dest = path.join(tmpWorkDir, safeSrcName);
          await downloadS3ObjectToFile({
            s3Config,
            objectKey: record.relativePath,
            destPath: dest,
          });
          fullPath = dest;
          return fullPath;
        }
        const diskPath = path.join(job.storageDir, record.relativePath);
        if (!fs.existsSync(diskPath)) return null;
        fullPath = diskPath;
        return fullPath;
      };

      let didWork = false;
      let localProxyPathForAnalysis = null;

      // Migrate legacy iOS `.proxies/<hash>.heic` -> universal `.proxies/<hash>.jpg`
      // Keeps iOS's original `proxyHash` in `record.proxyHashes` via `registerProxy()` so dedup never breaks!
      if (needsHeicMigration && (await hasHeifConvert())) {
        const oldProxyRel = record.proxyRelativePath;
        const oldProxyIsS3 = record.proxyStorageType === 's3';
        let heicSourcePath = null;

        if (oldProxyIsS3 && s3Config) {
          const dlHeic = path.join(tmpWorkDir, `legacy_proxy${path.extname(oldProxyRel) || '.heic'}`);
          await downloadS3ObjectToFile({
            s3Config,
            objectKey: oldProxyRel,
            destPath: dlHeic,
          }).catch(() => {});
          if (fs.existsSync(dlHeic)) heicSourcePath = dlHeic;
        } else {
          const localHeic = path.join(job.storageDir, oldProxyRel);
          if (fs.existsSync(localHeic)) heicSourcePath = localHeic;
        }

        if (!heicSourcePath) {
          heicSourcePath = await ensureSourceFile();
        }

        if (heicSourcePath) {
          const jpgBuf = await convertHeicFileToJpegBuffer(heicSourcePath, 84);
          if (jpgBuf && jpgBuf.length > 0) {
            const jpgFileName = `${lookup.masterHash}.jpg`;
            const proxiesDir = storeInS3
              ? path.join(tmpWorkDir, '.proxies')
              : path.join(job.storageDir, '.proxies');
            await fsp.mkdir(proxiesDir, { recursive: true });
            const jpgOutPath = path.join(proxiesDir, jpgFileName);
            const jpgTmpPath = `${jpgOutPath}.${process.pid}.${Date.now()}.tmp.jpg`;
            await fsp.writeFile(jpgTmpPath, jpgBuf);
            await fsp.rename(jpgTmpPath, jpgOutPath);

            const newProxyHash = crypto.createHash('sha256').update(jpgBuf).digest('hex');
            let newProxyRel = `.proxies/${jpgFileName}`;
            let newProxyStorageType = 'disk';

            if (storeInS3) {
              const s3ImgKey = buildS3ProxyKey({
                folderName: job.rawFolderName,
                masterHash: lookup.masterHash,
                ext: '.jpg',
                prefix: s3Config.prefix,
              });
              await uploadFileToS3({
                s3Config,
                objectKey: s3ImgKey,
                filePath: jpgOutPath,
                contentType: 'image/jpeg',
              });
              newProxyRel = s3ImgKey;
              newProxyStorageType = 's3';
            }

            localProxyPathForAnalysis = jpgOutPath;
            await job.hashIndex.registerProxy(lookup.masterHash, newProxyHash, record.assetId || '', {
              proxyRelativePath: newProxyRel,
              proxyStorageType: newProxyStorageType,
              proxySize: jpgBuf.length,
            });
            record.proxyRelativePath = newProxyRel;
            record.proxyStorageType = newProxyStorageType;
            record.proxySize = jpgBuf.length;

            // Remove replaced legacy `.heic` proxy and any now-redundant `_preview.jpg` cache file
            if (oldProxyRel && oldProxyRel !== newProxyRel) {
              if (oldProxyIsS3 && s3Config) {
                await deleteS3Object({ s3Config, objectKey: oldProxyRel }).catch(() => {});
              } else {
                await fsp.unlink(path.join(job.storageDir, oldProxyRel)).catch(() => {});
              }
            }
            await fsp.unlink(path.join(thumbsDir, `${lookup.masterHash}_preview.jpg`)).catch(() => {});
            didWork = true;
          }
        }
      }

      if (needsProxy) {
        const sourcePath = await ensureSourceFile();
        if (!sourcePath) {
          this.stats.skipped += 1;
          return;
        }
        const proxiesDir = storeInS3
          ? path.join(tmpWorkDir, '.proxies')
          : path.join(job.storageDir, '.proxies');
        try {
          const generated = await generateServerSideProxy({
            sourcePath,
            proxiesDir,
            masterHash: lookup.masterHash,
            originalName: record.originalName || sourcePath,
            quality: 0.76,
          });

          const proxyMeta = { ...generated };
          if (storeInS3) {
            if (generated.proxyRelativePath) {
              const localImgProxy = path.join(proxiesDir, path.basename(generated.proxyRelativePath));
              localProxyPathForAnalysis = localImgProxy;
              const ext = path.extname(localImgProxy) || '.jpg';
              const s3ImgKey = buildS3ProxyKey({
                folderName: job.rawFolderName,
                masterHash: lookup.masterHash,
                ext,
                prefix: s3Config.prefix,
              });
              await uploadFileToS3({
                s3Config,
                objectKey: s3ImgKey,
                filePath: localImgProxy,
                contentType: ext === '.heic' ? 'image/heic' : 'image/jpeg',
              });
              proxyMeta.proxyRelativePath = s3ImgKey;
              proxyMeta.proxyStorageType = 's3';
            }
            if (generated.videoProxyRelativePath) {
              const localVidProxy = path.join(proxiesDir, path.basename(generated.videoProxyRelativePath));
              const s3VidKey = buildS3ProxyKey({
                folderName: job.rawFolderName,
                masterHash: lookup.masterHash,
                ext: '.mp4',
                prefix: s3Config.prefix,
              });
              await uploadFileToS3({
                s3Config,
                objectKey: s3VidKey,
                filePath: localVidProxy,
                contentType: 'video/mp4',
              });
              proxyMeta.videoProxyRelativePath = s3VidKey;
              proxyMeta.videoProxyStorageType = 's3';
            }
          } else {
            if (proxyMeta.proxyRelativePath) {
              proxyMeta.proxyStorageType = 'disk';
              localProxyPathForAnalysis = path.join(job.storageDir, proxyMeta.proxyRelativePath);
            }
            if (proxyMeta.videoProxyRelativePath) {
              proxyMeta.videoProxyStorageType = 'disk';
            }
          }

          await job.hashIndex.registerProxy(
            lookup.masterHash,
            proxyMeta.proxyHash,
            record.assetId || '',
            proxyMeta
          );
          didWork = true;
        } catch (proxyErr) {
          // Graceful skip if ffmpeg/sharp isn't installed for this format
          if (!proxyErr || !proxyErr.fallbackToClient) {
            throw proxyErr;
          }
        }
      }

      // Compute perceptual dHash + sharpness blurScore for photos so Smart Cleanup is instant
      if (needsMetrics) {
        let analysisPath = localProxyPathForAnalysis;
        if (!analysisPath && record.proxyRelativePath) {
          if (record.proxyStorageType === 's3' && s3Config) {
            const proxyExt = path.extname(record.proxyRelativePath) || '.jpg';
            const tmpProxy = path.join(tmpWorkDir, `proxy_analyze${proxyExt}`);
            await downloadS3ObjectToFile({
              s3Config,
              objectKey: record.proxyRelativePath,
              destPath: tmpProxy,
            }).catch(() => {});
            if (fs.existsSync(tmpProxy)) analysisPath = tmpProxy;
          } else {
            const candidate = path.join(job.storageDir, record.proxyRelativePath);
            if (fs.existsSync(candidate)) analysisPath = candidate;
          }
        }
        if (!analysisPath) {
          analysisPath = await ensureSourceFile();
        }
        if (analysisPath) {
          const metrics = await analyzePhotoFile(analysisPath, record.originalName);
          if (metrics) {
            await job.hashIndex.updateVisualMetrics(lookup.masterHash, metrics);
            didWork = true;
          }
        }
      }

      // Pre-warm 360px SSD grid thumbnail so webpage scrolling hits local SSD cache on first load
      if (job.warmThumb && !fs.existsSync(cachedWebpPath) && !fs.existsSync(cachedJpgPath)) {
        let thumbSourcePath = localProxyPathForAnalysis;
        let thumbIsVideo = false;
        if (!thumbSourcePath && record.proxyRelativePath) {
          if (record.proxyStorageType === 's3' && s3Config) {
            const proxyExt = path.extname(record.proxyRelativePath) || '.jpg';
            const tmpThumbSrc = path.join(tmpWorkDir, `thumb_src${proxyExt}`);
            if (!fs.existsSync(tmpThumbSrc)) {
              await downloadS3ObjectToFile({
                s3Config,
                objectKey: record.proxyRelativePath,
                destPath: tmpThumbSrc,
              }).catch(() => {});
            }
            if (fs.existsSync(tmpThumbSrc)) thumbSourcePath = tmpThumbSrc;
          } else {
            const candidate = path.join(job.storageDir, record.proxyRelativePath);
            if (fs.existsSync(candidate)) thumbSourcePath = candidate;
          }
        }
        if (!thumbSourcePath) {
          thumbSourcePath = await ensureSourceFile();
          thumbIsVideo = isVid;
        }
        if (thumbSourcePath) {
          const warmed = await generateGridThumbnail({
            sourcePath: thumbSourcePath,
            thumbsDir,
            masterHash: lookup.masterHash,
            width: 360,
            format: 'webp',
            isVideo: thumbIsVideo,
          }).catch(() => null);
          if (warmed && warmed.buffer && warmed.buffer.length > 0) {
            didWork = true;
          }
        }
      }

      if (didWork) {
        this.failedJobSpecs.delete(job.jobKey);
        this.stats.completed += 1;
        this._recordJob({
          status: 'completed',
          masterHash: lookup.masterHash.slice(0, 12),
          fileName: record.originalName || path.basename(record.relativePath),
          folderName: job.folderName,
          source: job.source,
          durationMs: Date.now() - startedAt,
        });
      } else {
        this.failedJobSpecs.delete(job.jobKey);
        this.stats.skipped += 1;
      }
    } catch (err) {
      this.stats.failed += 1;
      this.failedJobSpecs.set(job.jobKey, {
        hashIndex: job.hashIndex,
        storageDir: job.storageDir,
        folderName: job.rawFolderName,
        masterHash: job.masterHash,
        originalName: job.originalName,
        source: 'retry',
        migrateHeic: job.migrateHeic,
        warmThumb: job.warmThumb,
      });
      this._recordJob({
        status: 'failed',
        masterHash: job.masterHash.slice(0, 12),
        fileName: job.originalName || job.masterHash.slice(0, 12),
        folderName: job.folderName,
        source: job.source,
        error: err && err.message ? err.message.slice(0, 180) : 'Unknown error',
        durationMs: Date.now() - startedAt,
      });
    } finally {
      if (tmpWorkDir) {
        await fsp.rm(tmpWorkDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  async getStatus() {
    const capabilities = await getCapabilities();
    return {
      queued: this.queue.length,
      active: this.activeCount,
      concurrency: this.concurrency,
      retryableFailedCount: this.failedJobSpecs.size,
      ...this.stats,
      capabilities,
      recentJobs: this.recentJobs.slice(0, 15),
    };
  }

  waitForIdle(timeoutMs = 10000) {
    if (this.activeCount === 0 && this.queue.length === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const idx = this._idleWaiters.indexOf(onDone);
        if (idx >= 0) this._idleWaiters.splice(idx, 1);
        resolve();
      }, timeoutMs);
      const onDone = () => {
        clearTimeout(timer);
        resolve();
      };
      this._idleWaiters.push(onDone);
    });
  }
}

module.exports = { ProxyQueueService };
