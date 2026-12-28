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
 * Lightweight, dependency-free Motion Photo byte verifier (never decodes pixels).
 * Scans up to the first 256 KB + last 256 KB (plus a targeted 64-byte seek probe when an XMP
 * video offset falls in the middle of a large file) to verify:
 *  - Google Motion Photo 1.0 (`motion_photo_xmp` / `heic_mpvd`): `Camera:MotionPhoto="1"` AND
 *    `Item:Semantic="MotionPhoto"` AND positive `Item:Length` pointing to an `ftyp` or `mpvd` box.
 *    Rejects stale `Camera:MotionPhoto="1"` XMP when no trailing video track exists.
 *  - HEIC/AVIF Motion Photo (`heic_mpvd`): ISO BMFF HEIC/HEIF/AVIF header containing an `mpvd` box.
 *  - Legacy GCamera MicroVideo (`gcamera_microvideo`): `GCamera:MicroVideo="1"` AND positive
 *    `GCamera:MicroVideoOffset` pointing to a trailing `ftyp` box.
 *  - Samsung SEF (`samsung_sef`): `MotionPhoto_Data` footer with trailing `ftyp` or `SEFT` marker.
 */
object MotionPhotoDetector {
    private const val MAX_SCAN_BYTES = 256 * 1024
    private val FTYP = byteArrayOf('f'.code.toByte(), 't'.code.toByte(), 'y'.code.toByte(), 'p'.code.toByte())
    private val MPVD = byteArrayOf('m'.code.toByte(), 'p'.code.toByte(), 'v'.code.toByte(), 'd'.code.toByte())
    private val SEF_MOTION = "MotionPhoto_Data".toByteArray(Charsets.US_ASCII)
    private val SEFT = "SEFT".toByteArray(Charsets.US_ASCII)

    private val motionPhotoFlagRegex = Regex(
        """(?:Camera:MotionPhoto\s*=\s*["']1["']|<Camera:MotionPhoto>\s*1\s*</Camera:MotionPhoto>)""",
        RegexOption.IGNORE_CASE
    )
    private val motionSemanticRegex = Regex(
        """(?:Item:Semantic\s*=\s*["']MotionPhoto["']|<Item:Semantic>\s*MotionPhoto\s*</Item:Semantic>)""",
        RegexOption.IGNORE_CASE
    )
    private val motionTagRegex = Regex(
        """<[^>]*(?:Item:Semantic\s*=\s*["']MotionPhoto["']|<Item:Semantic>\s*MotionPhoto\s*</Item:Semantic>)[^>]*>""",
        RegexOption.IGNORE_CASE
    )
    private val itemLengthAttrRegex = Regex("""Item:Length\s*=\s*["'](\d+)["']""", RegexOption.IGNORE_CASE)
    private val itemLengthElemAfterRegex = Regex(
        """<Item:Semantic>\s*MotionPhoto\s*</Item:Semantic>[\s\S]{0,400}?<Item:Length>\s*(\d+)\s*</Item:Length>""",
        RegexOption.IGNORE_CASE
    )
    private val itemLengthElemBeforeRegex = Regex(
        """<Item:Length>\s*(\d+)\s*</Item:Length>[\s\S]{0,400}?<Item:Semantic>\s*MotionPhoto\s*</Item:Semantic>""",
        RegexOption.IGNORE_CASE
    )
    private val microVideoFlagRegex = Regex(
        """(?:GCamera:MicroVideo\s*=\s*["']1["']|<GCamera:MicroVideo>\s*1\s*</GCamera:MicroVideo>)""",
        RegexOption.IGNORE_CASE
    )
    private val microOffsetAttrRegex = Regex("""(?:GCamera:)?MicroVideoOffset\s*=\s*["'](\d+)["']""", RegexOption.IGNORE_CASE)
    private val microOffsetElemRegex = Regex("""<(?:GCamera:)?MicroVideoOffset>\s*(\d+)\s*</(?:GCamera:)?MicroVideoOffset>""", RegexOption.IGNORE_CASE)
    private val heicBrandRegex = Regex("""(?:heic|heix|hevc|hevx|mif1|msf1|avif|avis)""", RegexOption.IGNORE_CASE)

