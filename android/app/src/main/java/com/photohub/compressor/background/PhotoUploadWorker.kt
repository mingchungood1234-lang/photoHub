package com.photohub.compressor.background

import android.app.ForegroundServiceStartNotAllowedException
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.work.CoroutineWorker
import androidx.work.ForegroundInfo
import androidx.work.WorkerParameters
import com.photohub.compressor.MainActivity
import com.photohub.compressor.data.AppSettings
import com.photohub.compressor.data.CandidateSortMode
import com.photohub.compressor.data.StagedCleanupItem
import com.photohub.compressor.media.BackupPipelineResult
import com.photohub.compressor.media.MediaAccessLevel
import com.photohub.compressor.media.MediaLibraryService
import com.photohub.compressor.media.PhotoBackupPipeline
import com.photohub.compressor.network.ApiHttpException
import com.photohub.compressor.network.PhotoHubApiClient
import com.photohub.compressor.sync.LocalProxyStore
import com.photohub.compressor.sync.LocalProxySyncManager
import com.photohub.compressor.sync.LocalProxyTracker
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.isActive
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import java.util.Collections
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class PhotoUploadWorker(
    appContext: Context,
    params: WorkerParameters
) : CoroutineWorker(appContext, params) {

    private fun buildProgressForegroundInfo(
        completed: Int,
        total: Int,
        mbPerSec: Double = 0.0
    ): ForegroundInfo {
        val openIntent = Intent(applicationContext, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pendingIntent = PendingIntent.getActivity(
            applicationContext,
            FOREGROUND_NOTIFICATION_ID,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val speedSuffix = if (mbPerSec >= 0.05) {
            String.format(Locale.US, " • %.1f MB/s", mbPerSec)
        } else {
            ""
        }
        val text = if (total > 0) {
            "Uploading $completed / $total$speedSuffix"
        } else {
            "Preparing backup…"
        }
        val notification = NotificationCompat.Builder(
            applicationContext,
            BackgroundBackupManager.CHANNEL_UPLOAD_PROGRESS
        )
            .setSmallIcon(android.R.drawable.stat_sys_upload)
            .setContentTitle("photoHub Backup")
            .setContentText(text)
            .setProgress(total.coerceAtLeast(1), completed.coerceIn(0, total.coerceAtLeast(1)), total <= 0)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(pendingIntent)
            .build()

        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ForegroundInfo(
                FOREGROUND_NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            )
        } else {
            ForegroundInfo(FOREGROUND_NOTIFICATION_ID, notification)
        }
    }

    override suspend fun getForegroundInfo(): ForegroundInfo =
        buildProgressForegroundInfo(completed = 0, total = 0)

    private suspend fun setForegroundSafe(info: ForegroundInfo) {
        try {
            setForeground(info)
        } catch (err: Exception) {
            // Android 15+ cumulative 6h/24h `dataSync` FGS quota or background FGS start restriction:
            // fall back cleanly to non-foreground execution without crashing the worker.
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && err is ForegroundServiceStartNotAllowedException) {
                return
            }
            if (err is IllegalStateException || err is SecurityException) {
                return
            }
        }
    }

    override suspend fun doWork(): Result {
        val context = applicationContext
        val settings = AppSettings.getInstance(context)
        val cur = settings.current
        val bgManager = BackgroundBackupManager.getInstance(context)

        if (bgManager.isPausedForRestore() || !cur.nightlyAutoBackupEnabled || !cur.isSignedIn || cur.normalizedBaseUrl == null) {
            return Result.success()
        }
        if (!bgManager.isNetworkAllowedForAutoBackup()) {
            return Result.retry()
        }

        val mediaService = MediaLibraryService(context)
        if (mediaService.currentAccessLevel() == MediaAccessLevel.DENIED) {
            return Result.success()
        }

        val apiClient = PhotoHubApiClient(context, settings)
        val whoami = runCatching { apiClient.whoami() }.getOrNull() ?: return Result.retry()
        settings.updateServerCapabilities(whoami.storage, whoami.s3Enabled)
        val effectiveUploadMode = if (whoami.s3Enabled == true) {
            com.photohub.compressor.data.UploadMode.S3_PRESIGNED
        } else {
            com.photohub.compressor.data.UploadMode.DIRECT_VPS
        }

        val isOvernight = inputData.getBoolean(KEY_IS_OVERNIGHT, false)
        val maxItems = if (isOvernight) 60 else 24
        val scanCap = if (isOvernight) 500 else 80
        val inspectCap = if (isOvernight) 10000 else 3000

        val tracker = LocalProxyTracker.getInstance(context)
        val cachedPhotos = LocalProxyStore.getInstance(context)
            .cachedPhotos(cur.normalizedBaseUrl, cur.apiKeyCacheScope)
        val backupOnly = cur.isBackupOnlyMode
        val effectiveKeepLocal = !backupOnly && cur.keepLocalProxyInPhotos
        val rawCandidates = mediaService.scanCandidates(
            tracker = tracker,
            knownServerPhotos = cachedPhotos,
            maxResults = scanCap,
            maxInspect = inspectCap,
            oldestFirst = effectiveKeepLocal,
            skipBackedUpOriginals = backupOnly
        )

        val stagedIds = bgManager.state.value.stagedItems.map { it.id }.toSet()
        val activeIds = AssetUploadCoordinator.activeAssetIds()
        val sortedCandidates = if (effectiveKeepLocal) {
            PhotoBackupPipeline.sortCandidatesOldestFirst(rawCandidates)
        } else {
            PhotoBackupPipeline.sortCandidates(rawCandidates, CandidateSortMode.LARGEST_VIDEOS_FIRST)
        }
        val allEligible = sortedCandidates.filter { it.id !in stagedIds && it.id !in activeIds }
        val hasMoreBatches = allEligible.size > maxItems
        val prioritized = allEligible.take(maxItems)

        if (prioritized.isNotEmpty()) {
            setForegroundSafe(buildProgressForegroundInfo(completed = 0, total = prioritized.size))
        }

        // Batch pre-check queued items against POST /api/check in chunks of 100 before uploading
        val knownCheckResponses = PhotoBackupPipeline.precheckBatchResponses(
            context = context,
            candidates = prioritized,
            apiClient = apiClient
        )
        val knownExistingHashes = knownCheckResponses.entries
            .filter { (_, resp) -> resp.exists && resp.safeToDeleteLocal }
            .map { it.key }
            .toSet()

        val uploadSem = Semaphore(PhotoBackupPipeline.MAX_PHOTO_CONCURRENCY)
        val largeUploadSem = Semaphore(PhotoBackupPipeline.recommendedLargeVideoPermits(prioritized))
        val videoSem = Semaphore(1)
        val gallerySem = Semaphore(1)
        val commitGate = if (effectiveKeepLocal) {
            com.photohub.compressor.media.OrderedCommitGate()
        } else {
            null
        }
        val newStaged = Collections.synchronizedList(mutableListOf<StagedCleanupItem>())
        val backedUpOnlyCount = AtomicInteger(0)
        val silentDeletedCount = AtomicInteger(0)
        val silentDeletedBytes = AtomicLong(0L)
        val completedCount = AtomicInteger(0)
        val uploadedBytesTotal = AtomicLong(0L)
        val batchStartMs = System.currentTimeMillis()
        val quotaHit = AtomicBoolean(false)
        val transientStoragePause = AtomicBoolean(false)

        try {
            coroutineScope {
                val jobs = prioritized.mapIndexed { workIndex, candidate ->
                    launch(Dispatchers.IO) {
                        uploadSem.withPermit {
                            if (isStopped || !isActive || quotaHit.get() || transientStoragePause.get() || bgManager.isPausedForRestore()) {
                                commitGate?.cancelAll()
                                return@withPermit
                            }
                            if (!AssetUploadCoordinator.tryClaimAsset(candidate.id, UploadOwner.BACKGROUND)) {
                                commitGate?.completeTurn(workIndex)
                                return@withPermit
                            }
                            try {
                                val res = PhotoBackupPipeline.backupAndProxyAsset(
                                    context = context,
                                    candidate = candidate,
                                    mediaService = mediaService,
                                    apiClient = apiClient,
                                    tracker = tracker,
                                    format = cur.proxyFormat,
                                    maxPixelSize = cur.proxyMaxPixelSize,
                                    quality = cur.proxyQuality,
                                    uploadMode = effectiveUploadMode,
                                    keepLocalProxy = effectiveKeepLocal,
                                    normalizedBaseUrl = cur.normalizedBaseUrl,
                                    cacheScopeKey = cur.apiKeyCacheScope,
                                    videoSemaphore = videoSem,
                                    gallerySaveSemaphore = gallerySem,
                                    largeUploadSemaphore = largeUploadSem,
                                    knownExistingHashes = knownExistingHashes,
                                    knownCheckResponses = knownCheckResponses,
                                    commitGate = commitGate,
                                    commitIndex = workIndex,
                                    onStageChange = {}
                                )
                                if (res is BackupPipelineResult.BackedUp) {
                                    uploadedBytesTotal.addAndGet(res.outcome.masterBytes.coerceAtLeast(0L))
                                    if (backupOnly) {
                                        backedUpOnlyCount.incrementAndGet()
                                    } else {
                                        val deletedSilently = bgManager.tryHandleBackedUpSilentDelete(
                                            candidateId = candidate.id,
                                            outcome = res.outcome,
                                            settingsState = cur,
                                            mediaService = mediaService,
                                            tracker = tracker
                                        )
                                        if (deletedSilently) {
                                            silentDeletedCount.incrementAndGet()
                                            silentDeletedBytes.addAndGet(res.outcome.savedBytes.coerceAtLeast(0L))
                                        } else {
                                            newStaged.add(
                                                StagedCleanupItem(
                                                    id = candidate.id,
                                                    filename = res.outcome.filename,
                                                    masterSha256 = res.outcome.masterSha256,
                                                    savedBytes = res.outcome.savedBytes,
                                                    verifiedAtMs = System.currentTimeMillis()
                                                )
                                            )
                                        }
                                    }
                                }
                                val done = completedCount.incrementAndGet()
                                val elapsedSec = ((System.currentTimeMillis() - batchStartMs).coerceAtLeast(250L)) / 1000.0
                                val mbPerSec = (uploadedBytesTotal.get().toDouble() / (1024.0 * 1024.0)) / elapsedSec
                                setForegroundSafe(
                                    buildProgressForegroundInfo(
                                        completed = done,
                                        total = prioritized.size,
                                        mbPerSec = mbPerSec
                                    )
                                )
                            } catch (err: ApiHttpException) {
                                val disposition = PhotoBackupPipeline.classifyUploadError(
                                    statusCode = err.statusCode,
                                    errorCode = err.errorCode
                                )
                                if (disposition.action == PhotoBackupPipeline.UploadErrorAction.PAUSE_AND_BACKOFF) {
                                    // 503 HOME_NODE_OFFLINE or 507 STAGING_BUFFER_FULL: pause & retry with backoff,
                                    // leaving local originals untouched.
                                    transientStoragePause.set(true)
                                    commitGate?.cancelAll()
                                } else if (err.statusCode == 507) {
                                    quotaHit.set(true)
                                    commitGate?.cancelAll()
                                }
                            } catch (_: Exception) {
                                // Continue remaining candidates silently
                            } finally {
                                commitGate?.completeTurn(workIndex)
                                AssetUploadCoordinator.releaseAsset(candidate.id, UploadOwner.BACKGROUND)
                            }
                        }
                    }
                }
                jobs.joinAll()
            }
            commitGate?.cancelAll()

            if (transientStoragePause.get()) {
                bgManager.updateSummary("Storage temporarily busy/offline — retrying automatically")
                return Result.retry()
            }

            if (!isStopped) {
                LocalProxySyncManager.getInstance(context).syncFromServerOnLaunch()
            }

            val quotaReached = quotaHit.get()
            if (backupOnly) {
                val uploadedCount = backedUpOnlyCount.get()
                when {
                    quotaReached -> bgManager.updateSummary("Storage full")
                    uploadedCount > 0 -> bgManager.updateSummary("Backed up $uploadedCount · Originals kept on phone")
                    else -> bgManager.updateSummary("All backed up · Originals kept")
                }
            } else {
                val stagedSnapshot = newStaged.toList()
                bgManager.appendStagedItems(stagedSnapshot)
                bgManager.pruneMissingAssetsFromStaged()
                val prevSilentCleaned = bgManager.silentlyCleanStagedItemsIfAllowed()

                val stagedCount = bgManager.state.value.stagedItems.size
                val stagedBytes = bgManager.state.value.stagedSavedBytes
                val sizeStr = android.text.format.Formatter.formatFileSize(context, stagedBytes)
                val totalSilent = silentDeletedCount.get() + prevSilentCleaned

                if (quotaReached) {
                    bgManager.updateSummary("Storage full")
                } else if (stagedCount > 0) {
                    bgManager.updateSummary("$stagedCount ready to delete (~$sizeStr)")
                    if ((stagedSnapshot.isNotEmpty() || isOvernight) && cur.notifyWhenBackgroundUploadFinishes) {
                        bgManager.sendDeleteOriginalsNotification(
                            count = stagedCount,
                            savedBytes = stagedBytes,
                            immediate = !isOvernight,
                            morningHour = 8
                        )
                    }
                } else if (totalSilent > 0) {
                    val freedStr = android.text.format.Formatter.formatFileSize(context, silentDeletedBytes.get())
                    val spaceNote = if (silentDeletedBytes.get() > 0L) " · ~$freedStr" else ""
                    bgManager.updateSummary("Backed up $totalSilent$spaceNote")
                } else {
                    bgManager.updateSummary("All synced")
                }
            }

            if (hasMoreBatches && !isStopped && !quotaReached && !bgManager.isPausedForRestore()) {
                bgManager.scheduleBatchContinuationIfEnabled(isOvernight = isOvernight)
            }

            return Result.success()
        } finally {
            // Re-arm MediaStore content trigger only when Auto Backup is active and not paused for restore.
            if (!bgManager.isPausedForRestore() && settings.current.nightlyAutoBackupEnabled) {
                bgManager.scheduleMediaContentTriggerIfEnabled(replaceExisting = true)
            }
        }
    }

    companion object {
        const val KEY_IS_OVERNIGHT = "is_overnight"
        private const val FOREGROUND_NOTIFICATION_ID = 4105
    }
}
