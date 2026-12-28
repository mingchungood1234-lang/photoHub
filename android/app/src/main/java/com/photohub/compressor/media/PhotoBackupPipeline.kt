package com.photohub.compressor.media

import android.content.Context
import com.photohub.compressor.background.AssetUploadCoordinator
import com.photohub.compressor.data.*
import com.photohub.compressor.network.PhotoHubApiClient
import com.photohub.compressor.sync.LocalProxyStore
import com.photohub.compressor.sync.LocalProxyTracker
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.NonCancellable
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

    const val MAX_PHOTO_CONCURRENCY = 3
    const val MAX_LARGE_VIDEO_CONCURRENCY = 2
    const val LARGE_FILE_THRESHOLD_BYTES = PhotoHubApiClient.S3_MULTIPART_THRESHOLD_BYTES
    private const val PRECHECK_MAX_IMAGE_BYTES = 16L * 1024L * 1024L

    fun recommendedLargeVideoPermits(candidates: List<PhotoCandidate>): Int {
        val hasVeryLargeVideo = candidates.any { it.isVideo && it.estimatedBytes > 250L * 1024L * 1024L }
        return if (hasVeryLargeVideo) 1 else MAX_LARGE_VIDEO_CONCURRENCY
    }

    /**
     * Batch pre-checks queued items against `POST /api/upload/check-hashes` in chunks of 100
     * (streaming SHA-256 via InputStream with zero full-file RAM buffering) so already-backed-up
     * items skip uploading immediately.
     */
    suspend fun precheckExistingHashes(
        context: Context,
        candidates: List<PhotoCandidate>,
        apiClient: PhotoHubApiClient
    ): Set<String> {
        if (candidates.isEmpty()) return emptySet()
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

        if (hashes.isEmpty()) return emptySet()
        return runCatching { apiClient.checkExistingHashes(hashes) }.getOrDefault(emptySet())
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
        if (tracker.isInFlightSuppressed(candidate.id) || tracker.isRestoredOriginal(candidate.id)) {
            return BackupPipelineResult.SkippedProtectedOriginal(null)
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

            val normalizedMasterSha = master.sha256.lowercase(Locale.US)
            if (!keepLocalProxy && (normalizedMasterSha in knownExistingHashes || tracker.isKnownSyncedServerHash(normalizedMasterSha))) {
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

            val check = apiClient.checkHash(master.sha256)
            if (check.isProxy) {
                tracker.markAsProxy(
                    assetId = candidate.id,
                    proxySha256 = master.sha256,
                    masterHash = check.masterHash,
                    originalName = master.filename
                )
                return BackupPipelineResult.SkippedExistingProxy(check.masterHash)
            }

            val resolvedMasterHash = check.masterHash ?: master.sha256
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
                if (isProtected) {
                    tracker.markRestoredOriginal(candidate.id, resolvedMasterHash)
                    return BackupPipelineResult.SkippedProtectedOriginal(resolvedMasterHash)
                }

                tracker.markUploadedOriginal(candidate.id, resolvedMasterHash)

                val precheckedExists = normalizedMasterSha in knownExistingHashes
                val needsUpload = !precheckedExists && !(check.exists && check.isMaster && check.canReplaceWithProxy)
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
                            masterHash = master.sha256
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
                        masterHash = master.sha256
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
                            masterHash = master.sha256,
                            proxyHash = proxy.sha256,
                            assetId = candidate.id,
                            proxyFile = previewFileForServer,
                            proxyFormat = previewFmtForServer,
                            videoProxyFile = videoProxyFileForServer
                        )
                    }

                    // Best-effort push of the local compressed proxy to the Device-Proxy Mirror
                    // (`PUT /api/photo/<hash>/device-proxy`) without failing the original backup if offline/503.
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
                    val didUploadDeviceProxy = runCatching {
                        apiClient.uploadDeviceProxy(
                            masterHash = master.sha256,
                            file = proxy.file,
                            mimeType = deviceProxyMime,
                            filename = proxy.file.name
                        )
                    }.getOrDefault(false)

                    val store = LocalProxyStore.getInstance(context)
                    if (previewFileForServer != null) store.copyPreviewFile(previewFileForServer, master.sha256)
                    if (candidate.isVideo) store.copyVideoProxy(proxy.file, master.sha256)

                    val nowIso = DateTimeFormatter.ISO_INSTANT.format(Instant.now())
                    val photoIso = candidate.creationDateMs?.let {
                        DateTimeFormatter.ISO_INSTANT.format(Instant.ofEpochMilli(it))
                    } ?: nowIso
                    val posterBytes = previewFileForServer?.takeIf { it.exists() }?.length()

                    com.photohub.compressor.sync.LocalProxySyncManager.getInstance(context).ingestConfirmedUpload(
                        photo = ServerPhoto(
                            hash = master.sha256,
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
                        val existingPrefix = ProxyGenerator.proxyPrefixTag(master.sha256)
                        onStageChange(PhotoCompressionState.ReplacingInPhotos)
                        if (commitGate != null && commitIndex != null) {
                            val canCommit = commitGate.waitForTurn(commitIndex)
                            if (!canCommit) {
                                throw CancellationException("Ordered gallery commit cancelled")
                            }
                        }
                        try {
                            gallerySaveSemaphore.withPermit {
                                val alreadyHasProxyInGallery = tracker.liveProxyAssetId(master.sha256) != null ||
                                    mediaService.scanExistingProxyPrefixesInGallery()[existingPrefix] != null
                                if (alreadyHasProxyInGallery) {
                                    tracker.markMasterHandledForPhotos(master.sha256)
                                } else {
                                    val newAssetId = mediaService.saveCompressedProxyToGallery(
                                        originalCandidate = candidate,
                                        proxyFile = proxy.file,
                                        masterHash = master.sha256
                                    )
                                    if (newAssetId != candidate.id) {
                                        tracker.markAsProxy(
                                            assetId = newAssetId,
                                            proxySha256 = proxy.sha256,
                                            masterHash = master.sha256,
                                            originalName = master.filename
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