    private fun readUInt32BE(buf: ByteArray, offset: Int): Long {
        if (offset < 0 || offset + 4 > buf.size) return -1L
        return ((buf[offset].toLong() and 0xFFL) shl 24) or
            ((buf[offset + 1].toLong() and 0xFFL) shl 16) or
            ((buf[offset + 2].toLong() and 0xFFL) shl 8) or
            (buf[offset + 3].toLong() and 0xFFL)
    }

    private fun matchesMarkerAt(buf: ByteArray, offset: Int, marker: ByteArray): Boolean {
        if (offset < 0 || offset + marker.size > buf.size) return false
        for (i in marker.indices) {
            if (buf[offset + i] != marker[i]) return false
        }
        return true
    }

    private fun hasIsoBoxAt(buf: ByteArray, offset: Int, boxMarker: ByteArray): Boolean {
        if (offset < 0 || offset + 8 > buf.size) return false
        if (!matchesMarkerAt(buf, offset + 4, boxMarker)) return false
        val size = readUInt32BE(buf, offset)
        return size == 0L || size == 1L || size >= 8L
    }

    private fun indexOfBytes(buf: ByteArray, needle: ByteArray, fromIndex: Int = 0): Int {
        if (needle.isEmpty() || buf.size < needle.size) return -1
        val start = fromIndex.coerceAtLeast(0)
        val limit = buf.size - needle.size
        outer@ for (i in start..limit) {
            for (j in needle.indices) {
                if (buf[i + j] != needle[j]) continue@outer
            }
            return i
        }
        return -1
    }

    private fun findIsoBoxOffset(buf: ByteArray, boxMarker: ByteArray, fromIndex: Int = 0): Int {
        var pos = (fromIndex + 4).coerceAtLeast(4)
        while (pos + 4 <= buf.size) {
            val idx = indexOfBytes(buf, boxMarker, pos)
            if (idx < 4) return -1
            val boxStart = idx - 4
            if (hasIsoBoxAt(buf, boxStart, boxMarker)) return boxStart
            pos = idx + 4
        }
        return -1
    }

    private fun isHeicOrAvifHeader(head: ByteArray): Boolean {
        if (head.size < 12 || !matchesMarkerAt(head, 4, FTYP)) return false
        val brandLen = (head.size - 8).coerceAtMost(40)
        val brands = String(head, 8, brandLen, Charsets.US_ASCII)
        return heicBrandRegex.containsMatchIn(brands)
    }

    private fun extractMotionPhotoItemLength(xmpText: String): Long {
        for (m in motionTagRegex.findAll(xmpText)) {
            val len = itemLengthAttrRegex.find(m.value)?.groupValues?.getOrNull(1)?.toLongOrNull() ?: 0L
            if (len > 0L) return len
        }
        itemLengthElemAfterRegex.find(xmpText)?.groupValues?.getOrNull(1)?.toLongOrNull()?.let {
            if (it > 0L) return it
        }
        itemLengthElemBeforeRegex.find(xmpText)?.groupValues?.getOrNull(1)?.toLongOrNull()?.let {
            if (it > 0L) return it
        }
        val semMatch = motionSemanticRegex.find(xmpText)
        if (semMatch != null) {
            val start = (semMatch.range.first - 200).coerceAtLeast(0)
            val end = (semMatch.range.last + 320).coerceAtMost(xmpText.length)
            val snippet = xmpText.substring(start, end)
            val len = itemLengthAttrRegex.find(snippet)?.groupValues?.getOrNull(1)?.toLongOrNull() ?: 0L
            if (len > 0L) return len
        }
        return 0L
    }

