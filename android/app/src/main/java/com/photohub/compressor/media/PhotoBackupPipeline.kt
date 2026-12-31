package com.photohub.compressor.media

import android.content.Context
import com.photohub.compressor.background.AssetUploadCoordinator
import com.photohub.compressor.data.*
import com.photohub.compressor.network.PhotoHubApiClient
import com.photohub.compressor.sync.LocalProxyStore
import com.photohub.compressor.sync.LocalProxyTracker
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import java.io.File
import java.time.Instant
import java.time.format.DateTimeFormatter
import java.util.Locale

/**
 * Ensures bounded concurrent workers commit assets into Android MediaStore in strict sequential
 * index order (0, 1, 2, ...). Writing chronologically oldest-first means the newest photo is
 * always inserted LAST (highest DATE_ADDED and _id), so third-party share pickers (WhatsApp,
 * Telegram, Instagram, Android Photo Picker) show the newest photo first — matching Gallery.
 */
class OrderedCommitGate {
    private val mutex = Mutex()
    private var nextIndex = 0
    private val skipped = HashSet<Int>()
    private val waiters = HashMap<Int, CompletableDeferred<Boolean>>()
    private var cancelled = false

    suspend fun waitForTurn(index: Int): Boolean {
        val deferred: CompletableDeferred<Boolean>? = mutex.withLock {
            drainSkippedLocked()
            if (cancelled || index < nextIndex) {
                return false
            }
            if (index == nextIndex) {
                return true
            }
            waiters.getOrPut(index) { CompletableDeferred() }
        }
        return try {
            deferred?.await() ?: false
        } catch (c: CancellationException) {
            cancelAll()
            throw c
        }
    }

    suspend fun completeTurn(index: Int) {
        withContext(NonCancellable) {
            mutex.withLock {
                if (index < nextIndex) return@withLock
                if (index == nextIndex) {
                    nextIndex++
                } else {
                    skipped.add(index)
                }
                drainSkippedLocked()
                waiters.remove(nextIndex)?.complete(!cancelled)
            }
        }
    }

    suspend fun cancelAll() {
        withContext(NonCancellable) {
            mutex.withLock {
                cancelled = true
                val pending = waiters.values.toList()
                waiters.clear()
                pending.forEach { it.complete(false) }
            }
        }
    }

    private fun drainSkippedLocked() {
        while (skipped.remove(nextIndex)) {
            nextIndex++
        }
    }
}

data class BackupPipelineOutcome(
    val masterSha256: String,
    val masterBytes: Long,
    val proxyBytes: Long,
    val savedBytes: Long,
    val filename: String
)

sealed class BackupPipelineResult {
    data class BackedUp(val outcome: BackupPipelineOutcome) : BackupPipelineResult()
    data class SkippedExistingProxy(val masterHash: String?) : BackupPipelineResult()
    data class SkippedProtectedOriginal(val masterHash: String?) : BackupPipelineResult()
    data object SkippedInFlight : BackupPipelineResult()
}

object PhotoBackupPipeline {

    fun sortCandidates(items: List<PhotoCandidate>, mode: CandidateSortMode): List<PhotoCandidate> {
        return items.sortedWith { lhs, rhs ->
            when (mode) {
                CandidateSortMode.LARGEST_VIDEOS_FIRST -> {
                    if (lhs.isVideo != rhs.isVideo) {
                        if (lhs.isVideo) -1 else 1
                    } else if (lhs.estimatedBytes != rhs.estimatedBytes) {
                        rhs.estimatedBytes.compareTo(lhs.estimatedBytes)
                    } else {
                        compareDatesDesc(lhs.creationDateMs, rhs.creationDateMs, lhs.id, rhs.id)
                    }
                }
                CandidateSortMode.LARGEST_FIRST -> {
                    if (lhs.estimatedBytes != rhs.estimatedBytes) {
                        rhs.estimatedBytes.compareTo(lhs.estimatedBytes)
                    } else {
                        compareDatesDesc(lhs.creationDateMs, rhs.creationDateMs, lhs.id, rhs.id)
                    }
                }
                CandidateSortMode.NEWEST_FIRST -> {
                    compareDatesDesc(lhs.creationDateMs, rhs.creationDateMs, lhs.id, rhs.id)
                }
            }
        }
    }

    private fun compareDatesDesc(lhsMs: Long?, rhsMs: Long?, lhsId: String, rhsId: String): Int {
        return when {
            lhsMs != null && rhsMs != null && lhsMs != rhsMs -> rhsMs.compareTo(lhsMs)
            lhsMs != null && rhsMs == null -> -1
            lhsMs == null && rhsMs != null -> 1
            else -> rhsId.compareTo(lhsId)
        }
    }

