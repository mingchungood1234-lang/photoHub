package com.photohub.compressor.viewmodel

import android.app.Application
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.CancellationSignal
import android.provider.MediaStore
import android.util.LruCache
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.photohub.compressor.background.BackgroundBackupManager
import com.photohub.compressor.data.*
import com.photohub.compressor.media.MediaLibraryService
import com.photohub.compressor.media.OrderedCommitGate
import com.photohub.compressor.media.OriginalDownloadCache
import com.photohub.compressor.media.OriginalMediaResolver
import com.photohub.compressor.media.PhotoBackupPipeline
import com.photohub.compressor.media.ProxyGenerator
import com.photohub.compressor.network.ApiHttpException
import com.photohub.compressor.network.PhotoHubApiClient
import com.photohub.compressor.sync.LocalProxyStore
import com.photohub.compressor.sync.LocalProxySyncManager
import com.photohub.compressor.sync.LocalProxyTracker
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import java.io.File
import java.text.SimpleDateFormat
import java.util.*
import java.util.concurrent.atomic.AtomicInteger

enum class ServerGalleryFilter(val title: String) {
    ALL("All"),
    NEEDS_PROXY("Needs Proxy")
}

enum class ServerMediaTypeFilter(val title: String) {
    ALL("All"),
    PHOTOS("Photos"),
    VIDEOS("Videos"),
    MAP("Map"),
    FAVORITES("Favorites"),
    PROTECTED("Protected"),
    TRASH("Trash")
}

data class VisualMapCluster(
    val id: String,
    val label: String,
    val lat: Double,
    val lng: Double,
    val minLat: Double,
    val maxLat: Double,
    val minLng: Double,
    val maxLng: Double,
    val coverHash: String,
    val photos: List<ServerPhoto>
) {
    val count: Int get() = photos.size
    val spread: Double get() = maxOf(kotlin.math.abs(maxLat - minLat), kotlin.math.abs(maxLng - minLng))
}

object PhotoMapClusterBuilder {
    fun build(photos: List<ServerPhoto>, zoom: Double): List<VisualMapCluster> {
        if (photos.isEmpty()) return emptyList()
        val safeZoom = zoom.toInt().coerceIn(1, 19)
        val worldSize = 256.0 * Math.pow(2.0, safeZoom.toDouble())
        val cellPx = when {
            safeZoom >= 16 -> 44.0
            safeZoom >= 12 -> 56.0
            else -> 64.0
        }

        class Bucket(
            val id: String,
            var latSum: Double = 0.0,
            var lngSum: Double = 0.0,
            var minLat: Double,
            var maxLat: Double,
            var minLng: Double,
            var maxLng: Double,
            val coverHash: String,
            val label: String,
            val items: MutableList<ServerPhoto> = mutableListOf()
        )

        val buckets = LinkedHashMap<String, Bucket>()
        for (p in photos) {
            val lat = p.gpsLat ?: continue
            val lng = p.gpsLng ?: continue
            if (!lat.isFinite() || !lng.isFinite()) continue
            val cLat = lat.coerceIn(-85.0511, 85.0511)
            val latRad = Math.toRadians(cLat)
            val x = ((lng + 180.0) / 360.0) * worldSize
            val y = ((1.0 - kotlin.math.ln(kotlin.math.tan(latRad) + 1.0 / kotlin.math.cos(latRad)) / Math.PI) / 2.0) * worldSize
            val bx = kotlin.math.floor(x / cellPx).toInt()
            val by = kotlin.math.floor(y / cellPx).toInt()
            val key = "$safeZoom:$bx:$by"
            val b = buckets.getOrPut(key) {
                Bucket(
                    id = key,
                    minLat = lat,
                    maxLat = lat,
                    minLng = lng,
                    maxLng = lng,
                    coverHash = p.hash,
                    label = p.locationLabel?.takeIf { it.isNotBlank() }
                        ?: String.format(Locale.US, "%.3f, %.3f", lat, lng)
                )
            }
            b.latSum += lat
            b.lngSum += lng
            if (lat < b.minLat) b.minLat = lat
            if (lat > b.maxLat) b.maxLat = lat
            if (lng < b.minLng) b.minLng = lng
            if (lng > b.maxLng) b.maxLng = lng
            b.items.add(p)
        }

        return buckets.values.map { b ->
            val n = b.items.size.toDouble()
            VisualMapCluster(
                id = b.id,
                label = b.label,
                lat = b.latSum / n,
                lng = b.lngSum / n,
                minLat = b.minLat,
                maxLat = b.maxLat,
                minLng = b.minLng,
                maxLng = b.maxLng,
                coverHash = b.coverHash,
                photos = b.items
            )
        }
    }
}

enum class ServerTimelineGrouping(val title: String, val shortLabel: String) {
    DAY("Date & Year", "Day"),
    MONTH("Month & Year", "Month"),
    YEAR("Year Only", "Year")
}

data class ServerTimelineYearSummary(
    val year: Int?,
    val label: String,
    val anchorId: String,
    val itemCount: Int,
    val videoCount: Int
)

data class ServerTimelineSection(
    val id: String,
    val anchorId: String,
    val year: Int?,
    val yearLabel: String,
    val startsNewYear: Boolean,
    val title: String,
    val scrubLabel: String,
    val subtitle: String,
    val photos: List<ServerPhoto>
)

data class ServerTimelineData(
    val sections: List<ServerTimelineSection> = emptyList(),
    val years: List<ServerTimelineYearSummary> = emptyList()
)

object ServerTimelineBuilder {
    private val monthKeywords = listOf(
        "january jan", "february feb", "march mar", "april apr",
        "may", "june jun", "july jul", "august aug",
        "september sept sep", "october oct", "november nov", "december dec"
    )

    private fun matchesSmartQuery(photo: ServerPhoto, tokens: List<String>): Boolean {
        val dateStr = photo.photoDate.ifBlank { photo.takenAt?.take(10).orEmpty() }
        val monthIdx = if (dateStr.length >= 7 && dateStr[4] == '-') {
            dateStr.substring(5, 7).toIntOrNull()?.minus(1) ?: -1
        } else {
            -1
        }
        val monthWords = if (monthIdx in monthKeywords.indices) monthKeywords[monthIdx] else ""
        val hay = buildString {
            append(photo.originalName).append(' ')
            append(photo.photoDate).append(' ')
            append(photo.takenAt.orEmpty()).append(' ')
            append(photo.savedPath).append(' ')
            append(photo.cameraModel.orEmpty()).append(' ')
            append(monthWords).append(' ')
            append(if (photo.isVideo) "video videos movie clip" else "photo photos image picture").append(' ')
            if (photo.isFavorited) append("favorite favorites fav heart ").append(' ')
            if (photo.isProtectedOriginal) append("protected restored original")
        }.lowercase(Locale.ROOT)
        return tokens.all { hay.contains(it) }
    }

    fun build(
        photos: List<ServerPhoto>,
        filterMode: ServerGalleryFilter,
        mediaTypeFilter: ServerMediaTypeFilter,
        grouping: ServerTimelineGrouping,
        searchQuery: String = "",
        locallyProtectedHashes: Set<String> = emptySet(),
        nowMs: Long = System.currentTimeMillis()
    ): ServerTimelineData {
        val queryTokens = searchQuery.trim().lowercase(Locale.ROOT).split(Regex("\\s+")).filter { it.isNotEmpty() }
        val filtered = photos.filter { photo ->
            if (mediaTypeFilter != ServerMediaTypeFilter.TRASH && filterMode == ServerGalleryFilter.NEEDS_PROXY && !photo.needsProxy) {
                return@filter false
            }
            val passesMedia = when (mediaTypeFilter) {
                ServerMediaTypeFilter.ALL -> true
                ServerMediaTypeFilter.PHOTOS -> !photo.isVideo
                ServerMediaTypeFilter.VIDEOS -> photo.isVideo
                ServerMediaTypeFilter.MAP -> true
                ServerMediaTypeFilter.FAVORITES -> photo.isFavorited
                ServerMediaTypeFilter.PROTECTED ->
                    photo.isProtectedOriginal || locallyProtectedHashes.contains(photo.hash.lowercase(Locale.ROOT))
                ServerMediaTypeFilter.TRASH -> true
            }
            if (!passesMedia) return@filter false
            if (queryTokens.isNotEmpty() && !matchesSmartQuery(photo, queryTokens)) return@filter false
            true
        }
        if (filtered.isEmpty()) return ServerTimelineData()

        val cal = Calendar.getInstance().apply { timeInMillis = nowMs }
        val currentYear = cal.get(Calendar.YEAR)
        val todayKey = String.format(
            Locale.US,
            "%04d-%02d-%02d",
            currentYear,
            cal.get(Calendar.MONTH) + 1,
            cal.get(Calendar.DAY_OF_MONTH)
        )
        val yesterdayCal = Calendar.getInstance().apply {
            timeInMillis = nowMs
            add(Calendar.DAY_OF_YEAR, -1)
        }
        val yesterdayKey = String.format(
            Locale.US,
            "%04d-%02d-%02d",
            yesterdayCal.get(Calendar.YEAR),
            yesterdayCal.get(Calendar.MONTH) + 1,
            yesterdayCal.get(Calendar.DAY_OF_MONTH)
        )

        val sameYearFmt = SimpleDateFormat("EEE, MMM d", Locale.getDefault())
        val otherYearFmt = SimpleDateFormat("MMM d, yyyy", Locale.getDefault())
        val monthYearFmt = SimpleDateFormat("MMMM yyyy", Locale.getDefault())
        val scrubMonthFmt = SimpleDateFormat("MMM yyyy", Locale.getDefault())

        data class SortableEntry(
            val photo: ServerPhoto,
            val sortMs: Long?
        )

        data class Bucket(
            val key: String,
            val year: Int?,
            val yearLabel: String,
            val title: String,
            val scrubLabel: String,
            val entries: MutableList<SortableEntry> = mutableListOf()
        )

        val bucketByKey = HashMap<String, Bucket>()

        for (photo in filtered) {
            val dayKey = photo.canonicalDayKey
            val localDayMs = photo.canonicalLocalDayMs
            val entry = SortableEntry(photo, photo.intraDaySortMs)
            val key: String
            val year: Int?
            val yearLabel: String
            val title: String
            val scrubLabel: String

            if (dayKey != null && localDayMs != null) {
                val parts = dayKey.split('-')
                val y = parts.getOrNull(0)?.toIntOrNull() ?: currentYear
                val m = parts.getOrNull(1)?.toIntOrNull() ?: 1
                year = y
                yearLabel = y.toString()
                val dateObj = Date(localDayMs)

                when (grouping) {
                    ServerTimelineGrouping.DAY -> {
                        key = dayKey
                        title = when {
                            dayKey == todayKey -> "Today"
                            dayKey == yesterdayKey -> "Yesterday"
                            y == currentYear -> sameYearFmt.format(dateObj)
                            else -> otherYearFmt.format(dateObj)
                        }
                        scrubLabel = otherYearFmt.format(dateObj)
                    }
                    ServerTimelineGrouping.MONTH -> {
                        key = String.format(Locale.US, "%04d-%02d", y, m)
                        title = monthYearFmt.format(dateObj)
                        scrubLabel = scrubMonthFmt.format(dateObj)
                    }
                    ServerTimelineGrouping.YEAR -> {
                        key = y.toString()
                        title = y.toString()
                        scrubLabel = y.toString()
                    }
                }
            } else {
                key = "undated"
                year = null
                yearLabel = "Undated"
                title = "Undated"
                scrubLabel = "Undated"
            }

            val existing = bucketByKey[key]
            if (existing != null) {
                existing.entries.add(entry)
            } else {
                bucketByKey[key] = Bucket(key, year, yearLabel, title, scrubLabel, mutableListOf(entry))
            }
        }

        val buckets = bucketByKey.values.sortedWith { lhs, rhs ->
            when {
                lhs.key == "undated" && rhs.key == "undated" -> 0
                lhs.key == "undated" -> 1
                rhs.key == "undated" -> -1
                else -> rhs.key.compareTo(lhs.key)
            }
        }
        for (b in buckets) {
            b.entries.sortWith { lhs, rhs ->
                val ld = lhs.sortMs
                val rd = rhs.sortMs
                when {
                    ld != null && rd != null && ld != rd -> rd.compareTo(ld)
                    ld != null && rd == null -> -1
                    ld == null && rd != null -> 1
                    lhs.photo.originalName != rhs.photo.originalName ->
                        rhs.photo.originalName.compareTo(lhs.photo.originalName)
                    else -> rhs.photo.hash.compareTo(lhs.photo.hash)
                }
            }
        }

        val sections = ArrayList<ServerTimelineSection>(buckets.size)
        val years = mutableListOf<ServerTimelineYearSummary>()
        val yearIndexMap = mutableMapOf<String, Int>()
        var prevYearLabel: String? = null

        for (b in buckets) {
            val startsNewYear = (b.yearLabel != prevYearLabel)
            prevYearLabel = b.yearLabel
            val sortedPhotos = b.entries.map { it.photo }
            val totalCount = sortedPhotos.size
            val videoCount = sortedPhotos.count { it.isVideo }
            val photoCount = (totalCount - videoCount).coerceAtLeast(0)
            val subtitle = when {
                photoCount > 0 && videoCount > 0 ->
                    "$photoCount photo${if (photoCount == 1) "" else "s"} · $videoCount video${if (videoCount == 1) "" else "s"}"
                videoCount > 0 -> "$videoCount video${if (videoCount == 1) "" else "s"}"
                else -> "$photoCount photo${if (photoCount == 1) "" else "s"}"
            }

            sections.add(
                ServerTimelineSection(
                    id = b.key,
                    anchorId = "sec-${b.key}",
                    year = b.year,
                    yearLabel = b.yearLabel,
                    startsNewYear = startsNewYear,
                    title = b.title,
                    scrubLabel = b.scrubLabel,
                    subtitle = subtitle,
                    photos = sortedPhotos
                )
            )

            val existingIdx = yearIndexMap[b.yearLabel]
            if (existingIdx != null) {
                val prev = years[existingIdx]
                years[existingIdx] = prev.copy(
                    itemCount = prev.itemCount + totalCount,
                    videoCount = prev.videoCount + videoCount
                )
            } else {
                yearIndexMap[b.yearLabel] = years.size
                years.add(
                    ServerTimelineYearSummary(
                        year = b.year,
                        label = b.yearLabel,
                        anchorId = "year-${b.yearLabel}",
                        itemCount = totalCount,
                        videoCount = videoCount
                    )
                )
            }
        }

        return ServerTimelineData(sections = sections, years = years)
    }
}