    private fun extractMicroVideoOffset(xmpText: String): Long {
        microOffsetAttrRegex.find(xmpText)?.groupValues?.getOrNull(1)?.toLongOrNull()?.let {
            if (it > 0L) return it
        }
        microOffsetElemRegex.find(xmpText)?.groupValues?.getOrNull(1)?.toLongOrNull()?.let {
            if (it > 0L) return it
        }
        return 0L
    }

    private fun verifyVideoBoxAtOffset(
        head: ByteArray,
        tail: ByteArray,
        totalLength: Long,
        expectedFileOffset: Long,
        probeBuf: ByteArray? = null,
        probeOffset: Long = -1L,
        allowMpvd: Boolean = false
    ): String? {
        if (expectedFileOffset < 0L || expectedFileOffset >= totalLength) return null

        fun checkWindow(buf: ByteArray, bufStart: Long): String? {
            if (buf.size < 8) return null
            val relLong = expectedFileOffset - bufStart
            if (relLong < 0L || relLong + 8L > buf.size.toLong()) return null
            val rel = relLong.toInt()
            for (delta in intArrayOf(0, 8, -8, 4, -4, 16, -16)) {
                val pos = rel + delta
                if (hasIsoBoxAt(buf, pos, FTYP)) return "ftyp"
                if (allowMpvd && hasIsoBoxAt(buf, pos, MPVD)) return "mpvd"
            }
            return null
        }

        if (probeBuf != null && probeOffset >= 0L) {
            checkWindow(probeBuf, probeOffset)?.let { return it }
        }
        val tailStart = (totalLength - tail.size.toLong()).coerceAtLeast(0L)
        checkWindow(tail, tailStart)?.let { return it }
        checkWindow(head, 0L)?.let { return it }
        return null
    }