    private fun compareDatesAsc(lhsMs: Long?, rhsMs: Long?, lhsId: String, rhsId: String): Int {
        return when {
            lhsMs != null && rhsMs != null && lhsMs != rhsMs -> lhsMs.compareTo(rhsMs)
            lhsMs == null && rhsMs != null -> -1
            lhsMs != null && rhsMs == null -> 1
            else -> lhsId.compareTo(rhsId)
        }
    }

    fun sortCandidatesOldestFirst(items: List<PhotoCandidate>): List<PhotoCandidate> =
        items.sortedWith { lhs, rhs ->
            compareDatesAsc(lhs.creationDateMs, rhs.creationDateMs, lhs.id, rhs.id)
        }

    fun sortServerPhotosOldestFirst(items: List<ServerPhoto>): List<ServerPhoto> =
        items.sortedWith { lhs, rhs ->
            compareDatesAsc(lhs.parsedCreationDateMs, rhs.parsedCreationDateMs, lhs.hash, rhs.hash)
        }

    const val MAX_PHOTO_CONCURRENCY = 4
    const val MAX_LARGE_VIDEO_CONCURRENCY = 2
    const val LARGE_FILE_THRESHOLD_BYTES = PhotoHubApiClient.S3_MULTIPART_THRESHOLD_BYTES
    private const val PRECHECK_MAX_IMAGE_BYTES = 16L * 1024L * 1024L

    /**
     * Separate bounded semaphore lanes:
     * - Small photos (< 50 MB): 3–4 concurrent uploads
     * - Large videos / RAW (>= 50 MB): 1–2 concurrent chunked/multipart uploads
     * - Device proxies (`.device-proxies/`): deferred low-priority single-slot background lane
     */
    class UploadLaneCoordinator(
        smallPhotoPermits: Int = MAX_PHOTO_CONCURRENCY,
        largeFilePermits: Int = MAX_LARGE_VIDEO_CONCURRENCY,
        val largeThresholdBytes: Long = LARGE_FILE_THRESHOLD_BYTES
    ) {
        val smallPhotoSemaphore = Semaphore(smallPhotoPermits.coerceIn(1, 4))
        val largeFileSemaphore = Semaphore(largeFilePermits.coerceIn(1, 2))
        val deviceProxySemaphore = Semaphore(1)

        suspend fun <T> withOriginalLane(fileSizeBytes: Long, block: suspend () -> T): T {
            return if (fileSizeBytes >= largeThresholdBytes) {
                largeFileSemaphore.withPermit { block() }
            } else {
                smallPhotoSemaphore.withPermit { block() }
            }
        }
    }

    enum class UploadErrorAction {
        PAUSE_AND_BACKOFF,
        PERMANENT_FAILURE
    }

    data class UploadErrorDisposition(
        val action: UploadErrorAction,
        val backoffDelayMs: Long,
        val keepLocalOriginalUntouched: Boolean
    )

    /**
     * Classifies upload HTTP failures so `503 HOME_NODE_OFFLINE` and `507 STAGING_BUFFER_FULL`
     * pause the queue with exponential backoff and NEVER mark originals permanently failed or delete them.
     */
    fun classifyUploadError(
        statusCode: Int,
        errorCode: String? = null,
        attempt: Int = 0
    ): UploadErrorDisposition {
        val isPauseable = statusCode == 503 ||
            (statusCode == 507 && errorCode == "STAGING_BUFFER_FULL")
        if (isPauseable) {
            val schedule = longArrayOf(5_000L, 15_000L, 45_000L, 120_000L, 300_000L)
            val delayMs = schedule[attempt.coerceIn(0, schedule.lastIndex)]
            return UploadErrorDisposition(
                action = UploadErrorAction.PAUSE_AND_BACKOFF,
                backoffDelayMs = delayMs,
                keepLocalOriginalUntouched = true
            )
        }
        return UploadErrorDisposition(
            action = UploadErrorAction.PERMANENT_FAILURE,
            backoffDelayMs = 0L,
            keepLocalOriginalUntouched = true
        )
    }

    private val deferredProxyScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val deferredProxySemaphore = Semaphore(1)