object DeviceStorageHelper {
    const val MINIMUM_HEADROOM_BYTES: Long = 512L * 1024L * 1024L // 512 MB

    fun availableBytes(): Long? = runCatching {
        val stat = android.os.StatFs(android.os.Environment.getDataDirectory().path)
        stat.availableBytes.takeIf { it > 0L }
    }.getOrNull()
}

data class BatchRestoreConfirmRequest(
    val title: String,
    val allTargets: List<ServerPhoto>,
    val unrestoredTargets: List<ServerPhoto>,
    val skippedCount: Int,
    val unrestoredBytes: Long,
    val allBytes: Long,
    val isRestoreAll: Boolean,
    val leftoverProxyHashes: Set<String> = emptySet(),
    val leftoverProxyCount: Int = 0,
    val deviceAvailableBytes: Long? = null,
    val willDisableAutoBackup: Boolean = false
) {
    val hasEnoughStorageForUnrestored: Boolean
        get() {
            val free = deviceAvailableBytes ?: return true
            if (unrestoredBytes <= 0L) return true
            return free >= unrestoredBytes + DeviceStorageHelper.MINIMUM_HEADROOM_BYTES
        }

    val hasEnoughStorageForAll: Boolean
        get() {
            val free = deviceAvailableBytes ?: return true
            if (allBytes <= 0L) return true
            return free >= allBytes + DeviceStorageHelper.MINIMUM_HEADROOM_BYTES
        }
}

object BatchRestorePlanner {
    fun buildConfirmRequest(
        title: String,
        targets: List<ServerPhoto>,
        locallyProtectedHashes: Set<String>,
        isRestoreAll: Boolean,
        leftoverProxyHashes: Set<String> = emptySet(),
        leftoverProxyCount: Int = 0,
        deviceAvailableBytes: Long? = DeviceStorageHelper.availableBytes(),
        willDisableAutoBackup: Boolean = false
    ): BatchRestoreConfirmRequest {
        val normProtected = locallyProtectedHashes.map { it.trim().lowercase(Locale.ROOT) }.toSet()
        val unrestored = targets.filter { photo ->
            !photo.isProtectedOriginal && !normProtected.contains(photo.hash.trim().lowercase(Locale.ROOT))
        }
        return BatchRestoreConfirmRequest(
            title = title,
            allTargets = targets,
            unrestoredTargets = unrestored,
            skippedCount = (targets.size - unrestored.size).coerceAtLeast(0),
            unrestoredBytes = unrestored.sumOf { maxOf(0L, it.size) },
            allBytes = targets.sumOf { maxOf(0L, it.size) },
            isRestoreAll = isRestoreAll,
            leftoverProxyHashes = leftoverProxyHashes,
            leftoverProxyCount = leftoverProxyCount.coerceAtLeast(0),
            deviceAvailableBytes = deviceAvailableBytes,
            willDisableAutoBackup = willDisableAutoBackup
        )
    }

    fun resolveExecutionTargets(
        request: BatchRestoreConfirmRequest,
        includeAlreadyRestored: Boolean
    ): List<ServerPhoto> =
        if (includeAlreadyRestored || request.unrestoredTargets.isEmpty()) {
            request.allTargets
        } else {
            request.unrestoredTargets
        }
}

data class BatchRestoreProgress(
    val completed: Int,
    val total: Int,
    val currentName: String,
    val updatedPhoto: ServerPhoto?
)

data class BatchRestoreResult(
    val succeeded: Int,
    val failed: Int,
    val cancelled: Boolean,
    val deletedProxyCount: Int = 0,
    val proxyDeletePending: com.photohub.compressor.media.CompressedProxyDeleteResult.NeedsSystemConfirmation? = null,
    val summaryMessage: String
)

/**
 * Bounded out-of-order download buffer feeding a strict oldest-first sequential Gallery committer.
 * Prevents head-of-line stalls when index 0 is a huge 4K video while capping temp disk headroom.
 */
class OrderedRestorePipelineBuffer<T>(
    private val totalCount: Int,
    private val maxBufferedAhead: Int = 18,
    private val maxBufferedBytes: Long = 320L * 1024L * 1024L,
    private val onDiscard: ((T) -> Unit)? = null
) {
    private val mutex = kotlinx.coroutines.sync.Mutex()
    private var nextCommitIndex = 0
    private val slots = HashMap<Int, Pair<T, Long>>()
    private var bufferedBytes = 0L
    private var stopped = false
    private var consumerWaiter: CompletableDeferred<T?>? = null
    private val producerWaiters = mutableListOf<Pair<Int, CompletableDeferred<Boolean>>>()

    private fun canDownloadLocked(index: Int): Boolean {
        if (index <= nextCommitIndex) return true
        return (index - nextCommitIndex < maxBufferedAhead) && (bufferedBytes < maxBufferedBytes)
    }

    suspend fun waitForDownloadSlot(index: Int): Boolean {
        val waiter: CompletableDeferred<Boolean> = mutex.withLock {
            if (stopped) return false
            if (canDownloadLocked(index)) return true
            CompletableDeferred<Boolean>().also { producerWaiters.add(index to it) }
        }
        return try {
            waiter.await()
        } catch (c: CancellationException) {
            mutex.withLock { producerWaiters.removeAll { it.second === waiter } }
            throw c
        }
    }

    suspend fun submit(index: Int, item: T, sizeBytes: Long) {
        var discardNow = false
        mutex.withLock {
            if (stopped) {
                discardNow = true
            } else {
                val safeBytes = sizeBytes.coerceAtLeast(0L)
                slots[index] = item to safeBytes
                bufferedBytes += safeBytes
                val waiter = consumerWaiter
                if (waiter != null && slots.containsKey(nextCommitIndex)) {
                    consumerWaiter = null
                    val (ready, bytes) = slots.remove(nextCommitIndex)!!
                    nextCommitIndex++
                    bufferedBytes = (bufferedBytes - bytes).coerceAtLeast(0L)
                    wakeEligibleProducersLocked()
                    waiter.complete(ready)
                }
            }
        }
        if (discardNow) {
            onDiscard?.invoke(item)
        }
    }

    suspend fun takeNextInOrder(): T? {
        val waiter: CompletableDeferred<T?> = mutex.withLock {
            if (nextCommitIndex >= totalCount) return null
            val existing = slots.remove(nextCommitIndex)
            if (existing != null) {
                nextCommitIndex++
                bufferedBytes = (bufferedBytes - existing.second).coerceAtLeast(0L)
                wakeEligibleProducersLocked()
                return existing.first
            }
            if (stopped) return null
            CompletableDeferred<T?>().also { consumerWaiter = it }
        }
        return try {
            waiter.await()
        } catch (c: CancellationException) {
            stop()
            throw c
        }
    }

    suspend fun stop() {
        val toDiscard = mutableListOf<T>()
        mutex.withLock {
            if (stopped) return
            stopped = true
            for ((_, pair) in slots) {
                toDiscard.add(pair.first)
            }
            slots.clear()
            bufferedBytes = 0L
            consumerWaiter?.complete(null)
            consumerWaiter = null
            for ((_, d) in producerWaiters) {
                d.complete(false)
            }
            producerWaiters.clear()
        }
        for (item in toDiscard) {
            onDiscard?.invoke(item)
        }
    }

    private fun wakeEligibleProducersLocked() {
        if (producerWaiters.isEmpty()) return
        val iter = producerWaiters.iterator()
        while (iter.hasNext()) {
            val (idx, deferred) = iter.next()
            if (stopped || canDownloadLocked(idx)) {
                iter.remove()
                deferred.complete(!stopped)
            }
        }
    }
}

private sealed class BatchDownloadSlot {
    data class Downloaded(
        val photo: ServerPhoto,
        val file: File,
        val sizeBytes: Long,
        val cleanupDir: File?
    ) : BatchDownloadSlot()

    data class Failed(val photo: ServerPhoto) : BatchDownloadSlot()
    data class LowStorage(val photo: ServerPhoto) : BatchDownloadSlot()
}

object BatchRestoreExecutor {
    suspend fun restoreSinglePhotoToGallery(
        context: android.content.Context,
        client: PhotoHubApiClient,
        mediaService: MediaLibraryService,
        tracker: LocalProxyTracker,
        photo: ServerPhoto,
        commitGate: OrderedCommitGate? = null,
        commitIndex: Int? = null,
        precomputedOriginalMap: Map<String, String>? = null,
        skipServerProtect: Boolean = false,
        onProgress: ((Long, Long?) -> Unit)? = null
    ): Pair<ServerPhoto?, Long> {
        var didCompleteTurn = false
        suspend fun releaseTurnIfNeeded() {
            if (!didCompleteTurn && commitGate != null && commitIndex != null) {
                didCompleteTurn = true
                commitGate.completeTurn(commitIndex)
            }
        }
        try {
            // Strict duplicate guard: if the full-resolution original ALREADY exists in Gallery,
            // link and protect it without writing a duplicate copy into MediaStore.
            val existingOrigUri = withContext(Dispatchers.IO) {
                mediaService.findExistingLiveOriginalUri(photo, tracker, precomputedOriginalMap)
            }
            if (existingOrigUri != null) {
                releaseTurnIfNeeded()
                tracker.markRestoredOriginal(existingOrigUri, photo.hash)
                val updated = if (skipServerProtect) {
                    null
                } else {
                    runCatching { client.setOriginalProtected(photo.hash, true) }.getOrNull()
                }
                return updated to photo.size.coerceAtLeast(0L)
            }

            val (originalFile, _) = OriginalDownloadCache.getOrFetchOriginal(
                context = context,
                apiClient = client,
                masterHash = photo.hash,
                preferredFilename = photo.originalName,
                expectedSizeBytes = photo.size,
                isVideo = photo.isVideo,
                onProgress = onProgress
            )
            val fileSize = originalFile.length()
            if (commitGate != null && commitIndex != null) {
                val canCommit = commitGate.waitForTurn(commitIndex)
                if (!canCommit) {
                    throw CancellationException("Ordered restore commit cancelled")
                }
            }
            val bgManager = BackgroundBackupManager.getInstance(context)
            val wasAlreadyRestored = tracker.isRestoredMasterHash(photo.hash)
            bgManager.beginRestorePause()
            // Pre-mark master hash before writing into MediaStore to eliminate any race window.
            tracker.markRestoredOriginal(null, photo.hash)
            try {
                val id = mediaService.saveRestoredOriginalToGallery(
                    file = originalFile,
                    isVideo = photo.isVideo,
                    originalFilename = photo.originalName,
                    creationDateMs = photo.parsedCreationDateMs,
                    beforePublishPending = { pendingUri ->
                        tracker.markRestoredOriginal(pendingUri, photo.hash)
                    }
                )
                tracker.markRestoredOriginal(id, photo.hash)
            } catch (err: Exception) {
                if (!wasAlreadyRestored) {
                    tracker.clearRestoredProtection(photo.hash)
                }
                throw err
            } finally {
                releaseTurnIfNeeded()
                bgManager.endRestorePause()
            }
            val updated = if (skipServerProtect) {
                null
            } else {
                runCatching { client.setOriginalProtected(photo.hash, true) }.getOrNull()
            }
            return updated to fileSize
        } finally {
            releaseTurnIfNeeded()
        }
    }

    private suspend fun downloadItemForBatch(
        context: android.content.Context,
        client: PhotoHubApiClient,
        photo: ServerPhoto
    ): BatchDownloadSlot {
        val expectedSize = photo.size.takeIf { it > 0L }
        // Reuse existing OriginalDownloadCache hit immediately with zero network I/O
        val cached = OriginalDownloadCache.getCachedOriginal(
            context = context,
            masterHash = photo.hash,
            preferredFilename = photo.originalName,
            expectedSizeBytes = expectedSize
        )
        if (cached != null) {
            return BatchDownloadSlot.Downloaded(
                photo = photo,
                file = cached,
                sizeBytes = cached.length().coerceAtLeast(photo.size),
                cleanupDir = null
            )
        }

        // Stream directly to a disposable temp folder (bypasses OriginalDownloadCache LRU tree walks).
        // With 6 concurrent batch workers, single-stream keeps server reads sequential for photos;
        // parallel HTTP Ranges activate automatically for large >= 24 MB videos!
        val tempDir = File(context.cacheDir, "photohub_restore_${UUID.randomUUID().toString().take(8)}")
        return try {
            val res = client.downloadMasterToDirectory(
                hash = photo.hash,
                destDir = tempDir,
                preferredFilename = photo.originalName,
                expectedSizeBytes = expectedSize,
                isVideo = photo.isVideo,
                allowParallelRanges = photo.size >= 24L * 1024L * 1024L
            )
            BatchDownloadSlot.Downloaded(
                photo = photo,
                file = res.file,
                sizeBytes = res.file.length().coerceAtLeast(res.bytesWritten),
                cleanupDir = tempDir
            )
        } catch (c: CancellationException) {
            runCatching { tempDir.deleteRecursively() }
            throw c
        } catch (_: Exception) {
            runCatching { tempDir.deleteRecursively() }
            BatchDownloadSlot.Failed(photo)
        }
    }