    fun detectFromHeadAndTail(
        head: ByteArray,
        tail: ByteArray,
        totalLength: Long,
        probeBuf: ByteArray? = null,
        probeOffset: Long = -1L
    ): MotionPhotoDetection {
        if (head.size < 16 || totalLength < 32L) return MotionPhotoDetection(false, null)
        val isHeic = isHeicOrAvifHeader(head)

        // 1. HEIC/AVIF embedded `mpvd` box
        if (isHeic) {
            if (findIsoBoxOffset(head, MPVD, 12) >= 0 || findIsoBoxOffset(tail, MPVD, 0) >= 0) {
                return MotionPhotoDetection(true, "heic_mpvd")
            }
        }

        val headText = String(head, 0, head.size.coerceAtMost(MAX_SCAN_BYTES), Charsets.ISO_8859_1)
        val tailText = if (tail !== head) {
            val tailLen = tail.size.coerceAtMost(MAX_SCAN_BYTES)
            String(tail, tail.size - tailLen, tailLen, Charsets.ISO_8859_1)
        } else ""
        val combinedText = if (tailText.isNotEmpty()) "$headText\n$tailText" else headText

        // 2. Google Motion Photo 1.0: Camera:MotionPhoto="1" + Item:Semantic="MotionPhoto" + valid Item:Length -> ftyp/mpvd
        if (motionPhotoFlagRegex.containsMatchIn(combinedText) && motionSemanticRegex.containsMatchIn(combinedText)) {
            val itemLength = extractMotionPhotoItemLength(combinedText)
            if (itemLength in 1L until totalLength) {
                val videoOffset = totalLength - itemLength
                val hit = verifyVideoBoxAtOffset(
                    head = head,
                    tail = tail,
                    totalLength = totalLength,
                    expectedFileOffset = videoOffset,
                    probeBuf = probeBuf,
                    probeOffset = probeOffset,
                    allowMpvd = true
                )
                if (hit == "mpvd" || (hit == "ftyp" && isHeic)) {
                    return MotionPhotoDetection(true, "heic_mpvd")
                }
                if (hit == "ftyp") {
                    return MotionPhotoDetection(true, "motion_photo_xmp")
                }
            }
        }

        // 3. Legacy GCamera MicroVideo: GCamera:MicroVideo="1" + valid GCamera:MicroVideoOffset -> ftyp
        if (microVideoFlagRegex.containsMatchIn(combinedText)) {
            val microOffset = extractMicroVideoOffset(combinedText)
            if (microOffset in 1L until totalLength) {
                val videoOffset = totalLength - microOffset
                val hit = verifyVideoBoxAtOffset(
                    head = head,
                    tail = tail,
                    totalLength = totalLength,
                    expectedFileOffset = videoOffset,
                    probeBuf = probeBuf,
                    probeOffset = probeOffset,
                    allowMpvd = false
                )
                if (hit == "ftyp") {
                    return MotionPhotoDetection(true, "gcamera_microvideo")
                }
            }
        }

        // 4. Samsung SEF footer (`MotionPhoto_Data` + trailing `ftyp` or `SEFT` footer)
        val sefTail = indexOfBytes(tail, SEF_MOTION, 0)
        val sefHead = if (sefTail < 0) indexOfBytes(head, SEF_MOTION, 0) else -1
        if (sefTail >= 0) {
            val hasFtypAfter = findIsoBoxOffset(tail, FTYP, sefTail + SEF_MOTION.size) >= 0
            val hasSeft = indexOfBytes(tail, SEFT, (tail.size - 64).coerceAtLeast(0)) >= 0
            if (hasFtypAfter || hasSeft) {
                return MotionPhotoDetection(true, "samsung_sef")
            }
        } else if (sefHead >= 0) {
            val hasFtypAfter = findIsoBoxOffset(head, FTYP, sefHead + SEF_MOTION.size) >= 0 ||
                findIsoBoxOffset(tail, FTYP, 0) >= 0
            val hasSeft = indexOfBytes(tail, SEFT, (tail.size - 64).coerceAtLeast(0)) >= 0
            if (hasFtypAfter || hasSeft) {
                return MotionPhotoDetection(true, "samsung_sef")
            }
        }

        return MotionPhotoDetection(false, null)
    }

    fun detectFromBytes(bytes: ByteArray, length: Int = bytes.size): MotionPhotoDetection {
        val total = length.coerceAtMost(bytes.size)
        if (total < 32) return MotionPhotoDetection(false, null)
        val head = if (total > MAX_SCAN_BYTES) bytes.copyOfRange(0, MAX_SCAN_BYTES) else bytes.copyOfRange(0, total)
        val tail = if (total > MAX_SCAN_BYTES) bytes.copyOfRange(total - MAX_SCAN_BYTES, total) else head
        val probe = if (total > MAX_SCAN_BYTES * 2) bytes.copyOfRange(0, total) else null
        return detectFromHeadAndTail(
            head = head,
            tail = tail,
            totalLength = total.toLong(),
            probeBuf = probe,
            probeOffset = if (probe != null) 0L else -1L
        )
    }