    fun enqueueDeferredDeviceProxyUpload(
        context: Context,
        masterHash: String,
        sourceProxyFile: File,
        mimeType: String,
        filename: String,
        apiClient: PhotoHubApiClient
    ) {
        val ext = sourceProxyFile.extension.ifBlank { "jpg" }
        val copyFile = File(context.cacheDir, "deferred_dp_${masterHash.take(12)}_${System.nanoTime()}.$ext")
        val copied = runCatching {
            sourceProxyFile.copyTo(copyFile, overwrite = true)
            true
        }.getOrDefault(false)
        if (!copied) return

        deferredProxyScope.launch {
            deferredProxySemaphore.withPermit {
                try {
                    runCatching {
                        apiClient.uploadDeviceProxy(
                            masterHash = masterHash,
                            file = copyFile,
                            mimeType = mimeType,
                            filename = filename
                        )
                    }
                } finally {
                    copyFile.delete()
                }
            }
        }
    }

    fun recommendedLargeVideoPermits(candidates: List<PhotoCandidate>): Int {
        val hasVeryLargeVideo = candidates.any { it.estimatedBytes > 250L * 1024L * 1024L }
        return if (hasVeryLargeVideo) 1 else MAX_LARGE_VIDEO_CONCURRENCY
    }

    /**
     * Batch pre-checks queued items against `POST /api/check` in chunks of 100 hashes
     * (streaming SHA-256 via InputStream with zero full-file RAM buffering) so workers
     * avoid firing 1 HTTP pre-check per file.
     */
    suspend fun precheckBatchResponses(
        context: Context,
        candidates: List<PhotoCandidate>,
        apiClient: PhotoHubApiClient
    ): Map<String, CheckResponse> {
        if (candidates.isEmpty()) return emptyMap()
        val hashes = ArrayList<String>(candidates.size)
        val seen = HashSet<String>(candidates.size)
        val resolver = context.contentResolver

        for (cand in candidates) {
            val known = cand.masterHash?.trim()?.lowercase(Locale.US)
            if (known != null && known.length >= 16) {
                if (seen.add(known)) hashes.add(known)
                continue
            }
            if (cand.isVideo || cand.estimatedBytes <= 0L || cand.estimatedBytes > PRECHECK_MAX_IMAGE_BYTES) {
                continue
            }
            val sha = runCatching {
                val uri = android.net.Uri.parse(cand.id)
                resolver.openInputStream(uri)?.use { stream ->
                    ProxyGenerator.computeStreamSha256(stream)
                }
            }.getOrNull()?.lowercase(Locale.US)
            if (sha != null && seen.add(sha)) {
                hashes.add(sha)
            }
        }

        if (hashes.isEmpty()) return emptyMap()
        return runCatching { apiClient.checkHashesBatch(hashes, PhotoHubApiClient.DEFAULT_CHECK_BATCH_SIZE) }
            .getOrDefault(emptyMap())
    }

    /**
     * Backward-compatible existing hash set built on top of `precheckBatchResponses` (`POST /api/check`).
     */
    suspend fun precheckExistingHashes(
        context: Context,
        candidates: List<PhotoCandidate>,
        apiClient: PhotoHubApiClient
    ): Set<String> {
        val batch = precheckBatchResponses(context, candidates, apiClient)
        return batch.entries
            .filter { (_, resp) -> resp.exists && resp.safeToDeleteLocal }
            .map { it.key.lowercase(Locale.US) }
            .toSet()
    }

    /**
     * Pre-compression verification gate for restored originals:
     * Reuses the stored `serverHash` against `/api/check` (no re-upload), and blocks safely
     * if the item is missing on server or `safeToDeleteLocal == false` (still draining from VPS buffer).
     */
    sealed class RestoredVerifyResult {
        data class Ready(val serverHash: String, val skipDeviceProxyUpload: Boolean) : RestoredVerifyResult()
        data class Blocked(val reason: String) : RestoredVerifyResult()
    }

    fun verifyRestoredOriginalBeforeCompression(
        savedServerHash: String?,
        checkResponse: CheckResponse?
    ): RestoredVerifyResult {
        val normHash = savedServerHash?.trim()?.lowercase(Locale.US).orEmpty()
        if (normHash.isEmpty()) {
            return RestoredVerifyResult.Blocked("Original not yet synced to server — missing server hash.")
        }
        if (checkResponse == null || !checkResponse.exists) {
            return RestoredVerifyResult.Blocked("Original not yet synced to server — local original kept untouched.")
        }
        if (!checkResponse.safeToDeleteLocal) {
            return RestoredVerifyResult.Blocked("Original not yet synced to server (still draining from VPS buffer) — local original kept untouched.")
        }
        return RestoredVerifyResult.Ready(
            serverHash = normHash,
            skipDeviceProxyUpload = checkResponse.hasProxy
        )
    }