    suspend fun runBatchRestore(
        context: android.content.Context,
        client: PhotoHubApiClient,
        mediaService: MediaLibraryService,
        tracker: LocalProxyTracker,
        targets: List<ServerPhoto>,
        deleteCompressedProxies: Boolean = false,
        additionalProxyCleanupHashes: Set<String> = emptySet(),
        autoBackupDisabled: Boolean = false,
        onPhaseChange: ((String) -> Unit)? = null,
        onItemComplete: (BatchRestoreProgress) -> Unit,
        onFinished: suspend (BatchRestoreResult) -> Unit
    ) {
        val bgManager = BackgroundBackupManager.getInstance(context)
        bgManager.beginRestorePause()
        // Insert restored originals chronologically oldest-first and newest LAST so third-party
        // share pickers (WhatsApp, Telegram, Instagram, Android Photo Picker) show the newest photo first.
        val orderedTargets = PhotoBackupPipeline.sortServerPhotosOldestFirst(targets)
        val totalCount = orderedTargets.size

        val succeeded = AtomicInteger(0)
        val failed = AtomicInteger(0)
        val completed = AtomicInteger(0)
        val lowStorageHit = java.util.concurrent.atomic.AtomicBoolean(false)
        val succeededHashes = Collections.synchronizedList(mutableListOf<String>())
        val pendingProtectHashes = mutableListOf<String>()
        var cancelled = false

        suspend fun flushProtectChunk(force: Boolean) {
            val threshold = if (force) 1 else 50
            if (pendingProtectHashes.size < threshold) return
            val chunk = pendingProtectHashes.toList()
            pendingProtectHashes.clear()
            val ok = runCatching {
                client.setOriginalsProtectedBatch(
                    masterHashes = chunk,
                    protected = true,
                    notifyStore = false
                )
                true
            }.getOrDefault(false)
            if (!ok) {
                tracker.markPendingProtectionSync(chunk)
            }
        }

        try {
            // Warm TLS/HTTP2 socket & scan existing MediaStore originals ONCE upfront (eliminates O(N^2) scans!)
            onPhaseChange?.invoke("Scanning gallery…")
            val existingOriginalMap: Map<String, String> = coroutineScope {
                val warmJob = launch(Dispatchers.IO) { client.warmConnectionIfNeeded() }
                val mapDeferred = async(Dispatchers.IO) { mediaService.scanExistingOriginalMapInGallery() }
                warmJob.join()
                mapDeferred.await()
            }

            // Fast-path: instantly link any originals already on device without network or MediaStore writes
            val downloadTargets = ArrayList<ServerPhoto>(orderedTargets.size)
            for (photo in orderedTargets) {
                currentCoroutineContext().ensureActive()
                val existingOrigUri = mediaService.findExistingLiveOriginalUri(photo, tracker, existingOriginalMap)
                if (existingOrigUri != null) {
                    tracker.markRestoredOriginal(existingOrigUri, photo.hash)
                    succeeded.incrementAndGet()
                    succeededHashes.add(photo.hash)
                    pendingProtectHashes.add(photo.hash)
                    val done = completed.incrementAndGet()
                    onItemComplete(
                        BatchRestoreProgress(
                            completed = done,
                            total = totalCount,
                            currentName = photo.originalName,
                            updatedPhoto = null
                        )
                    )
                } else {
                    downloadTargets.add(photo)
                }
            }
            flushProtectChunk(force = false)

            if (downloadTargets.isNotEmpty()) {
                val queue = Channel<Pair<Int, ServerPhoto>>(Channel.UNLIMITED)
                downloadTargets.forEachIndexed { idx, photo -> queue.trySend(idx to photo) }
                queue.close()

                val buffer = OrderedRestorePipelineBuffer<BatchDownloadSlot>(
                    totalCount = downloadTargets.size,
                    onDiscard = { slot ->
                        if (slot is BatchDownloadSlot.Downloaded) {
                            runCatching { slot.cleanupDir?.deleteRecursively() }
                        }
                    }
                )

                coroutineScope {
                    val workerCount = minOf(6, downloadTargets.size)
                    val producerJob = launch(Dispatchers.IO) {
                        try {
                            coroutineScope {
                                val workers = List(workerCount) {
                                    launch(Dispatchers.IO) {
                                        for ((workIndex, item) in queue) {
                                            if (!isActive || lowStorageHit.get()) break
                                            val allowed = buffer.waitForDownloadSlot(workIndex)
                                            if (!allowed || !isActive || lowStorageHit.get()) break

                                            val freeBytes = DeviceStorageHelper.availableBytes()
                                            val neededBytes = maxOf(
                                                250L * 1024L * 1024L,
                                                maxOf(0L, item.size) + 150L * 1024L * 1024L
                                            )
                                            if (freeBytes != null && freeBytes < neededBytes) {
                                                buffer.submit(workIndex, BatchDownloadSlot.LowStorage(item), 0L)
                                                break
                                            }

                                            val slot = downloadItemForBatch(context, client, item)
                                            val sz = (slot as? BatchDownloadSlot.Downloaded)?.sizeBytes ?: 0L
                                            buffer.submit(workIndex, slot, sz)
                                        }
                                    }
                                }
                                workers.joinAll()
                            }
                        } finally {
                            buffer.stop()
                        }
                    }

                    // Dedicated ordered MediaStore committer: writes 0, 1, 2... oldest-first
                    // while 6 workers download ahead without head-of-line blocking!
                    try {
                        for (commitIdx in downloadTargets.indices) {
                            currentCoroutineContext().ensureActive()
                            val slot = buffer.takeNextInOrder() ?: break
                            when (slot) {
                                is BatchDownloadSlot.LowStorage -> {
                                    lowStorageHit.set(true)
                                    buffer.stop()
                                    producerJob.cancel()
                                    break
                                }
                                is BatchDownloadSlot.Failed -> {
                                    failed.incrementAndGet()
                                    val done = completed.incrementAndGet()
                                    onItemComplete(
                                        BatchRestoreProgress(
                                            completed = done,
                                            total = totalCount,
                                            currentName = slot.photo.originalName,
                                            updatedPhoto = null
                                        )
                                    )
                                }
                                is BatchDownloadSlot.Downloaded -> {
                                    val item = slot.photo
                                    val wasAlreadyRestored = tracker.isRestoredMasterHash(item.hash)
                                    tracker.markRestoredOriginal(null, item.hash)
                                    try {
                                        val savedId = mediaService.saveRestoredOriginalToGallery(
                                            file = slot.file,
                                            isVideo = item.isVideo,
                                            originalFilename = item.originalName,
                                            creationDateMs = item.parsedCreationDateMs,
                                            beforePublishPending = { pendingUri ->
                                                tracker.markRestoredOriginal(pendingUri, item.hash)
                                            }
                                        )
                                        tracker.markRestoredOriginal(savedId, item.hash)
                                        succeeded.incrementAndGet()
                                        succeededHashes.add(item.hash)
                                        pendingProtectHashes.add(item.hash)
                                    } catch (c: CancellationException) {
                                        if (!wasAlreadyRestored) tracker.clearRestoredProtection(item.hash)
                                        throw c
                                    } catch (_: Exception) {
                                        if (!wasAlreadyRestored) tracker.clearRestoredProtection(item.hash)
                                        failed.incrementAndGet()
                                    } finally {
                                        runCatching { slot.cleanupDir?.deleteRecursively() }
                                    }
                                    val done = completed.incrementAndGet()
                                    onItemComplete(
                                        BatchRestoreProgress(
                                            completed = done,
                                            total = totalCount,
                                            currentName = item.originalName,
                                            updatedPhoto = null
                                        )
                                    )
                                    flushProtectChunk(force = false)
                                }
                            }
                        }
                    } finally {
                        buffer.stop()
                        producerJob.cancel()
                    }
                }
            }
        } catch (c: CancellationException) {
            cancelled = true
            throw c
        } finally {
            val ok = succeeded.get()
            val errCount = failed.get()
            val stoppedLowStorage = lowStorageHit.get()
            var deletedProxyCount = 0
            var pendingPrompt: com.photohub.compressor.media.CompressedProxyDeleteResult.NeedsSystemConfirmation? = null

            withContext(NonCancellable) {
                // Flush any remaining restored hashes in ONE batch protect call (runs even on cancel / low storage)
                if (pendingProtectHashes.isNotEmpty()) {
                    val remaining = pendingProtectHashes.toList()
                    pendingProtectHashes.clear()
                    runCatching {
                        client.setOriginalsProtectedBatch(
                            masterHashes = remaining,
                            protected = true,
                            notifyStore = true
                        )
                    }
                }

                if (deleteCompressedProxies) {
                    val cleanupHashes = succeededHashes
                        .map { it.trim().lowercase(Locale.ROOT) }
                        .filter { it.isNotEmpty() }
                        .toMutableSet()
                    if (!cancelled && !stoppedLowStorage) {
                        additionalProxyCleanupHashes
                            .map { it.trim().lowercase(Locale.ROOT) }
                            .filter { it.isNotEmpty() }
                            .let { cleanupHashes.addAll(it) }
                    }
                    if (cleanupHashes.isNotEmpty()) {
                        onPhaseChange?.invoke("Deleting compressed copies…")
                        val proxyIds = mediaService.findCompressedProxyAssetIds(tracker, cleanupHashes)
                        if (proxyIds.isNotEmpty()) {
                            when (val delRes = mediaService.deleteCompressedProxiesAfterRestore(tracker, proxyIds)) {
                                is com.photohub.compressor.media.CompressedProxyDeleteResult.Deleted -> {
                                    deletedProxyCount = delRes.deletedIds.size
                                }
                                is com.photohub.compressor.media.CompressedProxyDeleteResult.NeedsSystemConfirmation -> {
                                    deletedProxyCount = delRes.alreadyDeletedIds.size
                                    if (!cancelled) {
                                        pendingPrompt = delRes
                                    }
                                }
                            }
                        }
                    }
                }

                val msg = if (stoppedLowStorage) {
                    val proxyNote = if (deletedProxyCount > 0) " · Deleted $deletedProxyCount proxies" else ""
                    val autoNote = if (autoBackupDisabled) " · Auto Backup off" else ""
                    "Stopped: low phone storage (restored $ok$proxyNote)$autoNote."
                } else {
                    formatSummaryMessage(
                        ok = ok,
                        errCount = errCount,
                        cancelled = cancelled,
                        deletedProxyCount = deletedProxyCount,
                        awaitingDeleteConfirm = pendingPrompt != null,
                        autoBackupDisabled = autoBackupDisabled
                    )
                }
                bgManager.endRestorePause()
                onFinished(
                    BatchRestoreResult(
                        succeeded = ok,
                        failed = errCount,
                        cancelled = cancelled || stoppedLowStorage,
                        deletedProxyCount = deletedProxyCount,
                        proxyDeletePending = pendingPrompt,
                        summaryMessage = msg
                    )
                )
            }
        }
    }

    fun formatSummaryMessage(
        ok: Int,
        errCount: Int,
        cancelled: Boolean,
        deletedProxyCount: Int = 0,
        awaitingDeleteConfirm: Boolean = false,
        autoBackupDisabled: Boolean = false
    ): String {
        val proxyNote = when {
            awaitingDeleteConfirm && deletedProxyCount > 0 ->
                ", deleted $deletedProxyCount compressed copy(s), awaiting system confirm for remaining"
            awaitingDeleteConfirm ->
                "; confirm system prompt to delete compressed copies"
            deletedProxyCount > 0 ->
                " and deleted $deletedProxyCount compressed copy(s)"
            else -> ""
        }
        val base = when {
            cancelled -> "Stopped after restoring $ok original(s)$proxyNote."
            errCount > 0 && ok == 0 -> "Restore failed for $errCount item(s)."
            errCount > 0 -> "Restored $ok original(s) & protected them$proxyNote; $errCount failed."
            else -> "Restored $ok original(s) to Gallery & protected them$proxyNote."
        }
        return if (autoBackupDisabled) {
            "${base.removeSuffix(".")} · Auto Backup off."
        } else {
            base
        }
    }
}

data class ServerGalleryUiState(
    val photos: List<ServerPhoto> = emptyList(),
    val trashPhotos: List<ServerPhoto> = emptyList(),
    val trashCount: Int = 0,
    val trashBytes: Long = 0L,
    val isLoadingTrash: Boolean = false,
    val timeline: ServerTimelineData = ServerTimelineData(),
    val thumbnailCacheVersion: Long = 0L,
    val failedPreviewHashes: Set<String> = emptySet(),
    val isLoading: Boolean = false,
    val errorMessage: String? = null,
    val filterMode: ServerGalleryFilter = ServerGalleryFilter.ALL,
    val mediaTypeFilter: ServerMediaTypeFilter = ServerMediaTypeFilter.ALL,
    val timelineGrouping: ServerTimelineGrouping = ServerTimelineGrouping.DAY,
    val searchQuery: String = "",
    val selectedYearAnchor: String? = null,
    val userName: String = "",
    val serverStorage: ServerStorageInfo? = null,
    val isSelectionMode: Boolean = false,
    val selectedHashes: Set<String> = emptySet(),
    val locallyProtectedHashes: Set<String> = emptySet(),
    val isBatchProxying: Boolean = false,
    val batchCompleted: Int = 0,
    val batchTotal: Int = 0,
    val batchStatusText: String = "",
    val batchBannerMessage: String? = null,
    val isBatchRestoring: Boolean = false,
    val restoreCompleted: Int = 0,
    val restoreTotal: Int = 0,
    val restoreStatusText: String = "",
    val restoreBannerMessage: String? = null,
    val restoreConfirmRequest: BatchRestoreConfirmRequest? = null,
    val isBatchDeleting: Boolean = false,
    val isBatchUpdatingProtection: Boolean = false,
    val deleteBannerMessage: String? = null,
    val deleteConfirmTargets: List<ServerPhoto>? = null,
    val deleteConfirmIsPermanent: Boolean = false,
    val isRestoringBeforeEmptyTrash: Boolean = false,
    val activeAlbumFilter: ServerAlbum? = null,
    val activeAlbumHashes: Set<String> = emptySet(),
    val isResolvingPick: Boolean = false,
    val pickStatusText: String = "Preparing original…",
    val pickerErrorMessage: String? = null,
    val shareFileReady: File? = null,
    val mapData: PhotoMapResponse? = null,
    val isLoadingMap: Boolean = false,
    val isRescanningGps: Boolean = false,
    val selectedMapCluster: VisualMapCluster? = null,
    val mapFocusPhoto: ServerPhoto? = null,
    val mapStyle: String = "street"
) {
    val isViewingTrash: Boolean get() = mediaTypeFilter == ServerMediaTypeFilter.TRASH
    val activeSourcePhotos: List<ServerPhoto>
        get() = when {
            isViewingTrash -> trashPhotos
            activeAlbumFilter != null -> photos.filter { it.hash.lowercase(Locale.ROOT) in activeAlbumHashes }
            else -> photos
        }
    val unproxiedCount: Int get() = photos.count { it.needsProxy }
    val videoCount: Int get() = photos.count { it.isVideo }
    val photoCount: Int get() = (photos.size - videoCount).coerceAtLeast(0)
    val favoriteCount: Int get() = photos.count { it.isFavorited }
    val protectedCount: Int get() = photos.count { isRestoredOrProtected(it) }
    val totalServerBytes: Long get() = photos.sumOf { maxOf(0L, it.size) }
    val hasActiveFilter: Boolean
        get() = filterMode != ServerGalleryFilter.ALL ||
            mediaTypeFilter != ServerMediaTypeFilter.ALL ||
            activeAlbumFilter != null ||
            searchQuery.trim().isNotEmpty()
    val visiblePhotos: List<ServerPhoto> get() = timeline.sections.flatMap { it.photos }
    fun isRestoredOrProtected(photo: ServerPhoto): Boolean =
        photo.isProtectedOriginal || locallyProtectedHashes.contains(photo.hash.lowercase(Locale.ROOT))
    val unrestoredCount: Int get() = photos.count { !isRestoredOrProtected(it) }
}

