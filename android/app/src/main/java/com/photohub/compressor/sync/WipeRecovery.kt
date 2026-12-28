package com.photohub.compressor.sync

import com.photohub.compressor.data.ServerPhoto
import com.photohub.compressor.network.ApiHttpException
import com.photohub.compressor.network.DeviceProxyDownloadResult
import kotlinx.coroutines.delay
import java.io.File
import java.util.Locale

data class WipeRecoveryDiff(
    val missingItems: List<ServerPhoto>,
    val alreadyOnPhoneCount: Int
)

data class WipeRecoveryProgress(
    val processed: Int,
    val total: Int,
    val phase: String,
    val restoredCount: Int,
    val skippedPendingCount: Int,
    val failedCount: Int
)

data class WipeRecoverySummary(
    val restoredCount: Int,
    val alreadyOnPhoneCount: Int,
    val skippedPendingCount: Int,
    val failedCount: Int,
    val pausedOffline: Boolean,
    val pauseMessage: String?,
    val completedHashes: Set<String>
)

data class RestoredProxyRecord(
    val serverHash: String,
    val mediaStoreUri: String,
    val proxySha256: String,
    val isGeneratedProxy: Boolean
)

data class RestoredOriginalRecord(
    val serverHash: String,
    val mediaStoreUri: String,
    val alreadyBackedUp: Boolean = true,
    val isGeneratedProxy: Boolean = false
)

data class MotionPhotoDetection(
    val isMotionPhoto: Boolean,
    val motionPhotoFormat: String?
)

/**
 * Lightweight, dependency-free XMP header scanner for Android Motion Photos (v1 GCamera:MicroVideo
 * and v2 Camera:MotionPhoto / Item:Semantic). Scans at most the first 256 KB without bitmap decoding.
 */
object MotionPhotoDetector {
    private const val MAX_SCAN_BYTES = 256 * 1024
    private val v2Regex = Regex(
        """(?:Camera:MotionPhoto\s*=\s*["']1["']|<Camera:MotionPhoto>\s*1\s*</Camera:MotionPhoto>|Item:Semantic\s*=\s*["']MotionPhoto["'])""",
        RegexOption.IGNORE_CASE
    )
    private val v1Regex = Regex(
        """(?:GCamera:MicroVideo\s*=\s*["']1["']|<GCamera:MicroVideo>\s*1\s*</GCamera:MicroVideo>|MicroVideoOffset\s*=\s*["']\d+["']|<GCamera:MicroVideoOffset>\s*\d+\s*</GCamera:MicroVideoOffset>)""",
        RegexOption.IGNORE_CASE
    )

    fun detectFromBytes(bytes: ByteArray, length: Int = bytes.size): MotionPhotoDetection {
        val scanLen = length.coerceAtMost(bytes.size).coerceAtMost(MAX_SCAN_BYTES)
        if (scanLen < 32) return MotionPhotoDetection(false, null)
        val text = String(bytes, 0, scanLen, Charsets.ISO_8859_1)
        if (v2Regex.containsMatchIn(text)) {
            return MotionPhotoDetection(true, "motion_photo_xmp")
        }
        if (v1Regex.containsMatchIn(text)) {
            return MotionPhotoDetection(true, "gcamera_microvideo")
        }
        return MotionPhotoDetection(false, null)
    }

    fun detectFromFile(file: File): MotionPhotoDetection {
        if (!file.exists() || !file.isFile) return MotionPhotoDetection(false, null)
        return runCatching {
            val len = file.length().coerceAtMost(MAX_SCAN_BYTES.toLong()).toInt()
            if (len < 32) return MotionPhotoDetection(false, null)
            val buf = ByteArray(len)
            val read = file.inputStream().use { input ->
                var total = 0
                while (total < len) {
                    val n = input.read(buf, total, len - total)
                    if (n <= 0) break
                    total += n
                }
                total
            }
            detectFromBytes(buf, read)
        }.getOrDefault(MotionPhotoDetection(false, null))
    }
}

/**
 * Pure wipe-recovery diff planner and sequential restore loop (unit-testable on JVM without Android framework).
 */