    /**
     * Maps raw compression / network / MediaStore exceptions to clear, user-readable reasons.
     */
    fun userFriendlyCompressionError(err: Throwable): String {
        if (err is com.photohub.compressor.network.ApiHttpException) {
            return when {
                err.isHomeNodeOffline || err.statusCode == 503 ->
                    "Home Server offline — local original kept untouched."
                err.isStagingBufferFull ->
                    "Original not yet synced to server (staging buffer busy)."
                err.statusCode == 401 ->
                    "Permission required — please sign in again."
                else -> err.message
            }
        }
        val msg = err.localizedMessage.orEmpty()
        return when {
            err is SecurityException || msg.contains("permission", ignoreCase = true) ->
                "Permission required — grant Photos & Videos access in Android Settings."
            msg.contains("Original not yet synced", ignoreCase = true) ||
                msg.contains("Home Server offline", ignoreCase = true) ||
                msg.contains("Already a proxy", ignoreCase = true) ||
                msg.contains("Format unsupported", ignoreCase = true) ||
                msg.contains("Waiting for MediaStore", ignoreCase = true) -> msg
            msg.contains("decode", ignoreCase = true) || msg.contains("downsample", ignoreCase = true) ->
                "Format unsupported — could not decode original image."
            msg.contains("MediaStore", ignoreCase = true) || msg.contains("openInputStream", ignoreCase = true) ->
                "Waiting for MediaStore — try again in a moment."
            msg.isNotBlank() -> msg
            else -> "Format unsupported or file unreadable."
        }
    }

    suspend fun backupAndProxyAsset(
        context: Context,
        candidate: PhotoCandidate,
        mediaService: MediaLibraryService,
        apiClient: PhotoHubApiClient,
        tracker: LocalProxyTracker,
        format: ProxyFormat,
        maxPixelSize: Int,
        quality: Float,
        uploadMode: UploadMode,
        keepLocalProxy: Boolean,
        normalizedBaseUrl: String?,
        cacheScopeKey: String,
        videoSemaphore: Semaphore,
        gallerySaveSemaphore: Semaphore,
        largeUploadSemaphore: Semaphore? = null,
        knownExistingHashes: Set<String> = emptySet(),
        knownCheckResponses: Map<String, CheckResponse> = emptyMap(),
        allowRestoredOriginal: Boolean = false,
        commitGate: OrderedCommitGate? = null,
        commitIndex: Int? = null,
        onStageChange: (PhotoCompressionState) -> Unit
    ): BackupPipelineResult {
        var didCompleteCommitTurn = false
        suspend fun releaseCommitTurnIfNeeded() {
            if (!didCompleteCommitTurn && commitGate != null && commitIndex != null) {
                didCompleteCommitTurn = true
                commitGate.completeTurn(commitIndex)
            }
        }
        try {
            return backupAndProxyAssetInternal(
                context = context,
                candidate = candidate,
                mediaService = mediaService,
                apiClient = apiClient,
                tracker = tracker,
                format = format,
                maxPixelSize = maxPixelSize,
                quality = quality,
                uploadMode = uploadMode,
                keepLocalProxy = keepLocalProxy,
                normalizedBaseUrl = normalizedBaseUrl,
                cacheScopeKey = cacheScopeKey,
                videoSemaphore = videoSemaphore,
                gallerySaveSemaphore = gallerySaveSemaphore,
                largeUploadSemaphore = largeUploadSemaphore,
                knownExistingHashes = knownExistingHashes,
                knownCheckResponses = knownCheckResponses,
                allowRestoredOriginal = allowRestoredOriginal,
                commitGate = commitGate,
                commitIndex = commitIndex,
                markCommitTurnCompleted = { didCompleteCommitTurn = true },
                onStageChange = onStageChange
            )
        } finally {
            releaseCommitTurnIfNeeded()
        }
    }