data class PhotoDetailUiState(
    val photo: ServerPhoto,
    val isLocallyProtected: Boolean = false,
    val previewBitmap: Bitmap? = null,
    val videoFile: File? = null,
    val videoUri: Uri? = null,
    val isLoadingVideo: Boolean = false,
    val videoUnavailableNote: String? = null,
    val isBusy: Boolean = false,
    val busyLabel: String = "",
    val saveMessage: String? = null,
    val shareFileReady: File? = null,
    val createdShareLink: ShareLinkResult? = null
)

class ServerGalleryViewModel(application: Application) : AndroidViewModel(application) {
    private val context = application.applicationContext
    private val settings = AppSettings.getInstance(context)
    private val store = LocalProxyStore.getInstance(context)
    private val tracker = LocalProxyTracker.getInstance(context)
    private val syncManager = LocalProxySyncManager.getInstance(context)
    private val mediaService = MediaLibraryService(context)

    private val _uiState = MutableStateFlow(ServerGalleryUiState())
    val uiState: StateFlow<ServerGalleryUiState> = _uiState.asStateFlow()

    private val _detailState = MutableStateFlow<PhotoDetailUiState?>(null)
    val detailState: StateFlow<PhotoDetailUiState?> = _detailState.asStateFlow()

    private data class CachedGridThumb(
        val bitmap: Bitmap,
        val imageBitmap: ImageBitmap
    )