object WipeRecoveryPlanner {

    fun computeMissingItems(
        serverPhotos: List<ServerPhoto>,
        trackedByMaster: Map<String, List<String>>,
        isUriLive: (String) -> Boolean
    ): WipeRecoveryDiff {
        val activeServer = serverPhotos.filter { !it.isTrashed }
        val missing = mutableListOf<ServerPhoto>()
        var presentCount = 0

        for (photo in activeServer) {
            val norm = photo.hash.trim().lowercase(Locale.US)
            val uris = trackedByMaster[norm].orEmpty()
            val existsOnDevice = uris.any { uri -> uri.isNotBlank() && isUriLive(uri) }
            if (existsOnDevice) {
                presentCount += 1
            } else {
                missing.add(photo)
            }
        }

        // Oldest-first ordering keeps Gallery chronological order natural
        missing.sortWith(compareBy<ServerPhoto> { it.parsedCreationDateMs ?: Long.MAX_VALUE }.thenBy { it.hash })
        return WipeRecoveryDiff(missingItems = missing, alreadyOnPhoneCount = presentCount)
    }

    fun filterTargets(
        missingItems: List<ServerPhoto>,
        includeVideos: Boolean,
        completedHashes: Set<String>
    ): List<ServerPhoto> = missingItems.filter { item ->
        if (!includeVideos && item.isVideo) return@filter false
        !completedHashes.contains(item.hash.trim().lowercase(Locale.US))
    }

    fun estimateDownloadBytes(items: List<ServerPhoto>): Long {
        var total = 0L
        for (item in items) {
            val est = when {
                (item.deviceProxySize ?: 0L) > 0L -> item.deviceProxySize!!
                item.isVideo && (item.videoProxySize ?: 0L) > 0L -> item.videoProxySize!!
                (item.proxySize ?: 0L) > 0L -> item.proxySize!!
                item.isVideo -> 8_000_000L
                else -> 350_000L
            }
            total += est
        }
        return total
    }
}

object WipeRecoveryRunner {