    private suspend fun backupAndProxyAssetInternal(
        context: Context,
        candidate: PhotoCandidate,
        mediaService: MediaLibraryService,
        apiClient: PhotoHubApiClient,
        tracker: LocalProxyTracker,
        format: ProxyFormat,
        maxPixelSize: Int,
        quality: Float,
        uploadMode: UploadMode,
        keepLocalProxy: Boolean,
        normalizedBaseUrl: String?,
        cacheScopeKey: String,
        videoSemaphore: Semaphore,
        gallerySaveSemaphore: Semaphore,
        largeUploadSemaphore: Semaphore?,
        knownExistingHashes: Set<String>,
        knownCheckResponses: Map<String, CheckResponse>,
        allowRestoredOriginal: Boolean,
        commitGate: OrderedCommitGate?,
        commitIndex: Int?,
        markCommitTurnCompleted: () -> Unit,
        onStageChange: (PhotoCompressionState) -> Unit
    ): BackupPipelineResult {
        val prefixFromName = ProxyGenerator.extractMasterHashPrefix(candidate.filename)
        if (prefixFromName != null) {
            tracker.markAsProxy(
                assetId = candidate.id,
                proxySha256 = "",
                masterHash = null,
                originalName = candidate.filename
            )
            return BackupPipelineResult.SkippedExistingProxy(null)
        }
        if (tracker.isInFlightSuppressed(candidate.id)) {
            return BackupPipelineResult.SkippedProtectedOriginal(null)
        }
        val isTrackedRestoredOriginal = candidate.isRestoredOriginal || tracker.isRestoredOriginal(candidate.id)
        if (isTrackedRestoredOriginal && !allowRestoredOriginal) {
            return BackupPipelineResult.SkippedProtectedOriginal(tracker.restoredMasterHash(candidate.id))
        }
        val savedRestoredServerHash = if (isTrackedRestoredOriginal) {
            (candidate.masterHash ?: tracker.restoredMasterHash(candidate.id))
                ?.trim()
                ?.lowercase(Locale.US)
                ?.takeIf { it.isNotEmpty() }
        } else {
            null
        }

        val master = mediaService.exportOriginalMaster(candidate)
        var masterDeleted = false
        try {
            val embeddedHash = ProxyGenerator.extractEmbeddedProxyMasterHash(master.file, candidate.isVideo)
            if (embeddedHash != null) {
                tracker.markAsProxy(
                    assetId = candidate.id,
                    proxySha256 = master.sha256,
                    masterHash = embeddedHash,
                    originalName = master.filename
                )
                return BackupPipelineResult.SkippedExistingProxy(embeddedHash)
            }

            val normalizedMasterSha = savedRestoredServerHash ?: master.sha256.lowercase(Locale.US)
            if (!keepLocalProxy && !isTrackedRestoredOriginal && (normalizedMasterSha in knownExistingHashes || tracker.isKnownSyncedServerHash(normalizedMasterSha))) {
                tracker.markUploadedOriginal(candidate.id, master.sha256)
                tracker.markMasterHandledForPhotos(master.sha256)
                return BackupPipelineResult.BackedUp(
                    BackupPipelineOutcome(
                        masterSha256 = master.sha256,
                        masterBytes = master.sizeBytes,
                        proxyBytes = 0L,
                        savedBytes = master.sizeBytes,
                        filename = master.filename
                    )
                )
            }

            val check = knownCheckResponses[normalizedMasterSha] ?: apiClient.checkHash(normalizedMasterSha)
            if (check.isProxy) {
                tracker.markAsProxy(
                    assetId = candidate.id,
                    proxySha256 = master.sha256,
                    masterHash = check.masterHash,
                    originalName = master.filename
                )
                return BackupPipelineResult.SkippedExistingProxy(check.masterHash)
            }

            val resolvedMasterHash = savedRestoredServerHash ?: (check.masterHash ?: master.sha256)
            if (!AssetUploadCoordinator.tryClaimMasterHash(resolvedMasterHash)) {
                return BackupPipelineResult.SkippedInFlight
            }

            try {
                if (check.exists && !check.keepOriginalOnDevice && !check.isProtectedOriginal && !tracker.isPendingProtectionSync(resolvedMasterHash)) {
                    tracker.clearRestoredProtection(resolvedMasterHash)
                }
                val isProtected = check.keepOriginalOnDevice ||
                    check.isProtectedOriginal ||
                    tracker.isRestoredMasterHash(master.sha256) ||
                    tracker.isRestoredMasterHash(resolvedMasterHash)
                if (isProtected && !allowRestoredOriginal) {
                    tracker.markRestoredOriginal(candidate.id, resolvedMasterHash)
                    return BackupPipelineResult.SkippedProtectedOriginal(resolvedMasterHash)
                }

                // When intentionally re-compressing a restored original, trust the stored `serverHash`
                // and verify server durability without re-uploading bytes.
                var skipDeviceProxyPush = false
                if (isTrackedRestoredOriginal && allowRestoredOriginal) {
                    when (val verify = verifyRestoredOriginalBeforeCompression(savedRestoredServerHash ?: resolvedMasterHash, check)) {
                        is RestoredVerifyResult.Blocked -> throw java.io.IOException(verify.reason)
                        is RestoredVerifyResult.Ready -> {
                            skipDeviceProxyPush = verify.skipDeviceProxyUpload
                        }
                    }
                } else {
                    tracker.markUploadedOriginal(candidate.id, resolvedMasterHash)
                }

                val precheckedExists = normalizedMasterSha in knownExistingHashes
                val needsUpload = !isTrackedRestoredOriginal &&
                    !precheckedExists &&
                    !(check.exists && check.isMaster && check.canReplaceWithProxy)
                val serverHasProxy = check.hasProxy
                val localProxyPresent = tracker.liveProxyAssetId(resolvedMasterHash) != null ||
                    tracker.isMasterHandledForPhotos(resolvedMasterHash)

                if (!needsUpload && serverHasProxy && (!keepLocalProxy || localProxyPresent)) {
                    val knownProxyBytes = check.proxySize ?: 0L
                    val savedBytes = if (keepLocalProxy) (master.sizeBytes - knownProxyBytes).coerceAtLeast(0L) else master.sizeBytes
                    return BackupPipelineResult.BackedUp(
                        BackupPipelineOutcome(
                            masterSha256 = master.sha256,
                            masterBytes = master.sizeBytes,
                            proxyBytes = knownProxyBytes,
                            savedBytes = savedBytes,
                            filename = master.filename
                        )
                    )
                }

                val gpsPair: Pair<Double, Double>? = if (!candidate.isVideo) {
                    runCatching {
                        val latLng = androidx.exifinterface.media.ExifInterface(master.file).latLong
                        if (latLng != null && latLng.size == 2) {
                            val lat = latLng[0]
                            val lng = latLng[1]
                            if (lat.isFinite() && lng.isFinite() &&
                                lat in -90.0..90.0 && lng in -180.0..180.0 &&
                                !(lat == 0.0 && lng == 0.0)
                            ) {
                                Pair(lat, lng)
                            } else null
                        } else null
                    }.getOrNull()
                } else null
                val gpsLat = gpsPair?.first
                val gpsLng = gpsPair?.second

                val motionDetect = if (!candidate.isVideo) {
                    com.photohub.compressor.sync.MotionPhotoDetector.detectFromFile(master.file)
                } else {
                    com.photohub.compressor.sync.MotionPhotoDetection(false, null)
                }

                if (needsUpload) {
                    val isLargeUpload = master.sizeBytes > LARGE_FILE_THRESHOLD_BYTES
                    val performUpload: suspend () -> Unit = {
                        onStageChange(PhotoCompressionState.Uploading(0.0))
                        val progressHandler: (Double) -> Unit = { p ->
                            onStageChange(PhotoCompressionState.Uploading(p))
                        }
                        when (uploadMode) {
                            UploadMode.DIRECT_VPS -> apiClient.uploadMasterDirect(
                                file = master.file,
                                filename = master.filename,
                                mimeType = master.mimeType,
                                createdAtMs = candidate.creationDateMs,
                                expectedSha256 = master.sha256,
                                gpsLat = gpsLat,
                                gpsLng = gpsLng,
                                isMotionPhoto = motionDetect.isMotionPhoto,
                                motionPhotoFormat = motionDetect.motionPhotoFormat,
                                onProgress = progressHandler
                            )
                            UploadMode.S3_PRESIGNED -> if (isLargeUpload) {
                                try {
                                    apiClient.uploadMasterMultipartS3(
                                        file = master.file,
                                        filename = master.filename,
                                        mimeType = master.mimeType,
                                        createdAtMs = candidate.creationDateMs,
                                        expectedSha256 = master.sha256,
                                        gpsLat = gpsLat,
                                        gpsLng = gpsLng,
                                        isMotionPhoto = motionDetect.isMotionPhoto,
                                        motionPhotoFormat = motionDetect.motionPhotoFormat,
                                        onProgress = progressHandler
                                    )
                                } catch (httpErr: com.photohub.compressor.network.ApiHttpException) {
                                    when (httpErr.statusCode) {
                                        404 -> apiClient.uploadMasterPresigned(
                                            file = master.file,
                                            filename = master.filename,
                                            mimeType = master.mimeType,
                                            createdAtMs = candidate.creationDateMs,
                                            expectedSha256 = master.sha256,
                                            gpsLat = gpsLat,
                                            gpsLng = gpsLng,
                                            isMotionPhoto = motionDetect.isMotionPhoto,
                                            motionPhotoFormat = motionDetect.motionPhotoFormat,
                                            onProgress = progressHandler
                                        )
                                        501 -> apiClient.uploadMasterDirect(
                                            file = master.file,
                                            filename = master.filename,
                                            mimeType = master.mimeType,
                                            createdAtMs = candidate.creationDateMs,
                                            expectedSha256 = master.sha256,
                                            gpsLat = gpsLat,
                                            gpsLng = gpsLng,
                                            isMotionPhoto = motionDetect.isMotionPhoto,
                                            motionPhotoFormat = motionDetect.motionPhotoFormat,
                                            onProgress = progressHandler
                                        )
                                        else -> throw httpErr
                                    }
                                }
                            } else {
                                try {
                                    apiClient.uploadMasterPresigned(
                                        file = master.file,
                                        filename = master.filename,
                                        mimeType = master.mimeType,
                                        createdAtMs = candidate.creationDateMs,
                                        expectedSha256 = master.sha256,
                                        gpsLat = gpsLat,
                                        gpsLng = gpsLng,
                                        isMotionPhoto = motionDetect.isMotionPhoto,
                                        motionPhotoFormat = motionDetect.motionPhotoFormat,
                                        onProgress = progressHandler
                                    )
                                } catch (httpErr: com.photohub.compressor.network.ApiHttpException) {
                                    if (httpErr.statusCode == 501) {
                                        apiClient.uploadMasterDirect(
                                            file = master.file,
                                            filename = master.filename,
                                            mimeType = master.mimeType,
                                            createdAtMs = candidate.creationDateMs,
                                            expectedSha256 = master.sha256,
                                            gpsLat = gpsLat,
                                            gpsLng = gpsLng,
                                            isMotionPhoto = motionDetect.isMotionPhoto,
                                            motionPhotoFormat = motionDetect.motionPhotoFormat,
                                            onProgress = progressHandler
                                        )
                                    } else {
                                        throw httpErr
                                    }
                                }
                            }
                        }
                    }

                    if (isLargeUpload && largeUploadSemaphore != null) {
                        largeUploadSemaphore.withPermit { performUpload() }
                    } else {
                        performUpload()
                    }
                }

                onStageChange(PhotoCompressionState.CreatingProxy)
                val effectiveMasterHash = resolvedMasterHash
                val proxy: GeneratedProxy
                val previewFileForServer: File?
                val previewFmtForServer: String
                val videoProxyFileForServer: File?

                if (candidate.isVideo) {
                    proxy = videoSemaphore.withPermit {
                        ProxyGenerator.createVideoProxy(
                            context = context,
                            masterFile = master.file,
                            maxPixelSize = maxPixelSize,
                            quality = quality,
                            masterHash = effectiveMasterHash
                        )
                    }
                    previewFileForServer = proxy.posterFile
                    previewFmtForServer = "jpeg"
                    videoProxyFileForServer = proxy.file
                } else {
                    proxy = ProxyGenerator.createImageProxy(
                        context = context,
                        masterFile = master.file,
                        format = format,
                        maxPixelSize = maxPixelSize,
                        quality = quality,
                        masterHash = effectiveMasterHash
                    )
                    previewFileForServer = proxy.file
                    previewFmtForServer = "jpeg"
                    videoProxyFileForServer = null
                }

                master.file.delete()
                masterDeleted = true

                try {
                    runCatching {
                        apiClient.registerProxy(
                            masterHash = effectiveMasterHash,
                            proxyHash = proxy.sha256,
                            assetId = candidate.id,
                            proxyFile = previewFileForServer,
                            proxyFormat = previewFmtForServer,
                            videoProxyFile = videoProxyFileForServer
                        )
                    }

                    // Defer `.device-proxies/` mirror upload onto a lower-priority single-slot background lane
                    // (skipping redundant re-push if server already holds a proxy for this restored original).
                    val deviceProxyMime = if (candidate.isVideo) {
                        "video/mp4"
                    } else {
                        when (proxy.file.extension.lowercase(Locale.US)) {
                            "heic" -> "image/heic"
                            "heif" -> "image/heif"
                            "png" -> "image/png"
                            "webp" -> "image/webp"
                            else -> "image/jpeg"
                        }
                    }
                    if (!skipDeviceProxyPush) {
                        enqueueDeferredDeviceProxyUpload(
                            context = context,
                            masterHash = effectiveMasterHash,
                            sourceProxyFile = proxy.file,
                            mimeType = deviceProxyMime,
                            filename = proxy.file.name,
                            apiClient = apiClient
                        )
                    }
                    val didUploadDeviceProxy = skipDeviceProxyPush

                    val store = LocalProxyStore.getInstance(context)
                    if (previewFileForServer != null) store.copyPreviewFile(previewFileForServer, effectiveMasterHash)
                    if (candidate.isVideo) store.copyVideoProxy(proxy.file, effectiveMasterHash)

                    val nowIso = DateTimeFormatter.ISO_INSTANT.format(Instant.now())
                    val photoIso = candidate.creationDateMs?.let {
                        DateTimeFormatter.ISO_INSTANT.format(Instant.ofEpochMilli(it))
                    } ?: nowIso
                    val posterBytes = previewFileForServer?.takeIf { it.exists() }?.length()

                    com.photohub.compressor.sync.LocalProxySyncManager.getInstance(context).ingestConfirmedUpload(
                        photo = ServerPhoto(
                            hash = effectiveMasterHash,
                            originalName = master.filename,
                            size = master.sizeBytes,
                            photoDate = photoIso,
                            takenAt = photoIso,
                            uploadedAt = nowIso,
                            savedPath = check.savedPath ?: master.filename,
                            hasProxy = true,
                            hasPreview = previewFileForServer != null,
                            proxyHash = proxy.sha256,
                            proxySize = if (candidate.isVideo) posterBytes else proxy.sizeBytes,
                            hasVideoProxy = candidate.isVideo,
                            videoProxySize = if (candidate.isVideo) proxy.sizeBytes else null,
                            keepOriginalOnDevice = false,
                            gpsLat = gpsLat,
                            gpsLng = gpsLng,
                            hasDeviceProxy = didUploadDeviceProxy,
                            deviceProxySize = if (didUploadDeviceProxy) proxy.sizeBytes else null,
                            deviceProxyMime = if (didUploadDeviceProxy) deviceProxyMime else null,
                            isMotionPhoto = motionDetect.isMotionPhoto,
                            motionPhotoFormat = motionDetect.motionPhotoFormat
                        ),
                        baseUrl = normalizedBaseUrl,
                        scopeKey = cacheScopeKey
                    )

                    val savedBytes = if (keepLocalProxy) {
                        (master.sizeBytes - proxy.sizeBytes).coerceAtLeast(0L)
                    } else {
                        master.sizeBytes
                    }

                    if (keepLocalProxy) {
                        val existingPrefix = ProxyGenerator.proxyPrefixTag(effectiveMasterHash)
                        onStageChange(PhotoCompressionState.ReplacingInPhotos)
                        if (commitGate != null && commitIndex != null) {
                            val canCommit = commitGate.waitForTurn(commitIndex)
                            if (!canCommit) {
                                throw CancellationException("Ordered gallery commit cancelled")
                            }
                        }
                        try {
                            gallerySaveSemaphore.withPermit {
                                val alreadyHasProxyInGallery = tracker.liveProxyAssetId(effectiveMasterHash) != null ||
                                    mediaService.scanExistingProxyPrefixesInGallery()[existingPrefix] != null
                                if (alreadyHasProxyInGallery) {
                                    tracker.markMasterHandledForPhotos(effectiveMasterHash)
                                } else {
                                    val newAssetId = mediaService.saveCompressedProxyToGallery(
                                        originalCandidate = candidate,
                                        proxyFile = proxy.file,
                                        masterHash = effectiveMasterHash,
                                        beforePublishPending = { pendingUri ->
                                            if (pendingUri != candidate.id) {
                                                tracker.markAsProxy(
                                                    assetId = pendingUri,
                                                    proxySha256 = proxy.sha256,
                                                    masterHash = effectiveMasterHash,
                                                    originalName = master.filename,
                                                    masterSizeBytes = master.sizeBytes,
                                                    localProxySizeBytes = proxy.sizeBytes
                                                )
                                            }
                                        }
                                    )
                                    if (newAssetId != candidate.id) {
                                        tracker.markAsProxy(
                                            assetId = newAssetId,
                                            proxySha256 = proxy.sha256,
                                            masterHash = effectiveMasterHash,
                                            originalName = master.filename,
                                            masterSizeBytes = master.sizeBytes,
                                            localProxySizeBytes = proxy.sizeBytes
                                        )
                                    }
                                }
                            }
                        } finally {
                            if (commitGate != null && commitIndex != null) {
                                markCommitTurnCompleted()
                                commitGate.completeTurn(commitIndex)
                            }
                        }
                    } else {
                        tracker.markMasterHandledForPhotos(master.sha256)
                    }

                    return BackupPipelineResult.BackedUp(
                        BackupPipelineOutcome(
                            masterSha256 = master.sha256,
                            masterBytes = master.sizeBytes,
                            proxyBytes = proxy.sizeBytes,
                            savedBytes = savedBytes,
                            filename = master.filename
                        )
                    )
                } finally {
                    ProxyGenerator.cleanupTempFile(proxy.file)
                    ProxyGenerator.cleanupTempFile(proxy.posterFile)
                }
            } finally {
                AssetUploadCoordinator.releaseMasterHash(resolvedMasterHash)
            }
        } finally {
            if (!masterDeleted) {
                runCatching { master.file.delete() }
            }
        }
    }
}