    fun detectFromFile(file: File): MotionPhotoDetection {
        if (!file.exists() || !file.isFile) return MotionPhotoDetection(false, null)
        return runCatching {
            val totalLength = file.length()
            if (totalLength < 32L) return MotionPhotoDetection(false, null)
            java.io.RandomAccessFile(file, "r").use { raf ->
                val headLen = totalLength.coerceAtMost(MAX_SCAN_BYTES.toLong()).toInt()
                val head = ByteArray(headLen)
                raf.seek(0L)
                raf.readFully(head)

                val tail: ByteArray = if (totalLength > MAX_SCAN_BYTES.toLong()) {
                    val tailLen = totalLength.coerceAtMost(MAX_SCAN_BYTES.toLong()).toInt()
                    val t = ByteArray(tailLen)
                    raf.seek(totalLength - tailLen.toLong())
                    raf.readFully(t)
                    t
                } else {
                    head
                }

                // If XMP declares a video offset between head and tail, seek directly to verify the 64-byte box header
                var probeBuf: ByteArray? = null
                var probeOffset = -1L
                val tailStart = (totalLength - tail.size.toLong()).coerceAtLeast(0L)
                val headText = String(head, Charsets.ISO_8859_1)
                val declaredLen = extractMotionPhotoItemLength(headText).takeIf { it > 0L }
                    ?: extractMicroVideoOffset(headText)
                if (declaredLen in 1L until totalLength) {
                    val targetOff = totalLength - declaredLen
                    if (targetOff >= head.size.toLong() && targetOff < tailStart) {
                        val pStart = (targetOff - 16L).coerceAtLeast(0L)
                        val pSize = (totalLength - pStart).coerceAtMost(64L).toInt()
                        if (pSize >= 8) {
                            val p = ByteArray(pSize)
                            raf.seek(pStart)
                            raf.readFully(p)
                            probeBuf = p
                            probeOffset = pStart
                        }
                    }
                }

                detectFromHeadAndTail(
                    head = head,
                    tail = tail,
                    totalLength = totalLength,
                    probeBuf = probeBuf,
                    probeOffset = probeOffset
                )
            }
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

    enum class RestoreMediaMode {
        ORIGINAL,
        BULK_PROXY
    }

    enum class RestoreRouteDecision {
        FULL_ORIGINAL_MOTION,
        FULL_ORIGINAL_MEDIA,
        DEVICE_PROXY_MEDIA
    }

    /**
     * Unified Android Restore Decision Matrix:
     * - Motion Photo (`isMotionPhoto == true`) -> restores raw unmodified original bytes by default
     *   (both in `ORIGINAL` and `BULK_PROXY` when `restoreMotionWithMotion == true`) -> `RESTORED_ORIGINAL`.
     * - Non-Motion static photo (including iOS Live Photos viewed on Android) & standalone videos ->
     *   restores static/video device proxy in `BULK_PROXY` (`GENERATED_PROXY`), or full original in
     *   `ORIGINAL` (`RESTORED_ORIGINAL`).
     */
    fun decideRestoreRoute(
        photo: ServerPhoto,
        mode: RestoreMediaMode,
        restoreMotionWithMotion: Boolean = true
    ): RestoreRouteDecision {
        if (!photo.isVideo && photo.isMotionPhotoAsset) {
            if (mode == RestoreMediaMode.ORIGINAL || restoreMotionWithMotion) {
                return RestoreRouteDecision.FULL_ORIGINAL_MOTION
            }
            return RestoreRouteDecision.DEVICE_PROXY_MEDIA
        }
        return when (mode) {
            RestoreMediaMode.ORIGINAL -> RestoreRouteDecision.FULL_ORIGINAL_MEDIA
            RestoreMediaMode.BULK_PROXY -> RestoreRouteDecision.DEVICE_PROXY_MEDIA
        }
    }

    fun estimateDownloadBytes(
        items: List<ServerPhoto>,
        restoreMotionWithMotion: Boolean = true
    ): Long {
        var total = 0L
        for (item in items) {
            val route = decideRestoreRoute(item, RestoreMediaMode.BULK_PROXY, restoreMotionWithMotion)
            val est = if (route == RestoreRouteDecision.FULL_ORIGINAL_MOTION) {
                if (item.size > 0L) item.size else 4_000_000L
            } else {
                when {
                    (item.deviceProxySize ?: 0L) > 0L -> item.deviceProxySize!!
                    item.isVideo && (item.videoProxySize ?: 0L) > 0L -> item.videoProxySize!!
                    (item.proxySize ?: 0L) > 0L -> item.proxySize!!
                    item.isVideo -> 8_000_000L
                    else -> 350_000L
                }
            }
            total += est
        }
        return total
    }
}

data class RestoreMediaItemOutcome(
    val mediaStoreUri: String,
    val savedBytes: Long,
    val origin: TrackedAssetOrigin,
    val skippedPendingProxy: Boolean = false
)

object WipeRecoveryRunner {

    /**
     * Unified single-item restore helper implementing the Android Restore Decision Matrix.
     * Cleans up temporary files in `finally` and propagates `503 HOME_NODE_OFFLINE` (`ApiHttpException`)
     * so callers pause cleanly without touching MediaStore.
     */
    suspend fun restoreMediaItem(
        item: ServerPhoto,
        mode: WipeRecoveryPlanner.RestoreMediaMode,
        restoreMotionWithMotion: Boolean = true,
        maxGeneratingPolls: Int = 6,
        pollDelayMs: (attempt: Int, retryAfterSec: Int) -> Long = { attempt, retrySec ->
            (retrySec + attempt).coerceIn(1, 10) * 1000L
        },
        isCancelled: () -> Boolean = { false },
        downloadOriginal: (suspend (ServerPhoto) -> File)? = null,
        downloadDeviceProxy: suspend (ServerPhoto) -> DeviceProxyDownloadResult,
        validateFile: (File, Boolean) -> Boolean,
        computeSha256: (File) -> String,
        saveOriginalToMediaStore: (suspend (ServerPhoto, File) -> String)? = null,
        saveProxyToMediaStore: suspend (ServerPhoto, File, String) -> String,
        markRestoredAsOriginal: ((RestoredOriginalRecord) -> Unit)? = null,
        markRestoredAsGeneratedProxy: (RestoredProxyRecord) -> Unit,
        onStatus: (String) -> Unit = {}
    ): RestoreMediaItemOutcome {
        val route = WipeRecoveryPlanner.decideRestoreRoute(item, mode, restoreMotionWithMotion)
        val useOriginalPath = (route == WipeRecoveryPlanner.RestoreRouteDecision.FULL_ORIGINAL_MOTION ||
            route == WipeRecoveryPlanner.RestoreRouteDecision.FULL_ORIGINAL_MEDIA) &&
            downloadOriginal != null &&
            saveOriginalToMediaStore != null

        var tempFile: File? = null
        try {
            if (useOriginalPath) {
                val label = if (route == WipeRecoveryPlanner.RestoreRouteDecision.FULL_ORIGINAL_MOTION) {
                    "Downloading Motion Photo: ${item.originalFilename ?: item.originalName}"
                } else {
                    "Downloading original: ${item.originalFilename ?: item.originalName}"
                }
                onStatus(label)
                val origFile = downloadOriginal!!.invoke(item)
                tempFile = origFile
                if (isCancelled()) {
                    return RestoreMediaItemOutcome("", 0L, TrackedAssetOrigin.RESTORED_ORIGINAL)
                }
                if (!origFile.exists() || origFile.length() <= 0L) {
                    throw java.io.IOException("Downloaded original file was empty.")
                }
                onStatus("Saving to Gallery: ${item.originalFilename ?: item.originalName}")
                val savedUri = saveOriginalToMediaStore!!.invoke(item, origFile)
                if (savedUri.isNotBlank()) {
                    markRestoredAsOriginal?.invoke(
                        RestoredOriginalRecord(
                            serverHash = item.hash,
                            mediaStoreUri = savedUri,
                            alreadyBackedUp = true,
                            isGeneratedProxy = false
                        )
                    )
                }
                return RestoreMediaItemOutcome(
                    mediaStoreUri = savedUri,
                    savedBytes = origFile.length(),
                    origin = TrackedAssetOrigin.RESTORED_ORIGINAL,
                    skippedPendingProxy = false
                )
            }

            onStatus("Downloading proxy: ${item.originalName}")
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
                        onStatus("Generating proxy for ${item.originalName} (${attempt + 1}/$maxGeneratingPolls)…")
                        val waitMs = pollDelayMs(attempt, res.retryAfterSeconds)
                        if (waitMs > 0L) delay(waitMs)
                    }
                }
                if (downloadedFile != null) break
            }

            if (isCancelled()) {
                return RestoreMediaItemOutcome("", 0L, TrackedAssetOrigin.GENERATED_PROXY)
            }
            val proxyFile = downloadedFile ?: return RestoreMediaItemOutcome(
                mediaStoreUri = "",
                savedBytes = 0L,
                origin = TrackedAssetOrigin.GENERATED_PROXY,
                skippedPendingProxy = true
            )
            tempFile = proxyFile

            if (!validateFile(proxyFile, item.isVideo)) {
                throw java.io.IOException("Downloaded proxy file header was invalid.")
            }

            val proxySha = runCatching { computeSha256(proxyFile) }.getOrDefault("")
            onStatus("Saving to Gallery: ${item.originalName}")
            val savedUri = saveProxyToMediaStore(item, proxyFile, downloadedMime)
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
            return RestoreMediaItemOutcome(
                mediaStoreUri = savedUri,
                savedBytes = proxyFile.length(),
                origin = TrackedAssetOrigin.GENERATED_PROXY,
                skippedPendingProxy = false
            )
        } finally {
            tempFile?.delete()
        }
    }

    suspend fun run(
        items: List<ServerPhoto>,
        alreadyOnPhoneCount: Int,
        initialCompletedHashes: Set<String> = emptySet(),
        restoreMotionWithMotion: Boolean = true,
        maxGeneratingPolls: Int = 6,
        pollDelayMs: (attempt: Int, retryAfterSec: Int) -> Long = { attempt, retrySec ->
            (retrySec + attempt).coerceIn(1, 10) * 1000L
        },
        isCancelled: () -> Boolean = { false },
        downloadOriginal: (suspend (ServerPhoto) -> File)? = null,
        downloadDeviceProxy: suspend (ServerPhoto) -> DeviceProxyDownloadResult,
        validateFile: (File, Boolean) -> Boolean,
        computeSha256: (File) -> String,
        saveOriginalToMediaStore: (suspend (ServerPhoto, File) -> String)? = null,
        saveToMediaStore: suspend (ServerPhoto, File, String) -> String,
        markRestoredAsOriginal: ((RestoredOriginalRecord) -> Unit)? = null,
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

            try {
                val outcome = restoreMediaItem(
                    item = item,
                    mode = WipeRecoveryPlanner.RestoreMediaMode.BULK_PROXY,
                    restoreMotionWithMotion = restoreMotionWithMotion,
                    maxGeneratingPolls = maxGeneratingPolls,
                    pollDelayMs = pollDelayMs,
                    isCancelled = isCancelled,
                    downloadOriginal = downloadOriginal,
                    downloadDeviceProxy = downloadDeviceProxy,
                    validateFile = validateFile,
                    computeSha256 = computeSha256,
                    saveOriginalToMediaStore = saveOriginalToMediaStore,
                    saveProxyToMediaStore = saveToMediaStore,
                    markRestoredAsOriginal = markRestoredAsOriginal,
                    markRestoredAsGeneratedProxy = markRestoredAsGeneratedProxy,
                    onStatus = { phase ->
                        onProgress(
                            WipeRecoveryProgress(
                                processed = processed,
                                total = total,
                                phase = phase,
                                restoredCount = restored,
                                skippedPendingCount = skippedPending,
                                failedCount = failed
                            )
                        )
                    }
                )
                if (isCancelled()) break

                if (outcome.skippedPendingProxy) {
                    skippedPending += 1
                    processed += 1
                    completed.add(normHash)
                    continue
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
            }
        }

        onProgress(
            WipeRecoveryProgress(
                processed = processed,
                total = total,
                phase = "Finished restoring missing items.",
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