    suspend fun run(
        items: List<ServerPhoto>,
        alreadyOnPhoneCount: Int,
        initialCompletedHashes: Set<String> = emptySet(),
        maxGeneratingPolls: Int = 6,
        pollDelayMs: (attempt: Int, retryAfterSec: Int) -> Long = { attempt, retrySec ->
            (retrySec + attempt).coerceIn(1, 10) * 1000L
        },
        isCancelled: () -> Boolean = { false },
        downloadDeviceProxy: suspend (ServerPhoto) -> DeviceProxyDownloadResult,
        validateFile: (File, Boolean) -> Boolean,
        computeSha256: (File) -> String,
        saveToMediaStore: suspend (ServerPhoto, File, String) -> String,
        markRestoredAsGeneratedProxy: (RestoredProxyRecord) -> Unit,
        onProgress: (WipeRecoveryProgress) -> Unit = {}
    ): WipeRecoverySummary {
        val completed = LinkedHashSet<String>(initialCompletedHashes.map { it.lowercase(Locale.US) })
        var processed = 0
        var restored = 0
        var skippedPending = 0
        var failed = 0
        val total = items.size

        for (item in items) {
            if (isCancelled()) break
            val normHash = item.hash.trim().lowercase(Locale.US)
            if (completed.contains(normHash)) continue

            onProgress(
                WipeRecoveryProgress(
                    processed = processed,
                    total = total,
                    phase = "Downloading proxy: ${item.originalName}",
                    restoredCount = restored,
                    skippedPendingCount = skippedPending,
                    failedCount = failed
                )
            )

            var tempFile: File? = null
            try {
                var downloadedFile: File? = null
                var downloadedMime = if (item.isVideo) "video/mp4" else "image/jpeg"

                for (attempt in 0 until maxGeneratingPolls) {
                    if (isCancelled()) break
                    when (val res = downloadDeviceProxy(item)) {
                        is DeviceProxyDownloadResult.Downloaded -> {
                            downloadedFile = res.file
                            downloadedMime = res.mimeType
                        }
                        is DeviceProxyDownloadResult.Generating -> {
                            onProgress(
                                WipeRecoveryProgress(
                                    processed = processed,
                                    total = total,
                                    phase = "Generating proxy for ${item.originalName} (${attempt + 1}/$maxGeneratingPolls)…",
                                    restoredCount = restored,
                                    skippedPendingCount = skippedPending,
                                    failedCount = failed
                                )
                            )
                            val waitMs = pollDelayMs(attempt, res.retryAfterSeconds)
                            if (waitMs > 0L) delay(waitMs)
                        }
                    }
                    if (downloadedFile != null) break
                }

                if (isCancelled()) break

                if (downloadedFile == null) {
                    skippedPending += 1
                    processed += 1
                    completed.add(normHash)
                    continue
                }
                tempFile = downloadedFile

                if (!validateFile(downloadedFile, item.isVideo)) {
                    failed += 1
                    processed += 1
                    continue
                }

                val proxySha = runCatching { computeSha256(downloadedFile) }.getOrDefault("")
                onProgress(
                    WipeRecoveryProgress(
                        processed = processed,
                        total = total,
                        phase = "Saving to Gallery: ${item.originalName}",
                        restoredCount = restored,
                        skippedPendingCount = skippedPending,
                        failedCount = failed
                    )
                )

                val savedUri = saveToMediaStore(item, downloadedFile, downloadedMime)
                if (savedUri.isNotBlank()) {
                    markRestoredAsGeneratedProxy(
                        RestoredProxyRecord(
                            serverHash = item.hash,
                            mediaStoreUri = savedUri,
                            proxySha256 = proxySha,
                            isGeneratedProxy = true
                        )
                    )
                }

                restored += 1
                processed += 1
                completed.add(normHash)
            } catch (httpErr: ApiHttpException) {
                if (httpErr.isHomeNodeOffline) {
                    return WipeRecoverySummary(
                        restoredCount = restored,
                        alreadyOnPhoneCount = alreadyOnPhoneCount,
                        skippedPendingCount = skippedPending,
                        failedCount = failed,
                        pausedOffline = true,
                        pauseMessage = httpErr.message.ifBlank {
                            "Home Storage Node is offline. Progress saved — tap Resume when back online."
                        },
                        completedHashes = completed
                    )
                }
                failed += 1
                processed += 1
            } catch (_: Exception) {
                failed += 1
                processed += 1
            } finally {
                tempFile?.delete()
            }
        }

        onProgress(
            WipeRecoveryProgress(
                processed = processed,
                total = total,
                phase = "Finished restoring missing proxies.",
                restoredCount = restored,
                skippedPendingCount = skippedPending,
                failedCount = failed
            )
        )

        return WipeRecoverySummary(
            restoredCount = restored,
            alreadyOnPhoneCount = alreadyOnPhoneCount,
            skippedPendingCount = skippedPending,
            failedCount = failed,
            pausedOffline = false,
            pauseMessage = null,
            completedHashes = completed
        )
    }
}

/**
 * Pure JVM-testable coordinator for restore race-window suppression, `IS_PENDING` -> persist -> publish
 * ordering, and fallback SHA-256 duplicate guarding (matches `LocalProxyTracker` + `MediaLibraryService`).
 */
class RestoreSuppressionRegistry {
    private val inFlightKeys = HashSet<String>()
    private val originByAssetId = HashMap<String, TrackedAssetOrigin>()
    private val hashByAssetId = HashMap<String, String>()
    private val assetIdsByHash = HashMap<String, MutableSet<String>>()

    private fun extractNumericId(uriOrId: String): String? {
        val clean = uriOrId.trim()
        if (clean.isEmpty()) return null
        if (clean.all { it.isDigit() }) return clean
        val last = clean.substringAfterLast('/')
        return last.takeIf { it.isNotEmpty() && it.all { ch -> ch.isDigit() } }
    }

    @Synchronized
    fun beginPendingRestore(uriOrId: String) {
        val clean = uriOrId.trim()
        if (clean.isEmpty()) return
        inFlightKeys.add(clean)
        extractNumericId(clean)?.let { inFlightKeys.add(it) }
    }