    // Bounded LRU thumbnail cache (max 1/8 JVM heap, capped at 48 MB) holding pre-wrapped ImageBitmaps
    // so Compose grid cells render directly without re-wrapping bitmaps or triggering root recompositions.
    private val thumbnailLruCache: LruCache<String, CachedGridThumb> = run {
        val maxKb = (Runtime.getRuntime().maxMemory() / 1024L).toInt()
        val cacheKb = minOf(maxKb / 8, 48 * 1024).coerceAtLeast(8 * 1024)
        object : LruCache<String, CachedGridThumb>(cacheKb) {
            override fun sizeOf(key: String, value: CachedGridThumb): Int =
                (value.bitmap.allocationByteCount / 1024).coerceAtLeast(1)
        }
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    private val localThumbDispatcher = Dispatchers.IO.limitedParallelism(4)

    @OptIn(ExperimentalCoroutinesApi::class)
    private val networkThumbDispatcher = Dispatchers.IO.limitedParallelism(3)

    fun getCachedThumbnail(hash: String): Bitmap? = thumbnailLruCache.get(hash.lowercase(Locale.ROOT))?.bitmap

    fun getCachedImageBitmap(hash: String): ImageBitmap? = thumbnailLruCache.get(hash.lowercase(Locale.ROOT))?.imageBitmap

    private fun putCachedThumbnail(hash: String, bmp: Bitmap): ImageBitmap {
        val img = bmp.asImageBitmap()
        thumbnailLruCache.put(hash.lowercase(Locale.ROOT), CachedGridThumb(bmp, img))
        return img
    }

    private var batchJob: Job? = null
    private var restoreJob: Job? = null
    private var speculativePrefetchJob: Job? = null
    private var reconcileJob: Job? = null
    private var gridPrefetchJob: Job? = null
    private var lastServerSyncElapsedMs: Long = 0L

    init {
        viewModelScope.launch {
            store.changes.collect {
                loadFromLocalStore()
            }
        }
        viewModelScope.launch {
            settings.state.collect { cfg ->
                _uiState.update { prev ->
                    prev.copy(
                        userName = cfg.userName,
                        serverStorage = cfg.serverStorage
                    )
                }
            }
        }
    }

    fun onEnterScreen() {
        loadFromLocalStore()
        loadPhotos()
        viewModelScope.launch {
            PhotoHubApiClient(context, settings).warmConnectionIfNeeded()
        }
    }

    private fun normHash(hash: String): String = hash.trim().lowercase(Locale.ROOT)

    private fun computeLocallyProtectedHashes(photos: List<ServerPhoto>): Set<String> =
        photos.asSequence()
            .map { normHash(it.hash) }
            .filter { it.isNotEmpty() && tracker.isRestoredMasterHash(it) }
            .toSet()

    fun refreshProtectedHashes() {
        val currentPhotos = _uiState.value.photos
        val protectedSet = computeLocallyProtectedHashes(currentPhotos)
        _uiState.update { it.copy(locallyProtectedHashes = protectedSet) }
    }

    fun loadFromLocalStore() {
        val cur = settings.current
        viewModelScope.launch(Dispatchers.IO) {
            val cached = store.cachedPhotos(cur.normalizedBaseUrl, cur.apiKeyCacheScope)
            val prevSnapshot = _uiState.value
            val nextPhotos = if (cached.isNotEmpty() || prevSnapshot.photos.isEmpty()) cached else prevSnapshot.photos
            val nextProtected = computeLocallyProtectedHashes(nextPhotos)
            val rebuilt = rebuildTimelineData(
                nextPhotos,
                prevSnapshot.filterMode,
                prevSnapshot.mediaTypeFilter,
                prevSnapshot.timelineGrouping,
                prevSnapshot.selectedYearAnchor,
                prevSnapshot.searchQuery,
                nextProtected
            )
            withContext(Dispatchers.Main) {
                _uiState.update { prev ->
                    val shouldBump = prev.photos.size != nextPhotos.size || prev.photos.firstOrNull()?.hash != nextPhotos.firstOrNull()?.hash
                    prev.copy(
                        photos = nextPhotos,
                        thumbnailCacheVersion = if (shouldBump) prev.thumbnailCacheVersion + 1L else prev.thumbnailCacheVersion,
                        locallyProtectedHashes = nextProtected,
                        timeline = rebuilt.first,
                        selectedYearAnchor = rebuilt.second
                    )
                }
            }
            if (nextPhotos.isNotEmpty()) {
                reconcileNativeGalleryAsync(nextPhotos, force = false)
            }
        }
    }

    private fun reconcileNativeGalleryAsync(photos: List<ServerPhoto>, force: Boolean) {
        if (photos.isEmpty()) return
        reconcileJob?.cancel()
        reconcileJob = viewModelScope.launch(Dispatchers.IO) {
            val linkedCount = mediaService.reconcileExistingNativeGalleryAssets(photos, force = force)
            if (!isActive) return@launch
            if (linkedCount > 0) {
                withContext(Dispatchers.Main) {
                    _uiState.update { prev ->
                        prev.copy(thumbnailCacheVersion = prev.thumbnailCacheVersion + 1L)
                    }
                }
            }
        }
    }

    fun syncIfStale(minIntervalMs: Long = 4_000L) {
        val state = _uiState.value
        if (state.isLoading || state.isBatchRestoring || state.isBatchDeleting || state.isBatchUpdatingProtection) return
        val now = android.os.SystemClock.elapsedRealtime()
        if (lastServerSyncElapsedMs > 0L && now - lastServerSyncElapsedMs < minIntervalMs) return
        loadPhotos()
    }

    fun reconcileCloudIfDirty() {
        if (syncManager.needsCloudRefresh.value) {
            syncManager.clearNeedsCloudRefresh()
            loadPhotos(silent = true)
        }
    }

    fun selectAlbum(album: ServerAlbum) {
        val initialHashes = album.hashes.map { it.lowercase(Locale.ROOT) }.toSet()
        _uiState.update { prev ->
            val filtered = prev.photos.filter { it.hash.lowercase(Locale.ROOT) in initialHashes }
            val rebuilt = rebuildTimelineData(
                filtered,
                prev.filterMode,
                ServerMediaTypeFilter.ALL,
                prev.timelineGrouping,
                prev.selectedYearAnchor,
                prev.searchQuery,
                prev.locallyProtectedHashes
            )
            prev.copy(
                mediaTypeFilter = ServerMediaTypeFilter.ALL,
                activeAlbumFilter = album,
                activeAlbumHashes = initialHashes,
                timeline = rebuilt.first,
                selectedYearAnchor = rebuilt.second
            )
        }
        viewModelScope.launch {
            runCatching { PhotoHubApiClient(context, settings).fetchAlbumDetail(album.id) }.getOrNull()?.let { (_, detailPhotos) ->
                val detailHashes = detailPhotos.map { it.hash.lowercase(Locale.ROOT) }.toSet()
                if (detailHashes.isNotEmpty() || initialHashes.isEmpty()) {
                    _uiState.update { prev ->
                        if (prev.activeAlbumFilter?.id != album.id) return@update prev
                        val filtered = prev.photos.filter { it.hash.lowercase(Locale.ROOT) in detailHashes }
                        val rebuilt = rebuildTimelineData(
                            filtered,
                            prev.filterMode,
                            prev.mediaTypeFilter,
                            prev.timelineGrouping,
                            prev.selectedYearAnchor,
                            prev.searchQuery,
                            prev.locallyProtectedHashes
                        )
                        prev.copy(
                            activeAlbumHashes = detailHashes,
                            timeline = rebuilt.first,
                            selectedYearAnchor = rebuilt.second
                        )
                    }
                }
            }
        }
    }

    fun clearAlbumFilter() {
        _uiState.update { prev ->
            val rebuilt = rebuildTimelineData(
                if (prev.isViewingTrash) prev.trashPhotos else prev.photos,
                prev.filterMode,
                prev.mediaTypeFilter,
                prev.timelineGrouping,
                prev.selectedYearAnchor,
                prev.searchQuery,
                prev.locallyProtectedHashes
            )
            prev.copy(
                activeAlbumFilter = null,
                activeAlbumHashes = emptySet(),
                timeline = rebuilt.first,
                selectedYearAnchor = rebuilt.second
            )
        }
    }

    fun notifyAddedToAlbum(albumName: String, addedCount: Int) {
        exitSelectionMode()
        _uiState.update { it.copy(deleteBannerMessage = "Added $addedCount item(s) to \"$albumName\".") }
    }

    fun countProxiedOnDevice(targets: List<ServerPhoto>): Int {
        return targets.count { photo ->
            if (photo.isProtectedOriginal || tracker.liveRestoredAssetId(photo.hash) != null) {
                false
            } else {
                photo.isProxiedOnDevice != false
            }
        }
    }

    fun restoreOriginalsBeforeEmptyingTrash(targets: List<ServerPhoto>) {
        if (_uiState.value.isRestoringBeforeEmptyTrash || targets.isEmpty()) return
        _uiState.update {
            it.copy(
                deleteConfirmTargets = null,
                deleteConfirmIsPermanent = false,
                isRestoringBeforeEmptyTrash = true,
                deleteBannerMessage = "Restoring 0 of ${targets.size} originals…"
            )
        }
        viewModelScope.launch {
            if (!mediaService.canWriteGallery()) {
                _uiState.update {
                    it.copy(
                        isRestoringBeforeEmptyTrash = false,
                        deleteBannerMessage = "Allow Gallery permission in Android Settings to restore originals. Trash was NOT emptied."
                    )
                }
                return@launch
            }
            val api = PhotoHubApiClient(context, settings)
            val restoredHashes = mutableListOf<String>()
            for ((idx, photo) in targets.withIndex()) {
                _uiState.update {
                    it.copy(deleteBannerMessage = "Restoring ${idx + 1} of ${targets.size} originals…")
                }
                val ok = runCatching {
                    val tempFile = api.downloadMasterToTempFile(photo.hash, photo.originalName)
                    val bgManager = BackgroundBackupManager.getInstance(context)
                    bgManager.beginRestorePause()
                    try {
                        val savedId = mediaService.saveRestoredOriginalToGallery(
                            file = tempFile,
                            isVideo = photo.isVideo,
                            originalFilename = photo.originalName,
                            creationDateMs = photo.parsedCreationDateMs,
                            beforePublishPending = { pendingUri ->
                                tracker.markRestoredOriginal(pendingUri, photo.hash)
                            }
                        )
                        tracker.markRestoredOriginal(savedId, photo.hash)
                        restoredHashes.add(photo.hash)
                    } finally {
                        bgManager.endRestorePause()
                        tempFile.delete()
                    }
                }
                if (ok.isFailure) {
                    val errMsg = ok.exceptionOrNull()?.localizedMessage ?: "Download failed"
                    _uiState.update {
                        it.copy(
                            isRestoringBeforeEmptyTrash = false,
                            deleteBannerMessage = "Stopped: could not restore \"${photo.originalName}\" ($errMsg). Trash was NOT emptied."
                        )
                    }
                    return@launch
                }
            }
            if (restoredHashes.isNotEmpty()) {
                runCatching {
                    api.setOriginalsProtectedBatch(
                        masterHashes = restoredHashes,
                        protected = true,
                        notifyStore = false
                    )
                }
            }
            _uiState.update {
                it.copy(
                    isRestoringBeforeEmptyTrash = false,
                    deleteBannerMessage = "Restored all ${restoredHashes.size} original(s) to Gallery. You can now safely empty Trash."
                )
            }
            loadTrashPhotos()
        }
    }

    fun loadPhotos(silent: Boolean = false) {
        if (_uiState.value.isLoading) return
        if (!silent) {
            _uiState.update { it.copy(isLoading = true) }
        }

        viewModelScope.launch {
            val client = PhotoHubApiClient(context, settings)
            val whoamiDeferred = async { runCatching { client.whoami() }.getOrNull() }
            try {
                // 1. Push any offline restore protections up to the server first
                client.flushPendingProtectionUploads()
                var latestTrashCount = _uiState.value.trashCount
                val fetched = client.fetchAllServerPhotos(sync = true) { partial, trashCount ->
                    latestTrashCount = trashCount
                    if (partial.size >= 300) {
                        val snap = _uiState.value
                        val source = if (snap.isViewingTrash) snap.trashPhotos else partial
                        val rebuilt = rebuildTimelineData(
                            source,
                            snap.filterMode,
                            snap.mediaTypeFilter,
                            snap.timelineGrouping,
                            snap.selectedYearAnchor,
                            snap.searchQuery,
                            snap.locallyProtectedHashes
                        )
                        _uiState.update { prev ->
                            prev.copy(
                                photos = partial,
                                trashCount = trashCount,
                                timeline = rebuilt.first,
                                selectedYearAnchor = rebuilt.second
                            )
                        }
                    }
                }
                val cur = settings.current
                // 2. Sync local protection locks with authoritative server state (clears items unlocked on webpage!)
                val protectedSet = withContext(Dispatchers.IO) {
                    tracker.syncProtectionStateFromServer(fetched)
                    store.savePhotos(fetched, cur.normalizedBaseUrl, cur.apiKeyCacheScope)
                    computeLocallyProtectedHashes(fetched)
                }
                val snap = _uiState.value
                val source = if (snap.isViewingTrash) snap.trashPhotos else fetched
                val rebuilt = withContext(Dispatchers.Default) {
                    rebuildTimelineData(
                        source,
                        snap.filterMode,
                        snap.mediaTypeFilter,
                        snap.timelineGrouping,
                        snap.selectedYearAnchor,
                        snap.searchQuery,
                        protectedSet
                    )
                }
                whoamiDeferred.await()?.let { who ->
                    who.gatewayUrl?.takeIf { it.isNotBlank() }?.let { gw ->
                        settings.applyServerGatewayUrl(gw, resetNodeIfChanged = false)
                    }
                    settings.updateServerCapabilities(who.storage, who.s3Enabled, who.plan)
                    settings.updateResolvedNode(
                        serverUrl = who.serverUrl.orEmpty(),
                        nodeId = who.nodeId,
                        folderName = who.userFolder,
                        email = who.email,
                        name = who.name
                    )
                }
                lastServerSyncElapsedMs = android.os.SystemClock.elapsedRealtime()
                _uiState.update { prev ->
                    prev.copy(
                        photos = fetched,
                        trashCount = latestTrashCount,
                        thumbnailCacheVersion = prev.thumbnailCacheVersion + 1L,
                        locallyProtectedHashes = protectedSet,
                        timeline = rebuilt.first,
                        selectedYearAnchor = rebuilt.second,
                        failedPreviewHashes = emptySet(),
                        errorMessage = null,
                        isLoading = false
                    )
                }
                if (_uiState.value.isViewingTrash) {
                    loadTrashPhotos()
                }
                // Run single-pass native Gallery reconcile & live-URI cache priming in background (non-blocking!).
                reconcileNativeGalleryAsync(fetched, force = false)
                syncManager.startPrefetchIfNeeded(fetched)
            } catch (err: ApiHttpException) {
                if (err.statusCode == 401) {
                    syncManager.cancel()
                    settings.signOut()
                }
                _uiState.update { it.copy(errorMessage = err.message, isLoading = false) }
            } catch (err: Exception) {
                if (err is java.io.IOException && settings.current.isSignedIn && settings.current.gatewayUrl != null) {
                    val beforeUrl = settings.current.normalizedBaseUrl.orEmpty()
                    com.photohub.compressor.auth.GoogleAuthManager.getInstance(context).refreshGatewayRouteAndStorage()
                    val afterUrl = settings.current.normalizedBaseUrl.orEmpty()
                    if (afterUrl.isNotBlank() && afterUrl != beforeUrl) {
                        _uiState.update { it.copy(errorMessage = null, isLoading = false) }
                        loadPhotos(silent = true)
                        return@launch
                    }
                }
                _uiState.update { it.copy(errorMessage = err.localizedMessage ?: "Offline", isLoading = false) }
            }
        }
    }

    fun setFilterMode(mode: ServerGalleryFilter) {
        _uiState.update { prev ->
            val rebuilt = rebuildTimelineData(
                prev.photos,
                mode,
                prev.mediaTypeFilter,
                prev.timelineGrouping,
                prev.selectedYearAnchor,
                prev.searchQuery,
                prev.locallyProtectedHashes
            )
            prev.copy(filterMode = mode, timeline = rebuilt.first, selectedYearAnchor = rebuilt.second)
        }
    }

    fun setMediaTypeFilter(media: ServerMediaTypeFilter) {
        _uiState.update { prev ->
            val source = if (media == ServerMediaTypeFilter.TRASH) prev.trashPhotos else prev.photos
            val rebuilt = rebuildTimelineData(
                source,
                prev.filterMode,
                media,
                prev.timelineGrouping,
                prev.selectedYearAnchor,
                prev.searchQuery,
                prev.locallyProtectedHashes
            )
            prev.copy(
                mediaTypeFilter = media,
                selectedHashes = emptySet(),
                timeline = rebuilt.first,
                selectedYearAnchor = rebuilt.second
            )
        }
        if (media == ServerMediaTypeFilter.TRASH) {
            loadTrashPhotos()
        } else if (media == ServerMediaTypeFilter.PROTECTED || media == ServerMediaTypeFilter.FAVORITES) {
            syncIfStale(minIntervalMs = 6_000L)
        }
    }

    fun loadTrashPhotos() {
        if (_uiState.value.isLoadingTrash) return
        _uiState.update { it.copy(isLoadingTrash = true) }
        viewModelScope.launch {
            try {
                val res = PhotoHubApiClient(context, settings).fetchTrashPhotos()
                _uiState.update { prev ->
                    val rebuilt = if (prev.isViewingTrash) {
                        rebuildTimelineData(
                            res.photos,
                            prev.filterMode,
                            prev.mediaTypeFilter,
                            prev.timelineGrouping,
                            prev.selectedYearAnchor,
                            prev.searchQuery,
                            prev.locallyProtectedHashes
                        )
                    } else {
                        prev.timeline to prev.selectedYearAnchor
                    }
                    prev.copy(
                        trashPhotos = res.photos,
                        trashCount = res.total,
                        trashBytes = res.trashBytes,
                        isLoadingTrash = false,
                        timeline = rebuilt.first,
                        selectedYearAnchor = rebuilt.second
                    )
                }
            } catch (err: Exception) {
                _uiState.update {
                    it.copy(
                        isLoadingTrash = false,
                        deleteBannerMessage = "Could not load Trash: ${err.localizedMessage}"
                    )
                }
            }
        }
    }

    fun setTimelineGrouping(grouping: ServerTimelineGrouping) {
        _uiState.update { prev ->
            val rebuilt = rebuildTimelineData(
                prev.activeSourcePhotos,
                prev.filterMode,
                prev.mediaTypeFilter,
                grouping,
                prev.selectedYearAnchor,
                prev.searchQuery,
                prev.locallyProtectedHashes
            )
            prev.copy(timelineGrouping = grouping, timeline = rebuilt.first, selectedYearAnchor = rebuilt.second)
        }
    }

    fun setSearchQuery(query: String) {
        _uiState.update { prev ->
            val rebuilt = rebuildTimelineData(
                prev.activeSourcePhotos,
                prev.filterMode,
                prev.mediaTypeFilter,
                prev.timelineGrouping,
                prev.selectedYearAnchor,
                query,
                prev.locallyProtectedHashes
            )
            prev.copy(searchQuery = query, timeline = rebuilt.first, selectedYearAnchor = rebuilt.second)
        }
    }

    fun clearFilters() {
        _uiState.update { prev ->
            val rebuilt = rebuildTimelineData(
                prev.photos,
                ServerGalleryFilter.ALL,
                ServerMediaTypeFilter.ALL,
                prev.timelineGrouping,
                prev.selectedYearAnchor,
                "",
                prev.locallyProtectedHashes
            )
            prev.copy(
                filterMode = ServerGalleryFilter.ALL,
                mediaTypeFilter = ServerMediaTypeFilter.ALL,
                searchQuery = "",
                timeline = rebuilt.first,
                selectedYearAnchor = rebuilt.second
            )
        }
    }

    fun selectYearAnchor(anchorId: String) {
        _uiState.update { it.copy(selectedYearAnchor = anchorId) }
    }

    private fun rebuildTimelineData(
        photos: List<ServerPhoto>,
        filterMode: ServerGalleryFilter,
        mediaTypeFilter: ServerMediaTypeFilter,
        grouping: ServerTimelineGrouping,
        existingAnchor: String?,
        searchQuery: String = _uiState.value.searchQuery,
        locallyProtectedHashes: Set<String> = _uiState.value.locallyProtectedHashes
    ): Pair<ServerTimelineData, String?> {
        val data = ServerTimelineBuilder.build(
            photos = photos,
            filterMode = filterMode,
            mediaTypeFilter = mediaTypeFilter,
            grouping = grouping,
            searchQuery = searchQuery,
            locallyProtectedHashes = locallyProtectedHashes
        )
        val nextAnchor = if (existingAnchor != null && data.years.any { it.anchorId == existingAnchor }) {
            existingAnchor
        } else {
            data.years.firstOrNull()?.anchorId
        }
        return data to nextAnchor
    }

    /**
     * Loads a grid thumbnail directly for a single Compose cell with:
     * - O(1) RAM cache hit returning pre-wrapped [ImageBitmap]
     * - Hardware-cancellable MediaStore `loadThumbnail` via [CancellationSignal] (aborts immediately on fast fling!)
     * - Bounded concurrency (`localThumbDispatcher` / `networkThumbDispatcher`)
     * - ZERO root `_uiState` invalidations (only the calling cell updates!)
     */
    suspend fun loadGridThumbnail(photo: ServerPhoto): ImageBitmap? {
        getCachedImageBitmap(photo.hash)?.let { return it }

        // 1 & 2. Fast local path (Native Android Gallery -> App Disk Preview Cache) on bounded local dispatcher
        val localImg = withContext(localThumbDispatcher) {
            ensureActive()
            getCachedImageBitmap(photo.hash)?.let { return@withContext it }

            val cancelSignal = CancellationSignal()
            val cancelHandle = coroutineContext[Job]?.invokeOnCompletion { cause ->
                if (cause != null) cancelSignal.cancel()
            }
            val nativeBmp = try {
                mediaService.loadNativeGalleryThumbnail(
                    masterHash = photo.hash,
                    isVideo = photo.isVideo,
                    maxPixelSize = 256,
                    cancellationSignal = cancelSignal
                )
            } finally {
                cancelHandle?.dispose()
            }
            if (nativeBmp != null) {
                return@withContext putCachedThumbnail(photo.hash, nativeBmp)
            }

            ensureActive()
            val cachedBmp = store.decodeGridThumbnailBitmap(photo.hash, maxPixelSize = 256)
            if (cachedBmp != null) {
                return@withContext putCachedThumbnail(photo.hash, cachedBmp)
            }
            null
        }
        if (localImg != null) return localImg

        // 3. On-demand 360px SSD micro-thumbnail fallback (fast ~15 KB WebP/JPEG from server cache,
        //    including 1-frame poster extraction for newly uploaded videos; keeps LocalProxyStore full-res for Lightbox)
        return withContext(networkThumbDispatcher) {
            ensureActive()
            getCachedImageBitmap(photo.hash)?.let { return@withContext it }
            val client = PhotoHubApiClient(context, settings)
            val raw = runCatching { client.downloadPhotoPreviewData(photo.hash, size = "thumb") }.getOrNull()
                ?: return@withContext null
            ensureActive()
            val gridBmp = store.decodeGridThumbnailFromBytes(raw, maxPixelSize = 360) ?: return@withContext null
            putCachedThumbnail(photo.hash, gridBmp)
        }
    }

    /**
     * Lightweight lookahead prefetch for upcoming visible grid tiles from native Gallery / local disk cache only
     * (never triggers network downloads off-screen). Automatically cancels when scroll moves on.
     */
    fun prefetchLocalGridThumbnails(upcomingPhotos: List<ServerPhoto>) {
        val candidates = upcomingPhotos.filter { getCachedImageBitmap(it.hash) == null }.take(15)
        if (candidates.isEmpty()) return
        gridPrefetchJob?.cancel()
        gridPrefetchJob = viewModelScope.launch(localThumbDispatcher) {
            for (photo in candidates) {
                if (!isActive) break
                if (getCachedImageBitmap(photo.hash) != null) continue
                val signal = CancellationSignal()
                val handle = coroutineContext[Job]?.invokeOnCompletion { cause ->
                    if (cause != null) signal.cancel()
                }
                val bmp = try {
                    mediaService.loadNativeGalleryThumbnail(
                        masterHash = photo.hash,
                        isVideo = photo.isVideo,
                        maxPixelSize = 256,
                        cancellationSignal = signal
                    ) ?: store.decodeGridThumbnailBitmap(photo.hash, maxPixelSize = 256)
                } finally {
                    handle?.dispose()
                }
                if (bmp != null) {
                    putCachedThumbnail(photo.hash, bmp)
                }
            }
        }
    }

    fun startBatchProxy() {
        val targets = _uiState.value.photos.filter { it.needsProxy }
        if (_uiState.value.isBatchProxying || _uiState.value.isBatchRestoring || _uiState.value.isBatchDeleting || _uiState.value.isBatchUpdatingProtection || targets.isEmpty()) return

        batchJob?.cancel()
        _uiState.update {
            it.copy(
                isBatchProxying = true,
                batchBannerMessage = null,
                batchCompleted = 0,
                batchTotal = targets.size,
                batchStatusText = "Preparing…"
            )
        }

        batchJob = viewModelScope.launch {
            val client = PhotoHubApiClient(context, settings)
            val queue = Channel<ServerPhoto>(Channel.UNLIMITED)
            targets.forEach { queue.trySend(it) }
            queue.close()

            val videoSem = Semaphore(1)
            val succeeded = AtomicInteger(0)
            val failed = AtomicInteger(0)
            val completed = AtomicInteger(0)

            try {
                coroutineScope {
                    val workerCount = minOf(3, targets.size)
                    val workers = List(workerCount) {
                        launch(Dispatchers.Default) {
                            for (item in queue) {
                                if (!isActive) break
                                try {
                                    val updated = if (item.isVideo) {
                                        videoSem.withPermit { client.createAndRegisterProxy(item) }
                                    } else {
                                        client.createAndRegisterProxy(item)
                                    }
                                    applyUpdatedPhoto(updated)
                                    succeeded.incrementAndGet()
                                } catch (_: Exception) {
                                    failed.incrementAndGet()
                                }
                                val done = completed.incrementAndGet()
                                _uiState.update {
                                    it.copy(batchCompleted = done, batchStatusText = item.originalName)
                                }
                            }
                        }
                    }
                    workers.joinAll()
                }
            } finally {
                val ok = succeeded.get()
                val errCount = failed.get()
                val cancelled = !isActive
                _uiState.update { prev ->
                    val nextFilter = if (prev.unproxiedCount == 0 && prev.filterMode == ServerGalleryFilter.NEEDS_PROXY) {
                        ServerGalleryFilter.ALL
                    } else {
                        prev.filterMode
                    }
                    val rebuilt = rebuildTimelineData(
                        prev.photos,
                        nextFilter,
                        prev.mediaTypeFilter,
                        prev.timelineGrouping,
                        prev.selectedYearAnchor,
                        prev.searchQuery,
                        prev.locallyProtectedHashes
                    )
                    prev.copy(
                        isBatchProxying = false,
                        batchStatusText = "",
                        filterMode = nextFilter,
                        timeline = rebuilt.first,
                        selectedYearAnchor = rebuilt.second,
                        batchBannerMessage = when {
                            cancelled -> "Stopped after creating $ok proxy(s)."
                            errCount > 0 -> "Created $ok proxy(s); $errCount failed."
                            else -> "Created compressed proxies for all $ok item(s)."
                        }
                    )
                }
                if (ok > 0 && !cancelled) {
                    syncManager.startPrefetchIfNeeded(_uiState.value.photos)
                }
            }
        }
    }

    fun stopBatchProxy() {
        batchJob?.cancel()
    }

    fun dismissBatchBanner() {
        _uiState.update { it.copy(batchBannerMessage = null) }
    }

    fun applyUpdatedPhoto(updated: ServerPhoto) {
        viewModelScope.launch(Dispatchers.IO) {
            val previewBmp = store.decodeGridThumbnailBitmap(updated.hash, maxPixelSize = 320)
            if (previewBmp != null) {
                putCachedThumbnail(updated.hash, previewBmp)
            }
            val norm = normHash(updated.hash)
            val isLocProtected = tracker.isRestoredMasterHash(norm)
            withContext(Dispatchers.Main) {
                _uiState.update { prev ->
                    val nextPhotos = prev.photos.map {
                        if (it.hash.equals(updated.hash, ignoreCase = true)) updated else it
                    }
                    val nextLocallyProtected = if (isLocProtected) {
                        prev.locallyProtectedHashes + norm
                    } else {
                        prev.locallyProtectedHashes - norm
                    }
                    val rebuilt = rebuildTimelineData(
                        nextPhotos,
                        prev.filterMode,
                        prev.mediaTypeFilter,
                        prev.timelineGrouping,
                        prev.selectedYearAnchor,
                        prev.searchQuery,
                        nextLocallyProtected
                    )
                    prev.copy(
                        photos = nextPhotos,
                        thumbnailCacheVersion = prev.thumbnailCacheVersion + 1L,
                        locallyProtectedHashes = nextLocallyProtected,
                        failedPreviewHashes = prev.failedPreviewHashes - updated.hash,
                        timeline = rebuilt.first,
                        selectedYearAnchor = rebuilt.second
                    )
                }
            }
        }
    }

    fun resolvePickedGalleryUri(uri: Uri) {
        _uiState.update { it.copy(isResolvingPick = true, pickStatusText = "Matching selected item…") }
        viewModelScope.launch(Dispatchers.IO) {
            try {
                val resolver = OriginalMediaResolver(context, settings)
                val fetched = resolver.resolveAndFetchOriginal(
                    uri = uri,
                    onStage = { stage ->
                        _uiState.update { it.copy(pickStatusText = stage) }
                    }
                )
                withContext(Dispatchers.Main) {
                    _uiState.update { it.copy(isResolvingPick = false, shareFileReady = fetched.file) }
                }
            } catch (err: Exception) {
                withContext(Dispatchers.Main) {
                    _uiState.update {
                        it.copy(
                            isResolvingPick = false,
                            pickerErrorMessage = err.localizedMessage ?: "Download failed."
                        )
                    }
                }
            }
        }
    }

    fun clearPickerError() {
        _uiState.update { it.copy(pickerErrorMessage = null) }
    }

    fun clearShareFileReady() {
        _uiState.update { it.copy(shareFileReady = null) }
    }

    // MARK: - Detail Modal Actions

    fun openPhotoDetail(photo: ServerPhoto) {
        val initialBmp = getCachedThumbnail(photo.hash)
        _detailState.value = PhotoDetailUiState(
            photo = photo,
            isLocallyProtected = tracker.isRestoredMasterHash(photo.hash),
            previewBitmap = initialBmp
        )
        speculativePrefetchJob?.cancel()

        viewModelScope.launch(Dispatchers.IO) {
            // 1. Prefer crisp preview directly from Native Android Gallery (zero server fetch!)
            val nativeBmp = mediaService.loadNativeGalleryPreviewBitmap(photo.hash, photo.isVideo, maxPixelSize = 1600)
            if (nativeBmp != null) {
                _detailState.update { it?.copy(previewBitmap = nativeBmp) }
            } else if (!(photo.isVideo && photo.needsProxy)) {
                val cached = store.previewData(photo.hash)?.let {
                    BitmapFactory.decodeByteArray(it, 0, it.size)
                }
                val bmp = cached ?: if (initialBmp == null) {
                    runCatching {
                        val raw = PhotoHubApiClient(context, settings).downloadPhotoPreviewData(photo.hash)
                        store.cacheDownloadedPreview(raw, photo.hash)?.first
                    }.getOrNull()
                } else {
                    null
                }
                if (bmp != null) {
                    _detailState.update { it?.copy(previewBitmap = bmp) }
                }
            }

            if (photo.isVideo) {
                prepareDetailVideoProxy(photo)
            }
        }

        // Speculatively pre-fetch full-resolution originals for opened photos (<= 40 MB)
        // and short video clips (<= 15 MB) so Share Original or Restore completes immediately.
        val prefetchCap = if (photo.isVideo) SPECULATIVE_VIDEO_PREFETCH_MAX_BYTES else SPECULATIVE_PREFETCH_MAX_BYTES
        if (photo.size in 1L..prefetchCap) {
            speculativePrefetchJob = viewModelScope.launch(Dispatchers.IO) {
                runCatching {
                    OriginalDownloadCache.getOrFetchOriginal(
                        context = context,
                        apiClient = PhotoHubApiClient(context, settings),
                        masterHash = photo.hash,
                        preferredFilename = photo.originalName,
                        expectedSizeBytes = photo.size,
                        isVideo = photo.isVideo
                    )
                }
            }
        }
    }

    fun closePhotoDetail() {
        speculativePrefetchJob?.cancel()
        speculativePrefetchJob = null
        _detailState.value = null
    }

    fun clearDetailShareFile() {
        _detailState.update { it?.copy(shareFileReady = null) }
    }

    fun clearCreatedShareLink() {
        _detailState.update { it?.copy(createdShareLink = null) }
    }

    fun toggleFavoriteFromDetail() {
        val photo = _detailState.value?.photo ?: return
        val nextFav = !photo.isFavorited
        viewModelScope.launch {
            try {
                val updated = PhotoHubApiClient(context, settings).setPhotoFavorite(photo.hash, nextFav)
                applyUpdatedPhoto(updated)
                _detailState.update { cur ->
                    if (cur?.photo?.hash.equals(updated.hash, ignoreCase = true)) {
                        cur?.copy(
                            photo = updated,
                            saveMessage = if (nextFav) "Added to Favorites ♥" else "Removed from Favorites"
                        )
                    } else {
                        cur
                    }
                }
            } catch (err: Exception) {
                _detailState.update {
                    it?.copy(saveMessage = "Favorite update failed: ${err.localizedMessage}")
                }
            }
        }
    }

    fun createShareLinkFromDetail(title: String, expiresInHours: Int, passcode: String) {
        val photo = _detailState.value?.photo ?: return
        _detailState.update { it?.copy(isBusy = true, busyLabel = "Creating share link…", saveMessage = null, createdShareLink = null) }
        viewModelScope.launch {
            try {
                val link = PhotoHubApiClient(context, settings).createShareLink(
                    hashes = listOf(photo.hash),
                    title = title.ifBlank { photo.originalName },
                    expiresInHours = expiresInHours,
                    passcode = passcode
                )
                _detailState.update {
                    it?.copy(isBusy = false, busyLabel = "", createdShareLink = link)
                }
            } catch (err: Exception) {
                _detailState.update {
                    it?.copy(isBusy = false, busyLabel = "", saveMessage = "Share link failed: ${err.localizedMessage}")
                }
            }
        }
    }

    fun restorePhotoFromTrashDetail() {
        val photo = _detailState.value?.photo ?: return
        _detailState.update { it?.copy(isBusy = true, busyLabel = "Restoring from Trash…", saveMessage = null) }
        viewModelScope.launch {
            try {
                PhotoHubApiClient(context, settings).restoreServerPhotosFromTrash(listOf(photo.hash))
                _detailState.value = null
                _uiState.update { prev ->
                    val nextTrash = prev.trashPhotos.filterNot { it.hash.equals(photo.hash, ignoreCase = true) }
                    val rebuilt = if (prev.isViewingTrash) {
                        rebuildTimelineData(
                            nextTrash, prev.filterMode, prev.mediaTypeFilter, prev.timelineGrouping,
                            prev.selectedYearAnchor, prev.searchQuery, prev.locallyProtectedHashes
                        )
                    } else {
                        prev.timeline to prev.selectedYearAnchor
                    }
                    prev.copy(
                        trashPhotos = nextTrash,
                        trashCount = nextTrash.size,
                        timeline = rebuilt.first,
                        selectedYearAnchor = rebuilt.second,
                        deleteBannerMessage = "Restored ${photo.originalName} to Cloud library."
                    )
                }
                loadPhotos()
            } catch (err: Exception) {
                _detailState.update {
                    it?.copy(isBusy = false, busyLabel = "", saveMessage = "Restore failed: ${err.localizedMessage}")
                }
            }
        }
    }

    private suspend fun prepareDetailVideoProxy(photo: ServerPhoto) {
        // 1. Play straight from Native Android Gallery if already on device (zero server video download!)
        val nativeVideoUri = mediaService.findLiveNativeVideoUri(photo.hash)
        if (nativeVideoUri != null) {
            _detailState.update { it?.copy(videoUri = nativeVideoUri) }
            return
        }

        val existing = store.videoProxyFileIfExists(photo.hash)
        if (existing != null) {
            _detailState.update { it?.copy(videoFile = existing) }
            return
        }
        if (photo.needsProxy) return
        _detailState.update { it?.copy(isLoadingVideo = true) }
        try {
            val temp = PhotoHubApiClient(context, settings).downloadVideoProxyToTempFile(photo.hash)
            val saved = store.copyVideoProxy(temp, photo.hash)
            temp.delete()
            _detailState.update {
                it?.copy(videoFile = saved, isLoadingVideo = false)
            }
        } catch (_: Exception) {
            _detailState.update {
                it?.copy(
                    isLoadingVideo = false,
                    videoUnavailableNote = "No compressed video proxy on server yet. Tap Create Video Proxy below, or Share Original."
                )
            }
        }
    }

    fun createProxyForDetail() {
        val curDetail = _detailState.value ?: return
        val photo = curDetail.photo
        _detailState.update {
            it?.copy(
                isBusy = true,
                busyLabel = if (photo.isVideo) "Creating compressed MP4 video proxy…" else "Creating compressed proxy…",
                saveMessage = null,
                videoUnavailableNote = null
            )
        }
        viewModelScope.launch {
            try {
                val client = PhotoHubApiClient(context, settings)
                val updated = client.createAndRegisterProxy(photo)
                applyUpdatedPhoto(updated)
                val bmp = withContext(Dispatchers.IO) {
                    store.previewData(updated.hash)?.let { BitmapFactory.decodeByteArray(it, 0, it.size) }
                }
                val vidFile = if (updated.isVideo) store.videoProxyFileIfExists(updated.hash) else null
                _detailState.update {
                    it?.copy(
                        photo = updated,
                        previewBitmap = bmp ?: it.previewBitmap,
                        videoFile = vidFile ?: it.videoFile,
                        isBusy = false,
                        busyLabel = "",
                        saveMessage = "Compressed proxy created and stored on server & local cache."
                    )
                }
            } catch (err: Exception) {
                _detailState.update {
                    it?.copy(
                        isBusy = false,
                        busyLabel = "",
                        saveMessage = "Proxy creation failed: ${err.localizedMessage}"
                    )
                }
            }
        }
    }

    fun shareOriginalFromDetail() {
        val photo = _detailState.value?.photo ?: return
        _detailState.update { it?.copy(isBusy = true, busyLabel = "Fetching full-resolution original…", saveMessage = null) }
        viewModelScope.launch {
            try {
                val (file, _) = OriginalDownloadCache.getOrFetchOriginal(
                    context = context,
                    apiClient = PhotoHubApiClient(context, settings),
                    masterHash = photo.hash,
                    preferredFilename = photo.originalName,
                    expectedSizeBytes = photo.size,
                    isVideo = photo.isVideo,
                    onProgress = { down, total ->
                        val label = formatDetailProgressLabel("Fetching original…", down, total)
                        _detailState.update { it?.copy(busyLabel = label) }
                    }
                )
                _detailState.update {
                    it?.copy(isBusy = false, busyLabel = "", shareFileReady = file)
                }
            } catch (err: Exception) {
                _detailState.update {
                    it?.copy(isBusy = false, busyLabel = "", saveMessage = "Share failed: ${err.localizedMessage}")
                }
            }
        }
    }

    fun saveProxyToGalleryFromDetail() {
        val curDetail = _detailState.value ?: return
        val photo = curDetail.photo
        _detailState.update { it?.copy(isBusy = true, busyLabel = "Saving proxy to Gallery…", saveMessage = null) }
        viewModelScope.launch {
            if (!mediaService.canWriteGallery()) {
                _detailState.update {
                    it?.copy(isBusy = false, busyLabel = "", saveMessage = "Photos & Videos permission is required.")
                }
                return@launch
            }
            val alreadyInNativeGallery = withContext(Dispatchers.IO) {
                if (tracker.hasAnyLiveGalleryAsset(photo.hash)) return@withContext true
                val prefix = ProxyGenerator.proxyPrefixTag(photo.hash)
                val existingProxy = if (prefix.isNotEmpty()) mediaService.scanExistingProxyPrefixesInGallery()[prefix] else null
                if (existingProxy != null) {
                    tracker.markAsProxy(
                        assetId = existingProxy,
                        proxySha256 = photo.proxyHash.orEmpty(),
                        masterHash = photo.hash,
                        originalName = photo.originalName
                    )
                    return@withContext true
                }
                val existingOrig = mediaService.findMatchingOriginalAssetIdInGallery(photo)
                if (existingOrig != null) {
                    tracker.markUploadedOriginal(existingOrig, photo.hash)
                    return@withContext true
                }
                false
            }
            if (alreadyInNativeGallery) {
                _detailState.update {
                    it?.copy(isBusy = false, busyLabel = "", saveMessage = "Already in phone Gallery (duplicate avoided).")
                }
                return@launch
            }
            try {
                if (photo.isVideo) {
                    var videoFile = curDetail.videoFile ?: store.videoProxyFileIfExists(photo.hash)
                    var tempVid: File? = null
                    try {
                        if (videoFile == null && !photo.needsProxy) {
                            _detailState.update { it?.copy(busyLabel = "Downloading compressed MP4 proxy…") }
                            val dl = PhotoHubApiClient(context, settings).downloadVideoProxyToTempFile(photo.hash)
                            val cached = store.copyVideoProxy(dl, photo.hash)
                            if (cached != null) {
                                dl.delete()
                                videoFile = cached
                            } else {
                                tempVid = dl
                                videoFile = dl
                            }
                        }
                        if (videoFile != null) {
                            mediaService.saveServerProxyToGallery(photo, null, videoFile)
                            val sz = android.text.format.Formatter.formatFileSize(context, videoFile.length())
                            _detailState.update {
                                it?.copy(
                                    videoFile = videoFile,
                                    isBusy = false,
                                    busyLabel = "",
                                    saveMessage = "Saved compressed video proxy ($sz) to Gallery."
                                )
                            }
                            return@launch
                        }
                    } finally {
                        tempVid?.delete()
                    }
                }

                var imgData = store.previewData(photo.hash)
                if (imgData == null) {
                    _detailState.update { it?.copy(busyLabel = "Downloading compressed preview…") }
                    val raw = PhotoHubApiClient(context, settings).downloadPhotoPreviewData(photo.hash)
                    imgData = store.cacheDownloadedPreviewData(raw, photo.hash)
                }
                if (imgData == null) {
                    _detailState.update {
                        it?.copy(isBusy = false, busyLabel = "", saveMessage = "Preview not available yet.")
                    }
                    return@launch
                }
                mediaService.saveServerProxyToGallery(photo, imgData, null)
                val sz = android.text.format.Formatter.formatFileSize(context, imgData.size.toLong())
                _detailState.update {
                    it?.copy(isBusy = false, busyLabel = "", saveMessage = "Saved compressed proxy ($sz) to Gallery.")
                }
            } catch (err: Exception) {
                _detailState.update {
                    it?.copy(isBusy = false, busyLabel = "", saveMessage = "Failed: ${err.localizedMessage}")
                }
            }
        }
    }

    // MARK: - Selection & Batch / Restore All Actions

    fun canWriteGallery(): Boolean = mediaService.canWriteGallery()

    fun reportRestorePermissionDenied() {
        _uiState.update {
            it.copy(restoreBannerMessage = "Photos & Videos permission is required to save originals to Gallery.")
        }
    }

    fun enterSelectionMode(initialHash: String? = null) {
        val prev = _uiState.value
        if (prev.isBatchRestoring || prev.isBatchProxying || prev.isBatchDeleting || prev.isBatchUpdatingProtection || prev.activeSourcePhotos.isEmpty()) return
        val initial = initialHash?.let(::normHash)?.takeIf { it.isNotEmpty() }
        _uiState.update {
            it.copy(
                isSelectionMode = true,
                selectedHashes = if (initial != null) setOf(initial) else emptySet()
            )
        }
    }

    fun exitSelectionMode() {
        _uiState.update { it.copy(isSelectionMode = false, selectedHashes = emptySet()) }
    }

    fun togglePhotoSelection(hash: String) {
        val norm = normHash(hash)
        if (norm.isEmpty()) return
        _uiState.update { prev ->
            val next = if (norm in prev.selectedHashes) {
                prev.selectedHashes - norm
            } else {
                prev.selectedHashes + norm
            }
            prev.copy(selectedHashes = next)
        }
    }

    fun selectAllVisible() {
        _uiState.update { prev ->
            prev.copy(selectedHashes = prev.visiblePhotos.map { normHash(it.hash) }.toSet())
        }
    }

    fun clearSelection() {
        _uiState.update { it.copy(selectedHashes = emptySet()) }
    }

    fun toggleSectionSelection(sectionPhotos: List<ServerPhoto>) {
        if (sectionPhotos.isEmpty()) return
        val sectionHashes = sectionPhotos.map { normHash(it.hash) }.toSet()
        _uiState.update { prev ->
            val allSelected = sectionHashes.all { it in prev.selectedHashes }
            val next = if (allSelected) {
                prev.selectedHashes - sectionHashes
            } else {
                prev.selectedHashes + sectionHashes
            }
            prev.copy(selectedHashes = next)
        }
    }

    fun allowReproxySelected() {
        val state = _uiState.value
        if (state.isBatchRestoring || state.isBatchProxying || state.isBatchDeleting || state.isBatchUpdatingProtection || state.selectedHashes.isEmpty()) {
            return
        }
        val targets = state.photos.filter {
            normHash(it.hash) in state.selectedHashes && state.isRestoredOrProtected(it)
        }
        if (targets.isEmpty()) return
        val targetHashes = targets.map { normHash(it.hash) }
        val targetSet = targetHashes.toSet()

        _uiState.update {
            it.copy(
                isBatchUpdatingProtection = true,
                restoreBannerMessage = null,
                isSelectionMode = false,
                selectedHashes = emptySet()
            )
        }

        viewModelScope.launch {
            withContext(Dispatchers.IO) {
                for (h in targetHashes) {
                    tracker.clearRestoredProtection(h)
                }
            }
            try {
                val updatedPhotos = PhotoHubApiClient(context, settings).setOriginalsProtectedBatch(
                    masterHashes = targetHashes,
                    protected = false,
                    notifyStore = true
                )
                val updatedMap = updatedPhotos.associateBy { normHash(it.hash) }
                _uiState.update { prev ->
                    val nextPhotos = prev.photos.map { p ->
                        val k = normHash(p.hash)
                        updatedMap[k] ?: if (k in targetSet) p.copy(keepOriginalOnDevice = false) else p
                    }
                    val nextProtected = computeLocallyProtectedHashes(nextPhotos)
                    val rebuilt = rebuildTimelineData(
                        nextPhotos,
                        prev.filterMode,
                        prev.mediaTypeFilter,
                        prev.timelineGrouping,
                        prev.selectedYearAnchor,
                        prev.searchQuery,
                        nextProtected
                    )
                    prev.copy(
                        photos = nextPhotos,
                        locallyProtectedHashes = nextProtected,
                        timeline = rebuilt.first,
                        selectedYearAnchor = rebuilt.second,
                        isBatchUpdatingProtection = false,
                        restoreBannerMessage = "Unlocked ${targetHashes.size} item(s) — allowed to re-proxy."
                    )
                }
            } catch (err: ApiHttpException) {
                if (err.statusCode == 401) {
                    syncManager.cancel()
                    settings.signOut()
                }
                _uiState.update { prev ->
                    val nextProtected = computeLocallyProtectedHashes(prev.photos)
                    val rebuilt = rebuildTimelineData(
                        prev.photos,
                        prev.filterMode,
                        prev.mediaTypeFilter,
                        prev.timelineGrouping,
                        prev.selectedYearAnchor,
                        prev.searchQuery,
                        nextProtected
                    )
                    prev.copy(
                        locallyProtectedHashes = nextProtected,
                        timeline = rebuilt.first,
                        selectedYearAnchor = rebuilt.second,
                        isBatchUpdatingProtection = false,
                        restoreBannerMessage = "Allow re-proxy failed: ${err.message}"
                    )
                }
            } catch (err: Exception) {
                _uiState.update { prev ->
                    val nextProtected = computeLocallyProtectedHashes(prev.photos)
                    val rebuilt = rebuildTimelineData(
                        prev.photos,
                        prev.filterMode,
                        prev.mediaTypeFilter,
                        prev.timelineGrouping,
                        prev.selectedYearAnchor,
                        prev.searchQuery,
                        nextProtected
                    )
                    prev.copy(
                        locallyProtectedHashes = nextProtected,
                        timeline = rebuilt.first,
                        selectedYearAnchor = rebuilt.second,
                        isBatchUpdatingProtection = false,
                        restoreBannerMessage = "Allow re-proxy failed: ${err.localizedMessage ?: "Unknown error"}"
                    )
                }
            }
        }
    }

    fun requestRestoreSelected() {
        val state = _uiState.value
        if (state.isBatchRestoring || state.isBatchProxying || state.isBatchDeleting || state.isBatchUpdatingProtection || state.selectedHashes.isEmpty()) return
        val targets = state.photos.filter { normHash(it.hash) in state.selectedHashes }
        if (targets.isEmpty()) return
        openRestoreConfirm(
            title = "Restore Selected Originals",
            targets = targets,
            isRestoreAll = false
        )
    }

    fun requestDeleteSelected() {
        val state = _uiState.value
        if (state.isBatchRestoring || state.isBatchProxying || state.isBatchDeleting || state.isBatchUpdatingProtection || state.selectedHashes.isEmpty()) return
        val targets = state.activeSourcePhotos.filter { normHash(it.hash) in state.selectedHashes }
        if (targets.isEmpty()) return
        _uiState.update {
            it.copy(
                deleteConfirmTargets = targets,
                deleteConfirmIsPermanent = state.isViewingTrash
            )
        }
    }

    fun requestEmptyTrashAll() {
        val trash = _uiState.value.trashPhotos
        if (trash.isEmpty() || _uiState.value.isBatchDeleting) return
        _uiState.update {
            it.copy(
                deleteConfirmTargets = trash,
                deleteConfirmIsPermanent = true
            )
        }
    }

    fun restoreSelectedFromTrash() {
        val state = _uiState.value
        if (!state.isViewingTrash || state.selectedHashes.isEmpty() || state.isBatchDeleting) return
        val hashes = state.selectedHashes.toList()
        _uiState.update { it.copy(isBatchDeleting = true, isSelectionMode = false, selectedHashes = emptySet()) }
        viewModelScope.launch {
            try {
                val restored = PhotoHubApiClient(context, settings).restoreServerPhotosFromTrash(hashes)
                val restoredSet = restored.map { normHash(it) }.toSet()
                _uiState.update { prev ->
                    val nextTrash = prev.trashPhotos.filterNot { normHash(it.hash) in restoredSet }
                    val rebuilt = rebuildTimelineData(
                        nextTrash, prev.filterMode, prev.mediaTypeFilter, prev.timelineGrouping,
                        prev.selectedYearAnchor, prev.searchQuery, prev.locallyProtectedHashes
                    )
                    prev.copy(
                        trashPhotos = nextTrash,
                        trashCount = nextTrash.size,
                        isBatchDeleting = false,
                        timeline = rebuilt.first,
                        selectedYearAnchor = rebuilt.second,
                        deleteBannerMessage = "Restored ${restored.size} item(s) to Cloud library."
                    )
                }
                loadPhotos()
            } catch (err: Exception) {
                _uiState.update {
                    it.copy(isBatchDeleting = false, deleteBannerMessage = "Restore failed: ${err.localizedMessage}")
                }
            }
        }
    }

    fun dismissDeleteConfirm() {
        _uiState.update { it.copy(deleteConfirmTargets = null, deleteConfirmIsPermanent = false) }
    }

    fun dismissDeleteBanner() {
        _uiState.update { it.copy(deleteBannerMessage = null) }
    }

    fun executeDeleteSelected() {
        val targets = _uiState.value.deleteConfirmTargets ?: return
        val permanent = _uiState.value.deleteConfirmIsPermanent
        if (_uiState.value.isBatchDeleting || _uiState.value.isBatchRestoring || _uiState.value.isBatchProxying || _uiState.value.isBatchUpdatingProtection) return
        _uiState.update {
            it.copy(
                deleteConfirmTargets = null,
                deleteConfirmIsPermanent = false,
                isBatchDeleting = true,
                deleteBannerMessage = null,
                isSelectionMode = false,
                selectedHashes = emptySet()
            )
        }

        viewModelScope.launch {
            try {
                val api = PhotoHubApiClient(context, settings)
                if (permanent) {
                    val result = api.emptyServerTrash(targets.map { it.hash })
                    val removedSet = result.deleted.map { normHash(it) }.toSet()
                    val freedStr = android.text.format.Formatter.formatFileSize(context, result.freedBytes)
                    _uiState.update { prev ->
                        val nextTrash = prev.trashPhotos.filterNot { normHash(it.hash) in removedSet }
                        val rebuilt = if (prev.isViewingTrash) {
                            rebuildTimelineData(
                                nextTrash, prev.filterMode, prev.mediaTypeFilter, prev.timelineGrouping,
                                prev.selectedYearAnchor, prev.searchQuery, prev.locallyProtectedHashes
                            )
                        } else {
                            prev.timeline to prev.selectedYearAnchor
                        }
                        prev.copy(
                            trashPhotos = nextTrash,
                            trashCount = nextTrash.size,
                            isBatchDeleting = false,
                            timeline = rebuilt.first,
                            selectedYearAnchor = rebuilt.second,
                            deleteBannerMessage = "Permanently deleted ${result.deleted.size} item(s) (freed ~$freedStr)."
                        )
                    }
                } else {
                    val result = api.moveServerPhotosToTrash(targets.map { it.hash })
                    val removedSet = (result.deleted + result.missing).map { normHash(it) }.toSet()
                    applyDeletedHashes(removedSet)
                    val count = result.deleted.size
                    _uiState.update { prev ->
                        prev.copy(
                            trashCount = prev.trashCount + count,
                            isBatchDeleting = false,
                            deleteBannerMessage = "Moved $count item(s) to Trash (kept 30 days)."
                        )
                    }
                }
            } catch (err: ApiHttpException) {
                if (err.statusCode == 401) {
                    syncManager.cancel()
                    settings.signOut()
                }
                _uiState.update {
                    it.copy(isBatchDeleting = false, deleteBannerMessage = "Delete failed: ${err.message}")
                }
            } catch (err: Exception) {
                _uiState.update {
                    it.copy(
                        isBatchDeleting = false,
                        deleteBannerMessage = "Delete failed: ${err.localizedMessage ?: "Unknown error"}"
                    )
                }
            }
        }
    }

    fun deletePhotoFromDetail() {
        val photo = _detailState.value?.photo ?: return
        val isTrash = _uiState.value.isViewingTrash || photo.isTrashed
        _detailState.update {
            it?.copy(
                isBusy = true,
                busyLabel = if (isTrash) "Deleting permanently…" else "Moving to Trash…",
                saveMessage = null
            )
        }
        speculativePrefetchJob?.cancel()

        viewModelScope.launch {
            try {
                val api = PhotoHubApiClient(context, settings)
                if (isTrash) {
                    api.emptyServerTrash(listOf(photo.hash))
                    _detailState.value = null
                    _uiState.update { prev ->
                        val nextTrash = prev.trashPhotos.filterNot { it.hash.equals(photo.hash, ignoreCase = true) }
                        val rebuilt = if (prev.isViewingTrash) {
                            rebuildTimelineData(
                                nextTrash, prev.filterMode, prev.mediaTypeFilter, prev.timelineGrouping,
                                prev.selectedYearAnchor, prev.searchQuery, prev.locallyProtectedHashes
                            )
                        } else {
                            prev.timeline to prev.selectedYearAnchor
                        }
                        prev.copy(
                            trashPhotos = nextTrash,
                            trashCount = nextTrash.size,
                            timeline = rebuilt.first,
                            selectedYearAnchor = rebuilt.second,
                            deleteBannerMessage = "Permanently deleted ${photo.originalName}."
                        )
                    }
                } else {
                    api.moveServerPhotosToTrash(listOf(photo.hash))
                    applyDeletedHashes(setOf(normHash(photo.hash)))
                    _detailState.value = null
                    _uiState.update { prev ->
                        prev.copy(
                            trashCount = prev.trashCount + 1,
                            deleteBannerMessage = "Moved ${photo.originalName} to Trash (kept 30 days)."
                        )
                    }
                }
            } catch (err: ApiHttpException) {
                if (err.statusCode == 401) {
                    syncManager.cancel()
                    settings.signOut()
                }
                _detailState.update {
                    it?.copy(isBusy = false, busyLabel = "", saveMessage = "Delete failed: ${err.message}")
                }
            } catch (err: Exception) {
                _detailState.update {
                    it?.copy(
                        isBusy = false,
                        busyLabel = "",
                        saveMessage = "Delete failed: ${err.localizedMessage ?: "Unknown error"}"
                    )
                }
            }
        }
    }

    private fun applyDeletedHashes(removedHashes: Set<String>) {
        if (removedHashes.isEmpty()) return
        for (h in removedHashes) {
            thumbnailLruCache.remove(h.lowercase(Locale.ROOT))
        }
        _uiState.update { prev ->
            val nextPhotos = prev.photos.filterNot { normHash(it.hash) in removedHashes }
            val nextFailed = prev.failedPreviewHashes.filterNot { normHash(it) in removedHashes }.toSet()
            val nextSelected = prev.selectedHashes.filterNot { normHash(it) in removedHashes }.toSet()
            val nextProtected = prev.locallyProtectedHashes - removedHashes
            val rebuilt = rebuildTimelineData(
                nextPhotos,
                prev.filterMode,
                prev.mediaTypeFilter,
                prev.timelineGrouping,
                prev.selectedYearAnchor,
                prev.searchQuery,
                nextProtected
            )
            prev.copy(
                photos = nextPhotos,
                thumbnailCacheVersion = prev.thumbnailCacheVersion + 1L,
                failedPreviewHashes = nextFailed,
                selectedHashes = nextSelected,
                locallyProtectedHashes = nextProtected,
                timeline = rebuilt.first,
                selectedYearAnchor = rebuilt.second
            )
        }
    }

    private fun openRestoreConfirm(
        title: String,
        targets: List<ServerPhoto>,
        isRestoreAll: Boolean
    ) {
        val protectedSet = computeLocallyProtectedHashes(targets)
        val req = BatchRestorePlanner.buildConfirmRequest(
            title = title,
            targets = targets,
            locallyProtectedHashes = protectedSet,
            isRestoreAll = isRestoreAll
        )
        _uiState.update { it.copy(restoreConfirmRequest = req) }
    }

    fun dismissRestoreConfirm() {
        _uiState.update { it.copy(restoreConfirmRequest = null) }
    }

    fun executeRestoreConfirm(includeAlreadyRestored: Boolean = false) {
        val req = _uiState.value.restoreConfirmRequest ?: return
        _uiState.update { it.copy(restoreConfirmRequest = null) }
        val targets = BatchRestorePlanner.resolveExecutionTargets(req, includeAlreadyRestored)
        startBatchRestore(targets = targets, exitSelectionAfter = !req.isRestoreAll)
    }

    private fun startBatchRestore(
        targets: List<ServerPhoto>,
        exitSelectionAfter: Boolean
    ) {
        val curState = _uiState.value
        if (curState.isBatchRestoring || curState.isBatchProxying || curState.isBatchDeleting || curState.isBatchUpdatingProtection || targets.isEmpty()) return
        if (!mediaService.canWriteGallery()) {
            reportRestorePermissionDenied()
            return
        }

        restoreJob?.cancel()
        _uiState.update {
            it.copy(
                isBatchRestoring = true,
                restoreBannerMessage = null,
                restoreCompleted = 0,
                restoreTotal = targets.size,
                restoreStatusText = "Preparing…",
                isSelectionMode = if (exitSelectionAfter) false else it.isSelectionMode,
                selectedHashes = if (exitSelectionAfter) emptySet() else it.selectedHashes
            )
        }

        restoreJob = viewModelScope.launch {
            val client = PhotoHubApiClient(context, settings)
            BatchRestoreExecutor.runBatchRestore(
                context = context,
                client = client,
                mediaService = mediaService,
                tracker = tracker,
                targets = targets,
                onItemComplete = { progress ->
                    progress.updatedPhoto?.let { applyUpdatedPhoto(it) }
                    _uiState.update {
                        it.copy(restoreCompleted = progress.completed, restoreStatusText = progress.currentName)
                    }
                },
                onFinished = { result ->
                    val protectedSet = computeLocallyProtectedHashes(_uiState.value.photos)
                    _uiState.update { prev ->
                        prev.copy(
                            isBatchRestoring = false,
                            restoreStatusText = "",
                            locallyProtectedHashes = protectedSet,
                            restoreBannerMessage = result.summaryMessage
                        )
                    }
                }
            )
        }
    }

    fun stopBatchRestore() {
        restoreJob?.cancel()
    }

    fun dismissRestoreBanner() {
        _uiState.update { it.copy(restoreBannerMessage = null) }
    }

    private suspend fun restoreSinglePhotoToGallery(
        client: PhotoHubApiClient,
        photo: ServerPhoto,
        onProgress: ((Long, Long?) -> Unit)? = null
    ): Pair<ServerPhoto?, Long> {
        val (updated, fileSize) = BatchRestoreExecutor.restoreSinglePhotoToGallery(
            context = context,
            client = client,
            mediaService = mediaService,
            tracker = tracker,
            photo = photo,
            onProgress = onProgress
        )
        if (updated != null) {
            applyUpdatedPhoto(updated)
        }
        return updated to fileSize
    }

    fun restoreFullMasterFromDetail() {
        val photo = _detailState.value?.photo ?: return
        _detailState.update { it?.copy(isBusy = true, busyLabel = "Downloading full-resolution original…", saveMessage = null) }
        viewModelScope.launch {
            if (!mediaService.canWriteGallery()) {
                _detailState.update {
                    it?.copy(isBusy = false, busyLabel = "", saveMessage = "Photos & Videos permission is required.")
                }
                return@launch
            }
            val client = PhotoHubApiClient(context, settings)
            try {
                val (updated, fileSize) = restoreSinglePhotoToGallery(
                    client = client,
                    photo = photo,
                    onProgress = { down, total ->
                        val label = formatDetailProgressLabel("Downloading original…", down, total)
                        _detailState.update { it?.copy(busyLabel = label) }
                    }
                )
                refreshProtectedHashes()
                val sz = android.text.format.Formatter.formatFileSize(context, fileSize)
                _detailState.update {
                    it?.copy(
                        photo = updated ?: it.photo,
                        isLocallyProtected = true,
                        isBusy = false,
                        busyLabel = "",
                        saveMessage = "Restored original ($sz) to Gallery & protected it from re-proxying."
                    )
                }
            } catch (err: Exception) {
                _detailState.update {
                    it?.copy(isBusy = false, busyLabel = "", saveMessage = "Restore failed: ${err.localizedMessage}")
                }
            }
        }
    }

    private fun formatDetailProgressLabel(prefix: String, downloaded: Long, total: Long?): String {
        if (downloaded <= 0L && total == null) return prefix
        val downStr = android.text.format.Formatter.formatFileSize(context, downloaded)
        return if (total != null && total > 0L) {
            val totalStr = android.text.format.Formatter.formatFileSize(context, total)
            "$prefix ($downStr / $totalStr)"
        } else {
            "$prefix ($downStr)"
        }
    }

    companion object {
        private const val SPECULATIVE_PREFETCH_MAX_BYTES = 40L * 1024L * 1024L
        private const val SPECULATIVE_VIDEO_PREFETCH_MAX_BYTES = 15L * 1024L * 1024L
    }

    fun updateOriginalProtection(protected: Boolean) {
        val photo = _detailState.value?.photo ?: return
        _detailState.update {
            it?.copy(
                isBusy = true,
                busyLabel = if (protected) "Protecting original…" else "Allowing re-proxy…",
                saveMessage = null
            )
        }
        viewModelScope.launch {
            if (!protected) tracker.clearRestoredProtection(photo.hash)
            try {
                val updated = PhotoHubApiClient(context, settings).setOriginalProtected(photo.hash, protected)
                applyUpdatedPhoto(updated)
                _detailState.update {
                    it?.copy(
                        photo = updated,
                        isLocallyProtected = protected || tracker.isRestoredMasterHash(updated.hash),
                        isBusy = false,
                        busyLabel = "",
                        saveMessage = if (protected) {
                            "Protected: this original won't be auto re-proxied."
                        } else {
                            "Unlocked: this photo can be compressed into a proxy again."
                        }
                    )
                }
            } catch (err: Exception) {
                _detailState.update {
                    it?.copy(
                        isBusy = false,
                        busyLabel = "",
                        saveMessage = "Failed to update protection: ${err.localizedMessage}"
                    )
                }
            }
        }
    }

    fun loadPhotoMap(rescan: Boolean = false) {
        viewModelScope.launch {
            _uiState.update {
                it.copy(
                    isLoadingMap = !rescan,
                    isRescanningGps = rescan,
                    errorMessage = null
                )
            }
            try {
                val resp = PhotoHubApiClient(context, settings).fetchPhotoMap(rescan = rescan)
                _uiState.update {
                    it.copy(
                        mapData = resp,
                        isLoadingMap = false,
                        isRescanningGps = false
                    )
                }
            } catch (err: Exception) {
                _uiState.update {
                    it.copy(
                        isLoadingMap = false,
                        isRescanningGps = false,
                        errorMessage = err.localizedMessage ?: "Failed to load Photo Map"
                    )
                }
            }
        }
    }

    fun selectMapCluster(cluster: VisualMapCluster?) {
        _uiState.update { it.copy(selectedMapCluster = cluster) }
    }

    fun setMapStyle(style: String) {
        _uiState.update { it.copy(mapStyle = style) }
    }

    fun focusPhotoOnMap(photo: ServerPhoto) {
        closePhotoDetail()
        _uiState.update {
            it.copy(
                mediaTypeFilter = ServerMediaTypeFilter.MAP,
                mapFocusPhoto = photo
            )
        }
        if (_uiState.value.mapData == null) {
            loadPhotoMap(rescan = false)
        }
    }

    fun clearMapFocus() {
        _uiState.update { it.copy(mapFocusPhoto = null) }
    }
}