    @Synchronized
    fun persistTrackedAsset(uriOrId: String, serverHash: String, origin: TrackedAssetOrigin) {
        val cleanId = uriOrId.trim()
        val normHash = serverHash.trim().lowercase(Locale.US)
        if (cleanId.isNotEmpty()) {
            originByAssetId[cleanId] = origin
            if (normHash.isNotEmpty()) {
                hashByAssetId[cleanId] = normHash
                assetIdsByHash.getOrPut(normHash) { linkedSetOf() }.add(cleanId)
            }
        }
    }

    @Synchronized
    fun releasePendingRestore(uriOrId: String) {
        val clean = uriOrId.trim()
        if (clean.isEmpty()) return
        inFlightKeys.remove(clean)
        extractNumericId(clean)?.let { inFlightKeys.remove(it) }
    }

    @Synchronized
    fun isSuppressed(uriOrId: String): Boolean {
        val clean = uriOrId.trim()
        if (clean.isEmpty()) return false
        if (inFlightKeys.contains(clean)) return true
        val numId = extractNumericId(clean)
        return numId != null && inFlightKeys.contains(numId)
    }

    @Synchronized
    fun originOf(uriOrId: String): TrackedAssetOrigin? = originByAssetId[uriOrId.trim()]

    @Synchronized
    fun trackedAssetIdsForHash(serverHash: String): Set<String> =
        assetIdsByHash[serverHash.trim().lowercase(Locale.US)]?.toSet() ?: emptySet()

    @Synchronized
    fun shouldSkipUploadOrAutoCompress(uriOrId: String, skipBackedUpOriginals: Boolean = true): Boolean {
        if (isSuppressed(uriOrId)) return true
        return when (originOf(uriOrId)) {
            TrackedAssetOrigin.RESTORED_ORIGINAL,
            TrackedAssetOrigin.GENERATED_PROXY -> true
            TrackedAssetOrigin.BACKED_UP_ORIGINAL -> skipBackedUpOriginals
            null -> false
        }
    }

    /**
     * Executes the atomic Android MediaStore restore lifecycle:
     * `insertPending` (IS_PENDING=1) -> suppress -> `writeBytes` -> persist origin -> `publishPending` (IS_PENDING=0) -> release.
     */
    suspend fun executeMediaStoreRestore(
        serverHash: String,
        origin: TrackedAssetOrigin,
        insertPending: suspend () -> String,
        writeBytes: suspend (String) -> Unit,
        publishPending: suspend (String) -> Unit,
        deleteIncomplete: suspend (String) -> Unit = {}
    ): String {
        val uri = insertPending()
        beginPendingRestore(uri)
        try {
            writeBytes(uri)
            // Persist BEFORE flipping IS_PENDING = 0 so observers/workers never see an untracked file
            persistTrackedAsset(uri, serverHash, origin)
            publishPending(uri)
            return uri
        } catch (err: Exception) {
            deleteIncomplete(uri)
            throw err
        } finally {
            releasePendingRestore(uri)
        }
    }

    /**
     * Fallback SHA-256 guard for untracked candidates: checks synced server hash set / server check
     * before uploading; if already on server, records as `BACKED_UP_ORIGINAL` and skips uploading.
     */
    suspend fun evaluateCandidateBeforeUpload(
        uriOrId: String,
        computeSha256: suspend () -> String,
        existsOnServer: suspend (String) -> Boolean,
        performUpload: suspend (String) -> Unit
    ): Boolean {
        if (shouldSkipUploadOrAutoCompress(uriOrId, skipBackedUpOriginals = true)) {
            return false
        }
        val sha = computeSha256().trim().lowercase(Locale.US)
        if (sha.isNotEmpty() && (trackedAssetIdsForHash(sha).isNotEmpty() || existsOnServer(sha))) {
            persistTrackedAsset(uriOrId, sha, TrackedAssetOrigin.BACKED_UP_ORIGINAL)
            return false
        }
        performUpload(sha)
        persistTrackedAsset(uriOrId, sha, TrackedAssetOrigin.BACKED_UP_ORIGINAL)
        return true
    }
}
