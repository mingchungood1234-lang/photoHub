package com.photohub.compressor.media

import android.Manifest
import android.app.PendingIntent
import android.app.RecoverableSecurityException
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.IntentSender
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.MediaMetadataRetriever
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.CancellationSignal
import android.os.Environment
import android.os.SystemClock
import android.provider.MediaStore
import android.util.Size
import androidx.core.content.ContextCompat
import com.photohub.compressor.BuildConfig
import com.photohub.compressor.data.PhotoCandidate
import com.photohub.compressor.data.PhotoCompressionState
import com.photohub.compressor.data.ServerPhoto
import com.photohub.compressor.sync.BackupReconciliationBreakdown
import com.photohub.compressor.sync.BackupReconciliationCalculator
import com.photohub.compressor.sync.LocalProxyTracker
import com.photohub.compressor.sync.ReconciledProxyLink
import com.photohub.compressor.sync.ScannedLibraryItemDescriptor
import com.photohub.compressor.sync.ScannerPolicy
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.File
import java.io.IOException
import java.security.MessageDigest
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong

data class NativeGalleryScanSnapshot(
    val liveUris: Set<String>,
    val proxyPrefixes: Map<String, String>,
    val originalsMap: Map<String, String>
)

data class ExportedMaster(
    val file: File,
    val sha256: String,
    val sizeBytes: Long,
    val filename: String,
    val mimeType: String
)

enum class MediaAccessLevel {
    FULL_ACCESS,
    LIMITED_ACCESS,
    DENIED
}

sealed class TrashOrDeleteRequestResult {
    data class DeletedImmediately(val deletedIds: List<String>) : TrashOrDeleteRequestResult()
    data class NeedsSystemConfirmation(
        val intentSender: IntentSender,
        val targetIds: List<String>
    ) : TrashOrDeleteRequestResult()
}

class MediaLibraryService(private val context: Context) {

    fun currentAccessLevel(): MediaAccessLevel {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            val img = ContextCompat.checkSelfPermission(context, Manifest.permission.READ_MEDIA_IMAGES) == PackageManager.PERMISSION_GRANTED
            val vid = ContextCompat.checkSelfPermission(context, Manifest.permission.READ_MEDIA_VIDEO) == PackageManager.PERMISSION_GRANTED
            if (img && vid) return MediaAccessLevel.FULL_ACCESS
            val selectedOnly = ContextCompat.checkSelfPermission(context, Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED) == PackageManager.PERMISSION_GRANTED
            if (img || vid || selectedOnly) return MediaAccessLevel.LIMITED_ACCESS
            return MediaAccessLevel.DENIED
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val img = ContextCompat.checkSelfPermission(context, Manifest.permission.READ_MEDIA_IMAGES) == PackageManager.PERMISSION_GRANTED
            val vid = ContextCompat.checkSelfPermission(context, Manifest.permission.READ_MEDIA_VIDEO) == PackageManager.PERMISSION_GRANTED
            if (img && vid) return MediaAccessLevel.FULL_ACCESS
            if (img || vid) return MediaAccessLevel.LIMITED_ACCESS
            return MediaAccessLevel.DENIED
        }
        val read = ContextCompat.checkSelfPermission(context, Manifest.permission.READ_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED
        return if (read) MediaAccessLevel.FULL_ACCESS else MediaAccessLevel.DENIED
    }

    fun hasMediaLocationPermission(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return true
        return ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.ACCESS_MEDIA_LOCATION
        ) == PackageManager.PERMISSION_GRANTED
    }

    fun hasAllFilesAccess(): Boolean {
        if (!BuildConfig.ALLOW_ALL_FILES_ACCESS) return false
        return when {
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.R -> Environment.isExternalStorageManager()
            Build.VERSION.SDK_INT <= Build.VERSION_CODES.P ->
                ContextCompat.checkSelfPermission(context, Manifest.permission.WRITE_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED
            else -> false
        }
    }

    fun canSilentlyDeleteOriginals(): Boolean =
        BuildConfig.ALLOW_ALL_FILES_ACCESS && hasAllFilesAccess() && currentAccessLevel() != MediaAccessLevel.DENIED

    fun canWriteGallery(): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            return currentAccessLevel() != MediaAccessLevel.DENIED
        }
        val write = ContextCompat.checkSelfPermission(context, Manifest.permission.WRITE_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED
        return write && currentAccessLevel() != MediaAccessLevel.DENIED
    }

    fun permissionLabel(): String = when (currentAccessLevel()) {
        MediaAccessLevel.FULL_ACCESS -> "Full Access"
        MediaAccessLevel.LIMITED_ACCESS -> "Limited Access"
        MediaAccessLevel.DENIED -> "Denied"
    }

    fun scanExistingProxyPrefixesInGalleryAll(): Map<String, List<String>> {
        if (currentAccessLevel() == MediaAccessLevel.DENIED) return emptyMap()
        val resolver = context.contentResolver
        val collection = MediaStore.Files.getContentUri("external")
        val projection = arrayOf(
            MediaStore.Files.FileColumns._ID,
            MediaStore.Files.FileColumns.MEDIA_TYPE,
            MediaStore.MediaColumns.DISPLAY_NAME
        )
        val trashClause = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            " AND COALESCE(${MediaStore.MediaColumns.IS_TRASHED}, 0) = 0"
        } else {
            ""
        }
        val selection = "${MediaStore.Files.FileColumns.MEDIA_TYPE} IN (?, ?) AND ${MediaStore.MediaColumns.DISPLAY_NAME} LIKE ?$trashClause"
        val args = arrayOf(
            MediaStore.Files.FileColumns.MEDIA_TYPE_IMAGE.toString(),
            MediaStore.Files.FileColumns.MEDIA_TYPE_VIDEO.toString(),
            "${ProxyGenerator.PROXY_FILENAME_PREFIX}%"
        )

        val result = linkedMapOf<String, MutableList<String>>()
        runCatching {
            resolver.query(collection, projection, selection, args, null)?.use { cursor ->
                val idCol = cursor.getColumnIndexOrThrow(MediaStore.Files.FileColumns._ID)
                val typeCol = cursor.getColumnIndexOrThrow(MediaStore.Files.FileColumns.MEDIA_TYPE)
                val nameCol = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.DISPLAY_NAME)
                while (cursor.moveToNext()) {
                    val id = cursor.getLong(idCol)
                    val mediaType = cursor.getInt(typeCol)
                    val displayName = cursor.getString(nameCol) ?: continue
                    val prefix = ProxyGenerator.extractMasterHashPrefix(displayName) ?: continue
                    val contentUri = ContentUris.withAppendedId(
                        if (mediaType == MediaStore.Files.FileColumns.MEDIA_TYPE_VIDEO) {
                            MediaStore.Video.Media.EXTERNAL_CONTENT_URI
                        } else {
                            MediaStore.Images.Media.EXTERNAL_CONTENT_URI
                        },
                        id
                    )
                    result.getOrPut(prefix) { mutableListOf() }.add(contentUri.toString())
                }
            }
        }
        return result
    }

    fun scanExistingProxyPrefixesInGallery(): Map<String, String> =
        scanExistingProxyPrefixesInGalleryAll()
            .mapNotNull { (prefix, ids) -> ids.firstOrNull()?.let { prefix to it } }
            .toMap()

    private fun formatUtcDay(ms: Long): String {
        return UTC_DAY_FORMAT.get()!!.format(Date(ms))
    }

    private fun normalizeFilenameStem(rawName: String): String {
        val base = File(rawName).name.trim().lowercase(Locale.ROOT)
        val noExt = base.substringBeforeLast('.', base)
        return noExt.replace(Regex("""(?:\s*\(\d+\)|\s+copy|\s*-\s*copy)$"""), "").trim()
    }

    /**
     * Builds normalized match keys (`filename|size`, `stem|size`, `isVideo|size|day`, `filename|day`, `stem|day`)
     * to detect originals already sitting in Android MediaStore without hashing gigabytes of files,
     * including HEIC/JPG re-extensions and MediaStore ` (1)` collision suffixes.
     */
    fun originalMatchKeys(
        filename: String,
        creationDateMs: Long?,
        sizeBytes: Long? = null,
        isVideo: Boolean? = null
    ): List<String> {
        val base = File(filename).name.trim().lowercase(Locale.ROOT)
        if (base.isEmpty() || base.startsWith(ProxyGenerator.PROXY_FILENAME_PREFIX.lowercase(Locale.ROOT))) {
            return emptyList()
        }
        val stem = normalizeFilenameStem(base)
        val keys = mutableListOf<String>()
        if (sizeBytes != null && sizeBytes > 0L) {
            keys.add("sz:$base|$sizeBytes")
            if (stem.isNotEmpty()) {
                keys.add("szs:$stem|$sizeBytes")
            }
        }
        if (creationDateMs != null && creationDateMs > 0L) {
            val dayMs = 86_400_000L
            val d0 = formatUtcDay(creationDateMs)
            val dm = formatUtcDay(creationDateMs - dayMs)
            val dp = formatUtcDay(creationDateMs + dayMs)
            if (sizeBytes != null && sizeBytes > 0L && isVideo != null) {
                val kind = if (isVideo) "v" else "i"
                keys.add("szd:$kind|$sizeBytes|$d0")
                keys.add("szd:$kind|$sizeBytes|$dm")
                keys.add("szd:$kind|$sizeBytes|$dp")
            }
            keys.add("dt:$base|$d0")
            keys.add("dt:$base|$dm")
            keys.add("dt:$base|$dp")
            if (stem.isNotEmpty()) {
                keys.add("dts:$stem|$d0")
                keys.add("dts:$stem|$dm")
                keys.add("dts:$stem|$dp")
            }
        } else {
            keys.add("nm:$base")
            if (stem.isNotEmpty()) {
                keys.add("nms:$stem")
            }
        }
        return keys
    }

    /**
     * Scans native Android MediaStore metadata for existing non-proxy originals so Cloud can load
     * straight from Gallery and sync/Save Proxy/Restore never creates duplicate media on the phone.
     */
    fun scanExistingOriginalMapInGallery(): Map<String, String> {
        if (currentAccessLevel() == MediaAccessLevel.DENIED) return emptyMap()
        val resolver = context.contentResolver
        val collection = MediaStore.Files.getContentUri("external")
        val projection = arrayOf(
            MediaStore.Files.FileColumns._ID,
            MediaStore.Files.FileColumns.MEDIA_TYPE,
            MediaStore.MediaColumns.DISPLAY_NAME,
            MediaStore.MediaColumns.SIZE,
            MediaStore.MediaColumns.DATE_TAKEN,
            MediaStore.MediaColumns.DATE_ADDED
        )
        val trashClause = when {
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.R ->
                " AND COALESCE(${MediaStore.MediaColumns.IS_TRASHED}, 0) = 0 AND COALESCE(${MediaStore.MediaColumns.IS_PENDING}, 0) = 0"
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ->
                " AND COALESCE(${MediaStore.MediaColumns.IS_PENDING}, 0) = 0"
            else -> ""
        }
        val selection = "${MediaStore.Files.FileColumns.MEDIA_TYPE} IN (?, ?)$trashClause"
        val args = arrayOf(
            MediaStore.Files.FileColumns.MEDIA_TYPE_IMAGE.toString(),
            MediaStore.Files.FileColumns.MEDIA_TYPE_VIDEO.toString()
        )
        val proxyPrefixLower = ProxyGenerator.PROXY_FILENAME_PREFIX.lowercase(Locale.ROOT)
        val tracker = LocalProxyTracker.getInstance(context)
        val map = HashMap<String, String>(512)

        runCatching {
            resolver.query(collection, projection, selection, args, null)?.use { cursor ->
                val idCol = cursor.getColumnIndexOrThrow(MediaStore.Files.FileColumns._ID)
                val typeCol = cursor.getColumnIndexOrThrow(MediaStore.Files.FileColumns.MEDIA_TYPE)
                val nameCol = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.DISPLAY_NAME)
                val sizeCol = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.SIZE)
                val takenCol = cursor.getColumnIndex(MediaStore.MediaColumns.DATE_TAKEN)
                val addedCol = cursor.getColumnIndex(MediaStore.MediaColumns.DATE_ADDED)
                while (cursor.moveToNext()) {
                    val displayName = cursor.getString(nameCol)?.trim() ?: continue
                    val base = File(displayName).name.lowercase(Locale.ROOT)
                    if (base.isEmpty() || base.startsWith(proxyPrefixLower)) continue
                    val id = cursor.getLong(idCol)
                    val mediaType = cursor.getInt(typeCol)
                    val isVideo = (mediaType == MediaStore.Files.FileColumns.MEDIA_TYPE_VIDEO)
                    val uriStr = ContentUris.withAppendedId(
                        if (isVideo) {
                            MediaStore.Video.Media.EXTERNAL_CONTENT_URI
                        } else {
                            MediaStore.Images.Media.EXTERNAL_CONTENT_URI
                        },
                        id
                    ).toString()
                    if (tracker.isKnownProxy(uriStr)) continue
                    val size = cursor.getLong(sizeCol)
                    val takenMs = if (takenCol >= 0) cursor.getLong(takenCol) else 0L
                    val addedSec = if (addedCol >= 0) cursor.getLong(addedCol) else 0L
                    val effectiveMs = when {
                        takenMs > 0L -> takenMs
                        addedSec > 0L -> addedSec * 1000L
                        else -> 0L
                    }
                    val stem = normalizeFilenameStem(base)
                    val kind = if (isVideo) "v" else "i"
                    if (size > 0L) {
                        map.putIfAbsent("sz:$base|$size", uriStr)
                        if (stem.isNotEmpty()) map.putIfAbsent("szs:$stem|$size", uriStr)
                    }
                    if (effectiveMs > 0L) {
                        val day = formatUtcDay(effectiveMs)
                        if (size > 0L) map.putIfAbsent("szd:$kind|$size|$day", uriStr)
                        map.putIfAbsent("dt:$base|$day", uriStr)
                        if (stem.isNotEmpty()) map.putIfAbsent("dts:$stem|$day", uriStr)
                    }
                    map.putIfAbsent("nm:$base", uriStr)
                    if (stem.isNotEmpty()) map.putIfAbsent("nms:$stem", uriStr)
                }
            }
        }
        return map
    }

    fun findMatchingOriginalAssetIdInGallery(
        photo: ServerPhoto,
        precomputedOriginalMap: Map<String, String>? = null
    ): String? {
        val keys = originalMatchKeys(photo.originalName, photo.parsedCreationDateMs, photo.size, photo.isVideo)
        if (keys.isEmpty()) return null
        if (precomputedOriginalMap != null) {
            for (key in keys) {
                val found = precomputedOriginalMap[key]
                if (found != null) return found
            }
            return null
        }

        // Fast targeted SQL lookup for single-photo restores (avoids scanning tens of thousands of rows)
        val targetedMap = scanTargetedOriginalMapInGallery(photo.originalName, photo.size)
        if (targetedMap != null) {
            for (key in keys) {
                val found = targetedMap[key]
                if (found != null) return found
            }
            return null
        }

        val existing = scanExistingOriginalMapInGallery()
        for (key in keys) {
            val found = existing[key]
            if (found != null) return found
        }
        return null
    }

    /**
     * Fast SQL-filtered MediaStore lookup matching exact filename, stem prefix, or exact byte size.
     * Inspects only a handful of rows instead of the entire device gallery on single-photo restores.
     */
    private fun scanTargetedOriginalMapInGallery(filename: String, sizeBytes: Long): Map<String, String>? {
        if (currentAccessLevel() == MediaAccessLevel.DENIED) return emptyMap()
        val base = File(filename).name.trim()
        val stem = normalizeFilenameStem(base)
        if (base.isEmpty() && sizeBytes <= 0L) return null

        val resolver = context.contentResolver
        val collection = MediaStore.Files.getContentUri("external")
        val projection = arrayOf(
            MediaStore.Files.FileColumns._ID,
            MediaStore.Files.FileColumns.MEDIA_TYPE,
            MediaStore.MediaColumns.DISPLAY_NAME,
            MediaStore.MediaColumns.SIZE,
            MediaStore.MediaColumns.DATE_TAKEN,
            MediaStore.MediaColumns.DATE_ADDED
        )
        val trashClause = when {
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.R ->
                " AND COALESCE(${MediaStore.MediaColumns.IS_TRASHED}, 0) = 0 AND COALESCE(${MediaStore.MediaColumns.IS_PENDING}, 0) = 0"
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ->
                " AND COALESCE(${MediaStore.MediaColumns.IS_PENDING}, 0) = 0"
            else -> ""
        }

        val predicates = mutableListOf<String>()
        val args = mutableListOf(
            MediaStore.Files.FileColumns.MEDIA_TYPE_IMAGE.toString(),
            MediaStore.Files.FileColumns.MEDIA_TYPE_VIDEO.toString()
        )
        if (base.isNotEmpty()) {
            predicates.add("${MediaStore.MediaColumns.DISPLAY_NAME} = ?")
            args.add(base)
        }
        if (stem.length >= 4) {
            predicates.add("${MediaStore.MediaColumns.DISPLAY_NAME} LIKE ?")
            args.add("$stem%")
        }
        if (sizeBytes > 0L) {
            predicates.add("${MediaStore.MediaColumns.SIZE} = ?")
            args.add(sizeBytes.toString())
        }
        if (predicates.isEmpty()) return null

        val selection = "${MediaStore.Files.FileColumns.MEDIA_TYPE} IN (?, ?)$trashClause AND (${predicates.joinToString(" OR ")})"
        val proxyPrefixLower = ProxyGenerator.PROXY_FILENAME_PREFIX.lowercase(Locale.ROOT)
        val tracker = LocalProxyTracker.getInstance(context)
        val map = HashMap<String, String>(16)

        val ok = runCatching {
            resolver.query(collection, projection, selection, args.toTypedArray(), null)?.use { cursor ->
                val idCol = cursor.getColumnIndexOrThrow(MediaStore.Files.FileColumns._ID)
                val typeCol = cursor.getColumnIndexOrThrow(MediaStore.Files.FileColumns.MEDIA_TYPE)
                val nameCol = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.DISPLAY_NAME)
                val sizeCol = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.SIZE)
                val takenCol = cursor.getColumnIndex(MediaStore.MediaColumns.DATE_TAKEN)
                val addedCol = cursor.getColumnIndex(MediaStore.MediaColumns.DATE_ADDED)
                while (cursor.moveToNext()) {
                    val displayName = cursor.getString(nameCol)?.trim() ?: continue
                    val normBase = File(displayName).name.lowercase(Locale.ROOT)
                    if (normBase.isEmpty() || normBase.startsWith(proxyPrefixLower)) continue
                    val id = cursor.getLong(idCol)
                    val isVideo = (cursor.getInt(typeCol) == MediaStore.Files.FileColumns.MEDIA_TYPE_VIDEO)
                    val uriStr = ContentUris.withAppendedId(
                        if (isVideo) MediaStore.Video.Media.EXTERNAL_CONTENT_URI else MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                        id
                    ).toString()
                    if (tracker.isKnownProxy(uriStr)) continue
                    val sz = cursor.getLong(sizeCol)
                    val takenMs = if (takenCol >= 0) cursor.getLong(takenCol) else 0L
                    val addedSec = if (addedCol >= 0) cursor.getLong(addedCol) else 0L
                    val effectiveMs = when {
                        takenMs > 0L -> takenMs
                        addedSec > 0L -> addedSec * 1000L
                        else -> 0L
                    }
                    val rowStem = normalizeFilenameStem(normBase)
                    val kind = if (isVideo) "v" else "i"
                    if (sz > 0L) {
                        map.putIfAbsent("sz:$normBase|$sz", uriStr)
                        if (rowStem.isNotEmpty()) map.putIfAbsent("szs:$rowStem|$sz", uriStr)
                    }
                    if (effectiveMs > 0L) {
                        val day = formatUtcDay(effectiveMs)
                        if (sz > 0L) map.putIfAbsent("szd:$kind|$sz|$day", uriStr)
                        map.putIfAbsent("dt:$normBase|$day", uriStr)
                        if (rowStem.isNotEmpty()) map.putIfAbsent("dts:$rowStem|$day", uriStr)
                    }
                    map.putIfAbsent("nm:$normBase", uriStr)
                    if (rowStem.isNotEmpty()) map.putIfAbsent("nms:$rowStem", uriStr)
                }
            }
            true
        }.getOrDefault(false)
        return if (ok) map else null
    }

    /**
     * Checks if a live full-resolution original (never a compressed proxy) for [photo] already exists
     * in Android Gallery, so Restore never writes a second duplicate original copy onto the phone.
     */
    fun findExistingLiveOriginalUri(
        photo: ServerPhoto,
        tracker: LocalProxyTracker = LocalProxyTracker.getInstance(context),
        precomputedOriginalMap: Map<String, String>? = null
    ): String? {
        if (currentAccessLevel() == MediaAccessLevel.DENIED) return null
        tracker.liveRestoredAssetId(photo.hash)?.takeIf { !tracker.isKnownProxy(it) }?.let { return it }
        tracker.liveUploadedOriginalAssetId(photo.hash)?.takeIf { !tracker.isKnownProxy(it) }?.let { return it }
        return findMatchingOriginalAssetIdInGallery(photo, precomputedOriginalMap)?.takeIf { !tracker.isKnownProxy(it) }
    }

    /**
     * Single-pass MediaStore scan collecting:
     * 1. All live non-trashed image/video content URIs (`liveUris`) for O(1) liveness checks (zero N+1 Binder queries)
     * 2. Compressed proxy prefixes (`proxyPrefixes`)
     * 3. Non-proxy original match keys (`originalsMap`)
     */
    fun scanGallerySnapshotSinglePass(): NativeGalleryScanSnapshot {
        if (currentAccessLevel() == MediaAccessLevel.DENIED) {
            return NativeGalleryScanSnapshot(emptySet(), emptyMap(), emptyMap())
        }
        val resolver = context.contentResolver
        val collection = MediaStore.Files.getContentUri("external")
        val projection = arrayOf(
            MediaStore.Files.FileColumns._ID,
            MediaStore.Files.FileColumns.MEDIA_TYPE,
            MediaStore.MediaColumns.DISPLAY_NAME,
            MediaStore.MediaColumns.SIZE,
            MediaStore.MediaColumns.DATE_TAKEN,
            MediaStore.MediaColumns.DATE_ADDED
        )
        val trashClause = when {
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.R ->
                " AND COALESCE(${MediaStore.MediaColumns.IS_TRASHED}, 0) = 0 AND COALESCE(${MediaStore.MediaColumns.IS_PENDING}, 0) = 0"
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ->
                " AND COALESCE(${MediaStore.MediaColumns.IS_PENDING}, 0) = 0"
            else -> ""
        }
        val selection = "${MediaStore.Files.FileColumns.MEDIA_TYPE} IN (?, ?)$trashClause"
        val args = arrayOf(
            MediaStore.Files.FileColumns.MEDIA_TYPE_IMAGE.toString(),
            MediaStore.Files.FileColumns.MEDIA_TYPE_VIDEO.toString()
        )
        val proxyPrefixLower = ProxyGenerator.PROXY_FILENAME_PREFIX.lowercase(Locale.ROOT)
        val tracker = LocalProxyTracker.getInstance(context)
        val liveUris = HashSet<String>(512)
        val proxyPrefixes = HashMap<String, String>(128)
        val originalsMap = HashMap<String, String>(512)

        runCatching {
            resolver.query(collection, projection, selection, args, null)?.use { cursor ->
                val idCol = cursor.getColumnIndexOrThrow(MediaStore.Files.FileColumns._ID)
                val typeCol = cursor.getColumnIndexOrThrow(MediaStore.Files.FileColumns.MEDIA_TYPE)
                val nameCol = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.DISPLAY_NAME)
                val sizeCol = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.SIZE)
                val takenCol = cursor.getColumnIndex(MediaStore.MediaColumns.DATE_TAKEN)
                val addedCol = cursor.getColumnIndex(MediaStore.MediaColumns.DATE_ADDED)
                while (cursor.moveToNext()) {
                    val id = cursor.getLong(idCol)
                    val mediaType = cursor.getInt(typeCol)
                    val isVideo = (mediaType == MediaStore.Files.FileColumns.MEDIA_TYPE_VIDEO)
                    val uriStr = ContentUris.withAppendedId(
                        if (isVideo) {
                            MediaStore.Video.Media.EXTERNAL_CONTENT_URI
                        } else {
                            MediaStore.Images.Media.EXTERNAL_CONTENT_URI
                        },
                        id
                    ).toString()
                    liveUris.add(uriStr)

                    val displayName = cursor.getString(nameCol)?.trim() ?: continue
                    val base = File(displayName).name.lowercase(Locale.ROOT)
                    if (base.isEmpty()) continue

                    if (base.startsWith(proxyPrefixLower)) {
                        val prefix = ProxyGenerator.extractMasterHashPrefix(displayName)
                        if (prefix != null) {
                            proxyPrefixes.putIfAbsent(prefix, uriStr)
                        }
                        continue
                    }
                    if (tracker.isKnownProxy(uriStr)) continue

                    val size = cursor.getLong(sizeCol)
                    val takenMs = if (takenCol >= 0) cursor.getLong(takenCol) else 0L
                    val addedSec = if (addedCol >= 0) cursor.getLong(addedCol) else 0L
                    val effectiveMs = when {
                        takenMs > 0L -> takenMs
                        addedSec > 0L -> addedSec * 1000L
                        else -> 0L
                    }
                    val stem = normalizeFilenameStem(base)
                    val kind = if (isVideo) "v" else "i"
                    if (size > 0L) {
                        originalsMap.putIfAbsent("sz:$base|$size", uriStr)
                        if (stem.isNotEmpty()) originalsMap.putIfAbsent("szs:$stem|$size", uriStr)
                    }
                    if (effectiveMs > 0L) {
                        val day = formatUtcDay(effectiveMs)
                        if (size > 0L) originalsMap.putIfAbsent("szd:$kind|$size|$day", uriStr)
                        originalsMap.putIfAbsent("dt:$base|$day", uriStr)
                        if (stem.isNotEmpty()) originalsMap.putIfAbsent("dts:$stem|$day", uriStr)
                    }
                    originalsMap.putIfAbsent("nm:$base", uriStr)
                    if (stem.isNotEmpty()) originalsMap.putIfAbsent("nms:$stem", uriStr)
                }
            }
        }
        return NativeGalleryScanSnapshot(liveUris, proxyPrefixes, originalsMap)
    }

    /**
     * Reconciles server photos against native Android Gallery metadata in ONE single MediaStore scan
     * + ONE batched SharedPreferences flush, priming the lock-free live URI cache for instant scrolling.
     * Returns the number of newly linked native gallery items.
     */
    fun reconcileExistingNativeGalleryAssets(photos: List<ServerPhoto>, force: Boolean = false): Int {
        if (currentAccessLevel() == MediaAccessLevel.DENIED || photos.isEmpty()) return 0
        val now = SystemClock.elapsedRealtime()
        if (!force && now - LAST_RECONCILE_ELAPSED_MS.get() < 25_000L) {
            return 0
        }

        val tracker = LocalProxyTracker.getInstance(context)
        val snapshot = scanGallerySnapshotSinglePass()
        val confirmedLiveHashes = tracker.primeLiveUriCacheFromLiveSet(
            photos.map { it.hash },
            snapshot.liveUris
        )

        val newProxies = mutableListOf<ReconciledProxyLink>()
        val newOriginals = mutableListOf<Pair<String, String>>()

        for (photo in photos) {
            val normHash = photo.hash.trim().lowercase(Locale.ROOT)
            if (normHash in confirmedLiveHashes) continue

            val prefix = ProxyGenerator.proxyPrefixTag(photo.hash)
            val proxyUri = if (prefix.isNotEmpty()) snapshot.proxyPrefixes[prefix] else null
            if (proxyUri != null) {
                newProxies.add(
                    ReconciledProxyLink(
                        assetId = proxyUri,
                        proxySha256 = photo.proxyHash.orEmpty(),
                        masterHash = photo.hash,
                        originalName = photo.originalName
                    )
                )
                continue
            }
            val keys = originalMatchKeys(photo.originalName, photo.parsedCreationDateMs, photo.size, photo.isVideo)
            for (key in keys) {
                val origUri = snapshot.originalsMap[key]
                if (origUri != null) {
                    newOriginals.add(origUri to photo.hash)
                    break
                }
            }
        }

        val linkedCount = newProxies.size + newOriginals.size
        if (linkedCount > 0) {
            tracker.batchRecordReconciledLinks(newProxies, newOriginals)
        }
        LAST_RECONCILE_ELAPSED_MS.set(SystemClock.elapsedRealtime())
        return linkedCount
    }

    private fun loadThumbnailFromUri(
        uri: Uri,
        isVideo: Boolean,
        maxPixelSize: Int,
        cancellationSignal: CancellationSignal?
    ): Bitmap? {
        if (cancellationSignal?.isCanceled == true) return null
        return runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                context.contentResolver.loadThumbnail(uri, Size(maxPixelSize, maxPixelSize), cancellationSignal)
            } else if (isVideo) {
                val retriever = MediaMetadataRetriever()
                try {
                    retriever.setDataSource(context, uri)
                    retriever.getFrameAtTime(0L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
                } finally {
                    runCatching { retriever.release() }
                }
            } else {
                decodeSampledBitmapFromUri(uri, maxPixelSize, preferRgb565 = true)
            }
        }.getOrNull()
    }

    /**
     * Loads a fast local thumbnail directly from native Android Gallery (1 Binder IPC, no pre-query round-trip!)
     * with hardware-level [CancellationSignal] support so scrolling past off-screen tiles aborts immediately.
     */
    fun loadNativeGalleryThumbnail(
        masterHash: String,
        isVideo: Boolean,
        maxPixelSize: Int = 256,
        cancellationSignal: CancellationSignal? = null
    ): Bitmap? {
        if (currentAccessLevel() == MediaAccessLevel.DENIED) return null
        if (cancellationSignal?.isCanceled == true) return null
        val tracker = LocalProxyTracker.getInstance(context)
        if (tracker.isKnownMissingLiveGalleryUri(masterHash)) return null

        // Fast path: 1 direct MediaStore.loadThumbnail IPC using cached live URI (zero existence query!)
        val cachedUri = tracker.cachedLiveGalleryUri(masterHash)
        if (cachedUri != null) {
            val bmp = loadThumbnailFromUri(cachedUri, isVideo, maxPixelSize, cancellationSignal)
            if (bmp != null) return bmp
            if (cancellationSignal?.isCanceled == true) return null
            tracker.invalidateLiveUri(masterHash, cachedUri)
        }

        // Fallback: try tracked candidate URIs directly without extra ContentResolver.query IPC
        val candidates = tracker.candidateGalleryAssetUris(masterHash)
        if (candidates.isEmpty()) return null
        for (uri in candidates) {
            if (cancellationSignal?.isCanceled == true) return null
            if (uri == cachedUri) continue
            val bmp = loadThumbnailFromUri(uri, isVideo, maxPixelSize, cancellationSignal)
            if (bmp != null) {
                tracker.markLiveUriConfirmed(masterHash, uri)
                return bmp
            }
            if (cancellationSignal?.isCanceled == true) return null
        }

        if (cancellationSignal?.isCanceled != true) {
            tracker.markLiveUriMissing(masterHash)
        }
        return null
    }

    /**
     * Loads a crisp preview directly from native Android Gallery for the Cloud Lightbox with zero server download.
     */
    fun loadNativeGalleryPreviewBitmap(masterHash: String, isVideo: Boolean, maxPixelSize: Int = 1600): Bitmap? {
        if (currentAccessLevel() == MediaAccessLevel.DENIED) return null
        val tracker = LocalProxyTracker.getInstance(context)
        val uri = tracker.cachedLiveGalleryUri(masterHash) ?: tracker.liveGalleryAssetUri(masterHash) ?: return null
        return runCatching {
            if (isVideo) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    context.contentResolver.loadThumbnail(uri, Size(960, 960), null)
                } else {
                    val retriever = MediaMetadataRetriever()
                    try {
                        retriever.setDataSource(context, uri)
                        retriever.getFrameAtTime(0L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
                    } finally {
                        runCatching { retriever.release() }
                    }
                }
            } else {
                decodeSampledBitmapFromUri(uri, maxPixelSize, preferRgb565 = false)
            }
        }.getOrNull()
    }

    /**
     * Returns a live MediaStore video content URI if this video already exists in the phone's Gallery,
     * allowing ExoPlayer to play it immediately with zero server video-proxy download.
     */
    fun findLiveNativeVideoUri(masterHash: String): Uri? {
        if (currentAccessLevel() == MediaAccessLevel.DENIED) return null
        val tracker = LocalProxyTracker.getInstance(context)
        return tracker.cachedLiveGalleryUri(masterHash) ?: tracker.liveGalleryAssetUri(masterHash)
    }

    private fun decodeSampledBitmapFromUri(uri: Uri, maxPixelSize: Int, preferRgb565: Boolean): Bitmap? {
        val resolver = context.contentResolver
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        resolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, bounds) }
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        var sample = 1
        while (bounds.outWidth / (sample * 2) >= maxPixelSize && bounds.outHeight / (sample * 2) >= maxPixelSize) {
            sample *= 2
        }
        val opts = BitmapFactory.Options().apply {
            inSampleSize = sample
            inPreferredConfig = if (preferRgb565) Bitmap.Config.RGB_565 else Bitmap.Config.ARGB_8888
        }
        return resolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, opts) }
    }

    fun scanCandidates(
        tracker: LocalProxyTracker,
        knownServerPhotos: List<ServerPhoto> = emptyList(),
        maxResults: Int? = null,
        maxInspect: Int? = null,
        oldestFirst: Boolean = false,
        skipBackedUpOriginals: Boolean = false,
        policy: ScannerPolicy? = null
    ): List<PhotoCandidate> {
        if (currentAccessLevel() == MediaAccessLevel.DENIED) return emptyList()
        val effectivePolicy = policy ?: if (skipBackedUpOriginals) ScannerPolicy.AutoBackup else ScannerPolicy.AutoCompress

        val resolver = context.contentResolver
        val collection = MediaStore.Files.getContentUri("external")
        val projection = mutableListOf(
            MediaStore.Files.FileColumns._ID,
            MediaStore.Files.FileColumns.MEDIA_TYPE,
            MediaStore.MediaColumns.DISPLAY_NAME,
            MediaStore.MediaColumns.MIME_TYPE,
            MediaStore.MediaColumns.SIZE,
            MediaStore.MediaColumns.WIDTH,
            MediaStore.MediaColumns.HEIGHT,
            MediaStore.MediaColumns.DATE_ADDED,
            MediaStore.MediaColumns.DATE_TAKEN,
            MediaStore.MediaColumns.DURATION
        )

        val trashClause = when {
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.R ->
                " AND COALESCE(${MediaStore.MediaColumns.IS_TRASHED}, 0) = 0 AND COALESCE(${MediaStore.MediaColumns.IS_PENDING}, 0) = 0"
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ->
                " AND COALESCE(${MediaStore.MediaColumns.IS_PENDING}, 0) = 0"
            else -> ""
        }
        val selection = "(${MediaStore.Files.FileColumns.MEDIA_TYPE} = ? OR ${MediaStore.Files.FileColumns.MEDIA_TYPE} = ?)$trashClause"
        val args = arrayOf(
            MediaStore.Files.FileColumns.MEDIA_TYPE_IMAGE.toString(),
            MediaStore.Files.FileColumns.MEDIA_TYPE_VIDEO.toString()
        )
        val sortOrder = if (oldestFirst) {
            "${MediaStore.MediaColumns.DATE_TAKEN} ASC, ${MediaStore.MediaColumns.DATE_ADDED} ASC"
        } else {
            "${MediaStore.MediaColumns.DATE_ADDED} DESC"
        }

        val prefixToServer = mutableMapOf<String, ServerPhoto>()
        val hashToServer = mutableMapOf<String, ServerPhoto>()
        for (photo in knownServerPhotos) {
            hashToServer[photo.hash.lowercase()] = photo
            val tag = ProxyGenerator.proxyPrefixTag(photo.hash)
            if (tag.length >= 8) prefixToServer[tag] = photo
        }

        val candidates = mutableListOf<PhotoCandidate>()
        var inspectedNonTracked = 0
        var totalRowsScanned = 0
        var eligibleCount = 0

        val cursor = runCatching {
            resolver.query(collection, projection.toTypedArray(), selection, args, sortOrder)
        }.getOrNull() ?: resolver.query(
            collection,
            projection.toTypedArray(),
            selection,
            args,
            if (oldestFirst) "${MediaStore.MediaColumns.DATE_ADDED} ASC" else "${MediaStore.MediaColumns.DATE_ADDED} DESC"
        )

        cursor?.use { cursor ->
            val idCol = cursor.getColumnIndexOrThrow(MediaStore.Files.FileColumns._ID)
            val typeCol = cursor.getColumnIndexOrThrow(MediaStore.Files.FileColumns.MEDIA_TYPE)
            val nameCol = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.DISPLAY_NAME)
            val mimeCol = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.MIME_TYPE)
            val sizeCol = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.SIZE)
            val wCol = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.WIDTH)
            val hCol = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.HEIGHT)
            val addedCol = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.DATE_ADDED)
            val takenCol = cursor.getColumnIndex(MediaStore.MediaColumns.DATE_TAKEN)
            val durCol = cursor.getColumnIndex(MediaStore.MediaColumns.DURATION)

            while (cursor.moveToNext()) {
                if (totalRowsScanned >= 50_000) break
                if (maxInspect != null && inspectedNonTracked >= maxInspect) break
                if (maxResults != null && eligibleCount >= maxResults) break
                totalRowsScanned++

                val id = cursor.getLong(idCol)
                val mediaType = cursor.getInt(typeCol)
                val isVideo = (mediaType == MediaStore.Files.FileColumns.MEDIA_TYPE_VIDEO)
                val contentUri = ContentUris.withAppendedId(
                    if (isVideo) MediaStore.Video.Media.EXTERNAL_CONTENT_URI else MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                    id
                )
                val assetId = contentUri.toString()
                if (tracker.shouldSkipAsset(assetId, policy = effectivePolicy, skipBackedUpOriginals = skipBackedUpOriginals)) {
                    continue
                }
                val isRestoredOrig = tracker.isRestoredOriginal(assetId)
                val restoredHash = if (isRestoredOrig) tracker.restoredMasterHash(assetId) else null

                val displayName = cursor.getString(nameCol)
                    ?: if (isVideo) "Video_$id.mp4" else "Photo_$id.jpg"
                val sizeBytes = cursor.getLong(sizeCol)
                if (sizeBytes <= 0L) continue

                val mime = cursor.getString(mimeCol) ?: if (isVideo) "video/mp4" else "image/jpeg"
                val w = cursor.getInt(wCol)
                val h = cursor.getInt(hCol)
                val takenMs = if (takenCol >= 0 && !cursor.isNull(takenCol)) cursor.getLong(takenCol) else 0L
                val addedMs = cursor.getLong(addedCol) * 1000L
                val dateMs = (takenMs.takeIf { it > 0L } ?: addedMs).takeIf { it > 0L }
                val durMs = if (isVideo && durCol >= 0 && !cursor.isNull(durCol)) cursor.getLong(durCol) else 0L

                // 1. Tracked proxy in LocalProxyTracker (auto-detected & skipped cleanly)
                if (tracker.isKnownProxy(assetId)) {
                    continue
                }

                // 2. Filename prefix PHOTOHUB_PROXY_<prefix16>
                val proxyMatch = ProxyGenerator.extractMasterHashPrefix(displayName)
                if (proxyMatch != null) {
                    val matched = prefixToServer[proxyMatch]
                    tracker.markAsProxy(
                        assetId = assetId,
                        proxySha256 = matched?.proxyHash.orEmpty(),
                        masterHash = matched?.hash,
                        originalName = matched?.originalName ?: displayName
                    )
                    continue
                }

                inspectedNonTracked++

                // 3. Fast EXIF marker inspection on compact local images (handles renamed proxies)
                if (!isVideo && sizeBytes <= 4_000_000L && maxOf(w, h) <= 2400) {
                    val embeddedMaster = runCatching {
                        resolver.openInputStream(contentUri)?.use { stream ->
                            ProxyGenerator.extractEmbeddedProxyMasterHashFromStream(stream)
                        }
                    }.getOrNull()
                    if (embeddedMaster != null) {
                        val prefix = ProxyGenerator.proxyPrefixTag(embeddedMaster)
                        val matched = hashToServer[embeddedMaster.lowercase()] ?: prefixToServer[prefix]
                        val resolvedMaster = matched?.hash ?: embeddedMaster
                        tracker.markAsProxy(
                            assetId = assetId,
                            proxySha256 = matched?.proxyHash.orEmpty(),
                            masterHash = resolvedMaster,
                            originalName = matched?.originalName ?: displayName
                        )
                        continue
                    }
                }

                eligibleCount++
                candidates.add(
                    PhotoCandidate(
                        id = assetId,
                        mediaStoreId = id,
                        isVideo = isVideo,
                        durationMs = durMs,
                        filename = displayName,
                        mimeType = mime,
                        pixelWidth = w,
                        pixelHeight = h,
                        creationDateMs = dateMs,
                        estimatedBytes = sizeBytes,
                        state = PhotoCompressionState.Pending,
                        isSelected = false,
                        masterHash = restoredHash,
                        isBackedUpOnServer = isRestoredOrig,
                        isRestoredOriginal = isRestoredOrig
                    )
                )
            }
        }

        return candidates
    }

    /**
     * Scans Android MediaStore across all folders (images + videos) and computes a plain-language
     * reconciliation breakdown explaining phone count vs. backed-up copies, duplicates, waiting items,
     * zero-byte/pending files, and Android 14+ limited photo permission.
     */
    fun buildBackupReconciliationBreakdown(
        tracker: LocalProxyTracker,
        knownServerPhotos: List<ServerPhoto> = emptyList(),
        failedAssetIds: Set<String> = emptySet()
    ): BackupReconciliationBreakdown {
        val level = currentAccessLevel()
        if (level == MediaAccessLevel.DENIED) {
            return BackupReconciliationBreakdown()
        }
        val resolver = context.contentResolver
        val collection = MediaStore.Files.getContentUri("external")
        val projection = arrayOf(
            MediaStore.Files.FileColumns._ID,
            MediaStore.Files.FileColumns.MEDIA_TYPE,
            MediaStore.MediaColumns.DISPLAY_NAME,
            MediaStore.MediaColumns.SIZE
        )
        val trashClause = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            " AND COALESCE(${MediaStore.MediaColumns.IS_TRASHED}, 0) = 0"
        } else {
            ""
        }
        val pendingColNeeded = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
        val fullProjection = if (pendingColNeeded) {
            projection + MediaStore.MediaColumns.IS_PENDING
        } else {
            projection
        }
        val selection = "(${MediaStore.Files.FileColumns.MEDIA_TYPE} = ? OR ${MediaStore.Files.FileColumns.MEDIA_TYPE} = ?)$trashClause"
        val args = arrayOf(
            MediaStore.Files.FileColumns.MEDIA_TYPE_IMAGE.toString(),
            MediaStore.Files.FileColumns.MEDIA_TYPE_VIDEO.toString()
        )

        val descriptors = mutableListOf<ScannedLibraryItemDescriptor>()
        runCatching {
            resolver.query(collection, fullProjection, selection, args, null)?.use { cursor ->
                val idCol = cursor.getColumnIndexOrThrow(MediaStore.Files.FileColumns._ID)
                val typeCol = cursor.getColumnIndexOrThrow(MediaStore.Files.FileColumns.MEDIA_TYPE)
                val nameCol = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.DISPLAY_NAME)
                val sizeCol = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.SIZE)
                val pendingCol = if (pendingColNeeded) cursor.getColumnIndex(MediaStore.MediaColumns.IS_PENDING) else -1

                while (cursor.moveToNext()) {
                    val id = cursor.getLong(idCol)
                    val mediaType = cursor.getInt(typeCol)
                    val isVideo = (mediaType == MediaStore.Files.FileColumns.MEDIA_TYPE_VIDEO)
                    val assetId = ContentUris.withAppendedId(
                        if (isVideo) MediaStore.Video.Media.EXTERNAL_CONTENT_URI else MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                        id
                    ).toString()
                    val sizeBytes = cursor.getLong(sizeCol)
                    val isPending = pendingCol >= 0 && !cursor.isNull(pendingCol) && cursor.getInt(pendingCol) != 0
                    val displayName = cursor.getString(nameCol).orEmpty()
                    val tracked = tracker.shouldSkipAsset(assetId, policy = ScannerPolicy.AutoBackup, skipBackedUpOriginals = true)
                    val masterHash = if (tracked) tracker.anyMasterHash(assetId) else null
                    val proxyMatch = if (!tracked) ProxyGenerator.extractMasterHashPrefix(displayName) else null

                    descriptors.add(
                        ScannedLibraryItemDescriptor(
                            assetId = assetId,
                            isTrackedBackedUp = tracked,
                            trackedServerHash = masterHash,
                            isProxyFilenameMatch = proxyMatch != null,
                            proxyPrefixKey = proxyMatch,
                            isZeroByteOrPending = isPending || sizeBytes <= 0L,
                            isFailed = assetId in failedAssetIds
                        )
                    )
                }
            }
        }

        val serverFinishing = knownServerPhotos
            .filter { p ->
                val st = (p.storageState ?: "synced").lowercase(Locale.ROOT)
                st == "staged" || st == "syncing"
            }
            .map { it.hash.lowercase(Locale.ROOT) }
            .toSet()

        return BackupReconciliationCalculator.compute(
            items = descriptors,
            serverFinishingHashes = serverFinishing,
            isLimitedAccess = level == MediaAccessLevel.LIMITED_ACCESS
        )
    }

    fun fetchLiveAssetIds(assetIds: List<String>): List<Uri> {
        val live = mutableListOf<Uri>()
        for (raw in assetIds) {
            val uri = Uri.parse(raw)
            val exists = runCatching {
                context.contentResolver.query(
                    uri,
                    arrayOf(MediaStore.MediaColumns._ID),
                    null,
                    null,
                    null
                )?.use { it.moveToFirst() } ?: false
            }.getOrDefault(false)
            if (exists) live.add(uri)
        }
        return live
    }

    suspend fun loadThumbnail(uri: Uri, sizePx: Int = 200): Bitmap? = withContext(Dispatchers.IO) {
        runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                context.contentResolver.loadThumbnail(uri, Size(sizePx, sizePx), null)
            } else {
                val id = ContentUris.parseId(uri)
                @Suppress("DEPRECATION")
                MediaStore.Images.Thumbnails.getThumbnail(
                    context.contentResolver,
                    id,
                    MediaStore.Images.Thumbnails.MINI_KIND,
                    null
                )
            }
        }.getOrNull()
    }

    suspend fun exportOriginalMaster(candidate: PhotoCandidate): ExportedMaster = withContext(Dispatchers.IO) {
        val resolver = context.contentResolver
        val ext = candidate.filename.substringAfterLast('.', "").ifBlank {
            if (candidate.isVideo) "mp4" else "jpg"
        }
        val tempFile = File(context.cacheDir, "master_${UUID.randomUUID()}.$ext")
        val digest = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(1024 * 1024)
        var total = 0L

        try {
            var resolvedUri = candidate.contentUri
            // Re-resolve URI by mediaStoreId if cached URI is stale, and ensure IS_PENDING = 0
            if (!isMediaUriReady(resolvedUri)) {
                val reResolved = resolveLiveUriByMediaStoreId(candidate.mediaStoreId, candidate.isVideo)
                if (reResolved != null) {
                    resolvedUri = reResolved
                }
            }
            val input = openOriginalStreamWithFallback(resolver, resolvedUri)
                ?: run {
                    val alt = resolveLiveUriByMediaStoreId(candidate.mediaStoreId, candidate.isVideo)
                    if (alt != null) openOriginalStreamWithFallback(resolver, alt) else null
                }
                ?: throw IOException("Waiting for MediaStore — could not open original media stream.")

            input.use { stream ->
                tempFile.outputStream().use { out ->
                    while (true) {
                        val read = stream.read(buffer)
                        if (read <= 0) break
                        digest.update(buffer, 0, read)
                        out.write(buffer, 0, read)
                        total += read
                    }
                }
            }

            if (total <= 0L) throw IOException("Original media file was empty.")
            val shaHex = digest.digest().joinToString("") { "%02x".format(it) }
            ExportedMaster(
                file = tempFile,
                sha256 = shaHex,
                sizeBytes = total,
                filename = candidate.filename,
                mimeType = candidate.mimeType
            )
        } catch (err: Exception) {
            tempFile.delete()
            throw err
        }
    }

    fun openOriginalStreamWithFallback(
        resolver: android.content.ContentResolver,
        uri: Uri
    ) = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && hasMediaLocationPermission()) {
        val originalUri = runCatching { MediaStore.setRequireOriginal(uri) }.getOrNull()
        val openedOriginal = if (originalUri != null) {
            try {
                resolver.openInputStream(originalUri)
            } catch (_: SecurityException) {
                null
            } catch (_: UnsupportedOperationException) {
                null
            }
        } else {
            null
        }
        openedOriginal ?: resolver.openInputStream(uri)
    } else {
        resolver.openInputStream(uri)
    }

    private fun isMediaUriReady(uri: Uri): Boolean {
        return try {
            val proj = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                arrayOf(MediaStore.MediaColumns._ID, MediaStore.MediaColumns.IS_PENDING)
            } else {
                arrayOf(MediaStore.MediaColumns._ID)
            }
            context.contentResolver.query(uri, proj, null, null, null)?.use { c ->
                if (!c.moveToFirst()) return false
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    val pCol = c.getColumnIndex(MediaStore.MediaColumns.IS_PENDING)
                    if (pCol >= 0 && c.getInt(pCol) != 0) return false
                }
                true
            } ?: false
        } catch (_: Exception) {
            false
        }
    }

    private fun resolveLiveUriByMediaStoreId(mediaStoreId: Long, isVideo: Boolean): Uri? {
        if (mediaStoreId <= 0L) return null
        val primary = ContentUris.withAppendedId(
            if (isVideo) MediaStore.Video.Media.EXTERNAL_CONTENT_URI else MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
            mediaStoreId
        )
        if (isMediaUriReady(primary)) return primary
        val secondary = ContentUris.withAppendedId(
            if (isVideo) MediaStore.Images.Media.EXTERNAL_CONTENT_URI else MediaStore.Video.Media.EXTERNAL_CONTENT_URI,
            mediaStoreId
        )
        return if (isMediaUriReady(secondary)) secondary else null
    }

    suspend fun saveCompressedProxyToGallery(
        originalCandidate: PhotoCandidate,
        proxyFile: File,
        masterHash: String? = null,
        beforePublishPending: ((insertedUri: String) -> Unit)? = null
    ): String = galleryWriteMutex.withLock {
        if (!masterHash.isNullOrBlank()) {
            val tracker = LocalProxyTracker.getInstance(context)
            tracker.liveProxyAssetId(masterHash)?.let { return@withLock it }
            val prefix = ProxyGenerator.proxyPrefixTag(masterHash)
            if (prefix.isNotEmpty()) {
                scanExistingProxyPrefixesInGallery()[prefix]?.let { existingUri ->
                    tracker.markMasterHandledForPhotos(masterHash)
                    return@withLock existingUri
                }
            }
        }
        // Always creates a NEW MediaStore entry (IS_PENDING=1 -> persist -> IS_PENDING=0),
        // never overwrites restored originals or Motion Photos in-place.
        saveFileToGallery(
            file = proxyFile,
            isVideo = originalCandidate.isVideo,
            displayName = proxyFile.name,
            creationDateMs = originalCandidate.creationDateMs,
            beforePublishPending = beforePublishPending
        )
    }

    suspend fun saveServerProxyToGallery(
        photo: ServerPhoto,
        imageData: ByteArray?,
        videoFile: File?
    ): String = galleryWriteMutex.withLock {
        // Strict serialized duplicate guard: never insert a second copy into phone Gallery if ANY live copy
        // (restored original, uploaded original, synced proxy, or matching original) already exists.
        val tracker = LocalProxyTracker.getInstance(context)
        val existingTrackedUri = tracker.liveGalleryAssetUri(photo.hash)
        if (existingTrackedUri != null) {
            tracker.markMasterHandledForPhotos(photo.hash)
            return@withLock existingTrackedUri.toString()
        }
        val prefix = ProxyGenerator.proxyPrefixTag(photo.hash).ifEmpty { photo.hash.take(12) }
        val existingPrefixUri = scanExistingProxyPrefixesInGallery()[prefix]
        if (existingPrefixUri != null) {
            tracker.markAsProxy(
                assetId = existingPrefixUri,
                proxySha256 = photo.proxyHash.orEmpty(),
                masterHash = photo.hash,
                originalName = photo.originalName
            )
            return@withLock existingPrefixUri
        }
        val existingOrigUri = findMatchingOriginalAssetIdInGallery(photo)
        if (existingOrigUri != null) {
            tracker.markUploadedOriginal(existingOrigUri, photo.hash)
            tracker.markMasterHandledForPhotos(photo.hash)
            return@withLock existingOrigUri
        }

        val dateMs = photo.parsedCreationDateMs
        if (photo.isVideo) {
            val vid = videoFile ?: throw IOException("Missing video proxy file to save.")
            val name = "${ProxyGenerator.PROXY_FILENAME_PREFIX}$prefix.mp4"
            val actualSha = runCatching { ProxyGenerator.computeFileSha256(vid) }.getOrNull().orEmpty()
            val savedId = saveFileToGallery(vid, isVideo = true, displayName = name, creationDateMs = dateMs)
            LocalProxyTracker.getInstance(context).markAsProxy(
                assetId = savedId,
                proxySha256 = actualSha.ifBlank { photo.proxyHash.orEmpty() },
                masterHash = photo.hash,
                originalName = photo.originalName,
                additionalProxyHashes = listOfNotNull(photo.proxyHash)
            )
            savedId
        } else {
            val bytes = imageData ?: throw IOException("Missing image proxy bytes to save.")
            val name = "${ProxyGenerator.PROXY_FILENAME_PREFIX}$prefix.jpg"
            val tmp = File(context.cacheDir, name)
            try {
                tmp.writeBytes(bytes)
                ProxyGenerator.embedMasterHashExifMarker(tmp, photo.hash)
                val actualSha = runCatching { ProxyGenerator.computeFileSha256(tmp) }.getOrNull().orEmpty()
                val savedId = saveFileToGallery(tmp, isVideo = false, displayName = name, creationDateMs = dateMs)
                LocalProxyTracker.getInstance(context).markAsProxy(
                    assetId = savedId,
                    proxySha256 = actualSha.ifBlank { photo.proxyHash.orEmpty() },
                    masterHash = photo.hash,
                    originalName = photo.originalName,
                    additionalProxyHashes = listOfNotNull(photo.proxyHash)
                )
                savedId
            } finally {
                tmp.delete()
            }
        }
    }

    suspend fun saveRestoredOriginalToGallery(
        file: File,
        isVideo: Boolean,
        originalFilename: String,
        creationDateMs: Long?,
        expectedSizeBytes: Long? = null,
        beforePublishPending: ((insertedUri: String) -> Unit)? = null
    ): String = saveFileToGallery(
        file = file,
        isVideo = isVideo,
        displayName = originalFilename,
        creationDateMs = creationDateMs,
        expectedSizeBytes = expectedSizeBytes,
        beforePublishPending = beforePublishPending
    )

    fun isMediaUriLive(uriString: String): Boolean {
        if (uriString.isBlank()) return false
        return try {
            val uri = Uri.parse(uriString)
            context.contentResolver.query(
                uri,
                arrayOf(MediaStore.MediaColumns._ID),
                null,
                null,
                null
            )?.use { cursor -> cursor.moveToFirst() } ?: false
        } catch (_: Exception) {
            false
        }
    }

    fun isValidMediaFileHeader(file: File, isVideo: Boolean): Boolean {
        if (!file.exists() || file.length() < 4L) return false
        val head = ByteArray(16)
        val read = runCatching { file.inputStream().use { it.read(head) } }.getOrDefault(0)
        if (read < 4) return false
        val b = head.map { it.toInt() and 0xFF }
        if (isVideo) {
            return read >= 8 && b[4] == 0x66 && b[5] == 0x74 && b[6] == 0x79 && b[7] == 0x70
        }
        if (b[0] == 0xFF && b[1] == 0xD8 && b[2] == 0xFF) return true
        if (b[0] == 0x89 && b[1] == 0x50 && b[2] == 0x4E && b[3] == 0x47) return true
        if (read >= 8 && b[4] == 0x66 && b[5] == 0x74 && b[6] == 0x79 && b[7] == 0x70) return true
        if (read >= 12 && b[0] == 0x52 && b[1] == 0x49 && b[2] == 0x46 && b[3] == 0x46 &&
            b[8] == 0x57 && b[9] == 0x45 && b[10] == 0x42 && b[11] == 0x50
        ) return true
        return false
    }

    suspend fun saveRestoredDeviceProxyToGallery(
        file: File,
        isVideo: Boolean,
        displayName: String,
        creationDateMs: Long?,
        mimeType: String? = null,
        beforePublishPending: ((insertedUri: String) -> Unit)? = null
    ): String = withContext(Dispatchers.IO) {
        val tracker = LocalProxyTracker.getInstance(context)
        val resolver = context.contentResolver
        val inferred = mimeType?.takeIf { it.isNotBlank() } ?: ShareUtils.inferMimeType(file, fallbackName = displayName)
        val mime = if (isVideo) {
            if (inferred.startsWith("video/")) inferred else "video/mp4"
        } else {
            if (inferred.startsWith("image/")) inferred else "image/jpeg"
        }
        val collection = if (isVideo) {
            MediaStore.Video.Media.EXTERNAL_CONTENT_URI
        } else {
            MediaStore.Images.Media.EXTERNAL_CONTENT_URI
        }
        val orientationDegrees: Int? = if (!isVideo) {
            runCatching {
                when (androidx.exifinterface.media.ExifInterface(file).getAttributeInt(
                    androidx.exifinterface.media.ExifInterface.TAG_ORIENTATION,
                    androidx.exifinterface.media.ExifInterface.ORIENTATION_NORMAL
                )) {
                    androidx.exifinterface.media.ExifInterface.ORIENTATION_ROTATE_90 -> 90
                    androidx.exifinterface.media.ExifInterface.ORIENTATION_ROTATE_180 -> 180
                    androidx.exifinterface.media.ExifInterface.ORIENTATION_ROTATE_270 -> 270
                    else -> 0
                }
            }.getOrNull()
        } else null

        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, displayName)
            put(MediaStore.MediaColumns.MIME_TYPE, mime)
            if (creationDateMs != null && creationDateMs > 0L) {
                put(MediaStore.MediaColumns.DATE_TAKEN, creationDateMs)
            }
            if (!isVideo && orientationDegrees != null) {
                put(MediaStore.Images.ImageColumns.ORIENTATION, orientationDegrees)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val relDir = if (isVideo) {
                    "${Environment.DIRECTORY_MOVIES}/PhotoHub"
                } else {
                    "${Environment.DIRECTORY_PICTURES}/PhotoHub"
                }
                put(MediaStore.MediaColumns.RELATIVE_PATH, relDir)
                put(MediaStore.MediaColumns.IS_PENDING, 1)
            }
        }

        tracker.beginInFlightRestore()
        val insertedUri = try {
            resolver.insert(collection, values)
                ?: throw IOException("Could not create MediaStore entry in Gallery.")
        } catch (err: Exception) {
            tracker.endInFlightRestore()
            throw err
        }

        val uriStr = insertedUri.toString()
        tracker.suppressInFlightAsset(uriStr)

        try {
            val out = resolver.openOutputStream(insertedUri)
                ?: throw IOException("Could not open MediaStore output stream.")
            out.use { output ->
                file.inputStream().use { input ->
                    input.copyTo(output, bufferSize = 256 * 1024)
                }
            }
            // Persist tracker record BEFORE flipping IS_PENDING = 0 so observers/workers never see an untracked asset
            beforePublishPending?.invoke(uriStr)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val doneValues = ContentValues().apply {
                    put(MediaStore.MediaColumns.IS_PENDING, 0)
                    if (creationDateMs != null && creationDateMs > 0L) {
                        put(MediaStore.MediaColumns.DATE_TAKEN, creationDateMs)
                        put(MediaStore.MediaColumns.DATE_MODIFIED, creationDateMs / 1000L)
                    }
                }
                val combinedOk = runCatching {
                    resolver.update(insertedUri, doneValues, null, null)
                    true
                }.getOrDefault(false)
                if (!combinedOk) {
                    resolver.update(insertedUri, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
                }
            }
            uriStr
        } catch (err: Exception) {
            runCatching { resolver.delete(insertedUri, null, null) }
            throw err
        } finally {
            tracker.endInFlightRestore(uriStr)
        }
    }

    private suspend fun saveFileToGallery(
        file: File,
        isVideo: Boolean,
        displayName: String,
        creationDateMs: Long?,
        expectedSizeBytes: Long? = null,
        beforePublishPending: ((insertedUri: String) -> Unit)? = null
    ): String = withContext(Dispatchers.IO) {
        val tracker = LocalProxyTracker.getInstance(context)
        val resolver = context.contentResolver
        val sourceLength = file.length()
        if (sourceLength <= 0L) {
            throw IOException("Cannot save empty media file to Gallery.")
        }
        if (expectedSizeBytes != null && expectedSizeBytes > 0L && sourceLength != expectedSizeBytes) {
            throw IOException("Downloaded file size mismatch: expected $expectedSizeBytes bytes, got $sourceLength bytes.")
        }
        val inferred = ShareUtils.inferMimeType(file, fallbackName = displayName)
        val mime = if (isVideo) {
            if (inferred.startsWith("video/")) inferred else "video/mp4"
        } else {
            if (inferred.startsWith("image/")) inferred else "image/jpeg"
        }
        val collection = if (isVideo) {
            MediaStore.Video.Media.EXTERNAL_CONTENT_URI
        } else {
            MediaStore.Images.Media.EXTERNAL_CONTENT_URI
        }
        val orientationDegrees: Int? = if (!isVideo) {
            runCatching {
                when (androidx.exifinterface.media.ExifInterface(file).getAttributeInt(
                    androidx.exifinterface.media.ExifInterface.TAG_ORIENTATION,
                    androidx.exifinterface.media.ExifInterface.ORIENTATION_NORMAL
                )) {
                    androidx.exifinterface.media.ExifInterface.ORIENTATION_ROTATE_90 -> 90
                    androidx.exifinterface.media.ExifInterface.ORIENTATION_ROTATE_180 -> 180
                    androidx.exifinterface.media.ExifInterface.ORIENTATION_ROTATE_270 -> 270
                    else -> 0
                }
            }.getOrNull()
        } else null

        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, displayName)
            put(MediaStore.MediaColumns.MIME_TYPE, mime)
            if (creationDateMs != null && creationDateMs > 0L) {
                put(MediaStore.MediaColumns.DATE_TAKEN, creationDateMs)
            }
            if (!isVideo && orientationDegrees != null) {
                put(MediaStore.Images.ImageColumns.ORIENTATION, orientationDegrees)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val relDir = if (isVideo) {
                    "${Environment.DIRECTORY_MOVIES}/PhotoHub"
                } else {
                    "${Environment.DIRECTORY_PICTURES}/PhotoHub"
                }
                put(MediaStore.MediaColumns.RELATIVE_PATH, relDir)
                put(MediaStore.MediaColumns.IS_PENDING, 1)
            }
        }

        tracker.beginInFlightRestore()
        val insertedUri = try {
            resolver.insert(collection, values)
                ?: throw IOException("Could not create MediaStore entry in Gallery.")
        } catch (err: Exception) {
            tracker.endInFlightRestore()
            throw err
        }

        val uriStr = insertedUri.toString()
        tracker.suppressInFlightAsset(uriStr)

        try {
            val out = resolver.openOutputStream(insertedUri)
                ?: throw IOException("Could not open MediaStore output stream.")
            val bytesWritten = out.use { output ->
                file.inputStream().use { input ->
                    input.copyTo(output, bufferSize = 256 * 1024)
                }
            }
            if (bytesWritten != sourceLength) {
                throw IOException("Incomplete MediaStore write: expected $sourceLength bytes, wrote $bytesWritten bytes.")
            }
            // Persist tracker record BEFORE flipping IS_PENDING = 0 so ContentObserver & WorkManager never race
            beforePublishPending?.invoke(uriStr)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                // Combine IS_PENDING=0 + capture timestamps in ONE MediaStore Binder IPC for faster batch restores.
                val doneValues = ContentValues().apply {
                    put(MediaStore.MediaColumns.IS_PENDING, 0)
                    if (creationDateMs != null && creationDateMs > 0L) {
                        put(MediaStore.MediaColumns.DATE_TAKEN, creationDateMs)
                        put(MediaStore.MediaColumns.DATE_MODIFIED, creationDateMs / 1000L)
                    }
                }
                val combinedOk = runCatching {
                    resolver.update(insertedUri, doneValues, null, null)
                    true
                }.getOrDefault(false)
                if (!combinedOk) {
                    val pendingOnly = ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }
                    resolver.update(insertedUri, pendingOnly, null, null)
                    if (creationDateMs != null && creationDateMs > 0L) {
                        runCatching {
                            val tsValues = ContentValues().apply {
                                put(MediaStore.MediaColumns.DATE_TAKEN, creationDateMs)
                                put(MediaStore.MediaColumns.DATE_MODIFIED, creationDateMs / 1000L)
                            }
                            resolver.update(insertedUri, tsValues, null, null)
                        }
                    }
                }
            } else if (creationDateMs != null && creationDateMs > 0L) {
                runCatching {
                    val tsValues = ContentValues().apply {
                        put(MediaStore.MediaColumns.DATE_TAKEN, creationDateMs)
                        put(MediaStore.MediaColumns.DATE_MODIFIED, creationDateMs / 1000L)
                    }
                    resolver.update(insertedUri, tsValues, null, null)
                }
            }
            uriStr
        } catch (err: Exception) {
            runCatching { resolver.delete(insertedUri, null, null) }
            throw err
        } finally {
            tracker.endInFlightRestore(uriStr)
        }
    }

    /**
     * Requests native Android Trash confirmation on Android 11+ (move to Trash for 30 days,
     * mirroring Apple Photos Recently Deleted), or handles deletion cleanly on older Android versions.
     */
    fun prepareTrashOrDeleteOriginals(assetIds: List<String>): TrashOrDeleteRequestResult {
        val uris = fetchLiveAssetIds(assetIds.distinct())
        if (uris.isEmpty()) {
            return TrashOrDeleteRequestResult.DeletedImmediately(assetIds)
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            // Always use 30-day system Trash on Android 11+ (API 30+) for safety across Play & Direct flavors
            val pi: PendingIntent = MediaStore.createTrashRequest(context.contentResolver, uris, true)
            return TrashOrDeleteRequestResult.NeedsSystemConfirmation(
                intentSender = pi.intentSender,
                targetIds = uris.map { it.toString() }
            )
        }

        val deletedIds = mutableListOf<String>()
        for (uri in uris) {
            try {
                val count = context.contentResolver.delete(uri, null, null)
                if (count > 0) deletedIds.add(uri.toString())
            } catch (sec: SecurityException) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && sec is RecoverableSecurityException) {
                    return TrashOrDeleteRequestResult.NeedsSystemConfirmation(
                        intentSender = sec.userAction.actionIntent.intentSender,
                        targetIds = listOf(uri.toString())
                    )
                }
                throw sec
            }
        }
        return TrashOrDeleteRequestResult.DeletedImmediately(deletedIds)
    }

    /**
     * Finds live compressed proxy URIs in Gallery matching `masterHashes`,
     * strictly excluding any restored full-resolution original URIs.
     */
    suspend fun findCompressedProxyAssetIds(
        tracker: LocalProxyTracker,
        masterHashes: Set<String>
    ): List<String> = withContext(Dispatchers.IO) {
        if (currentAccessLevel() == MediaAccessLevel.DENIED) return@withContext emptyList()
        val normHashes = masterHashes
            .map { it.trim().lowercase() }
            .filter { it.isNotEmpty() }
            .toSet()
        if (normHashes.isEmpty()) return@withContext emptyList()

        val candidates = linkedSetOf<String>()
        candidates.addAll(tracker.trackedProxyAssetIds(normHashes))

        val targetPrefixes = normHashes
            .map { ProxyGenerator.proxyPrefixTag(it) }
            .filter { it.length >= 8 }
            .toSet()
        if (targetPrefixes.isNotEmpty()) {
            val prefixMap = scanExistingProxyPrefixesInGalleryAll()
            for (prefix in targetPrefixes) {
                prefixMap[prefix]?.let { candidates.addAll(it) }
            }
        }

        val filtered = candidates.filterNot { tracker.isRestoredOriginal(it) }
        if (filtered.isEmpty()) return@withContext emptyList()

        val verified = mutableListOf<String>()
        for (uri in fetchLiveAssetIds(filtered)) {
            val uriStr = uri.toString()
            if (tracker.isRestoredOriginal(uriStr)) continue
            val (displayName, diskPath) = queryMediaFileInfo(uri)
            val candidateName = displayName ?: diskPath?.let { File(it).name }
            val isProxyByName = candidateName?.let { ProxyGenerator.extractMasterHashPrefix(it) != null } == true
            if (tracker.isKnownProxy(uriStr) || isProxyByName) {
                verified.add(uriStr)
            }
        }
        verified
    }

    /**
     * Deletes verified compressed proxy copies from Gallery after originals have been restored.
     * App-owned proxies (and devices with All Files Access) are removed silently; any remaining
     * system-protected URIs are batched into a single MediaStore delete confirmation request on API 30+.
     */
    suspend fun deleteCompressedProxiesAfterRestore(
        tracker: LocalProxyTracker,
        assetIds: List<String>
    ): CompressedProxyDeleteResult = withContext(Dispatchers.IO) {
        val liveUris = fetchLiveAssetIds(assetIds.distinct())
        if (liveUris.isEmpty()) {
            return@withContext CompressedProxyDeleteResult.Deleted(emptyList())
        }

        val resolver = context.contentResolver
        val deletedIds = mutableListOf<String>()
        val batchPromptUris = mutableListOf<Uri>()
        val recoverableItems = mutableListOf<Pair<String, IntentSender>>()

        for (uri in liveUris) {
            val uriStr = uri.toString()
            if (tracker.isRestoredOriginal(uriStr)) continue
            val (displayName, diskPath) = queryMediaFileInfo(uri)
            val candidateName = displayName ?: diskPath?.let { File(it).name }
            val isProxyByName = candidateName?.let { ProxyGenerator.extractMasterHashPrefix(it) != null } == true
            if (!tracker.isKnownProxy(uriStr) && !isProxyByName) continue

            var deleted = false
            var recoverableSender: IntentSender? = null

            try {
                val count = resolver.delete(uri, null, null)
                if (count > 0 || fetchLiveAssetIds(listOf(uriStr)).isEmpty()) {
                    deleted = true
                }
            } catch (sec: SecurityException) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q &&
                    Build.VERSION.SDK_INT < Build.VERSION_CODES.R &&
                    sec is RecoverableSecurityException
                ) {
                    recoverableSender = sec.userAction.actionIntent.intentSender
                }
            }

            if (!deleted && diskPath != null && hasAllFilesAccess()) {
                val file = File(diskPath)
                val removedFile = !file.exists() || runCatching { file.delete() }.getOrDefault(false) || !file.exists()
                if (removedFile) {
                    runCatching { resolver.delete(uri, null, null) }
                    MediaScannerConnection.scanFile(context, arrayOf(diskPath), null, null)
                    deleted = !File(diskPath).exists()
                }
            }

            if (deleted) {
                deletedIds.add(uriStr)
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                batchPromptUris.add(uri)
            } else if (recoverableSender != null) {
                recoverableItems.add(uriStr to recoverableSender)
            }
        }

        if (deletedIds.isNotEmpty()) {
            tracker.clearProxyMappings(deletedIds)
        }

        if (batchPromptUris.isNotEmpty() && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val pi: PendingIntent = MediaStore.createDeleteRequest(resolver, batchPromptUris)
            return@withContext CompressedProxyDeleteResult.NeedsSystemConfirmation(
                intentSender = pi.intentSender,
                targetIds = batchPromptUris.map { it.toString() },
                alreadyDeletedIds = deletedIds,
                remainingIds = emptyList()
            )
        }

        if (recoverableItems.isNotEmpty()) {
            return@withContext CompressedProxyDeleteResult.NeedsSystemConfirmation(
                intentSender = recoverableItems.first().second,
                targetIds = listOf(recoverableItems.first().first),
                alreadyDeletedIds = deletedIds,
                remainingIds = recoverableItems.drop(1).map { it.first }
            )
        }

        CompressedProxyDeleteResult.Deleted(deletedIds)
    }

    /**
     * Silently deletes a verified original without a system confirmation dialog when
     * All Files Access (`MANAGE_EXTERNAL_STORAGE` on Android 11+, or legacy storage write on <= 9) is active.
     * Refuses to delete any PhotoHub compressed proxy filename or restored-protected asset.
     */
    suspend fun trySilentDeleteOriginal(assetId: String): Boolean = withContext(Dispatchers.IO) {
        if (!canSilentlyDeleteOriginals()) return@withContext false
        val tracker = LocalProxyTracker.getInstance(context)
        if (tracker.isKnownProxy(assetId) || tracker.isRestoredOriginal(assetId)) {
            return@withContext false
        }

        val uri = Uri.parse(assetId)
        val (displayName, diskPath) = queryMediaFileInfo(uri)
        val candidateName = displayName ?: diskPath?.let { File(it).name }
        if (candidateName != null && !isSafeSilentDeleteFilename(candidateName)) {
            return@withContext false
        }

        val resolverDeleted = runCatching {
            context.contentResolver.delete(uri, null, null) > 0
        }.getOrDefault(false)

        if (diskPath != null && hasAllFilesAccess()) {
            val file = File(diskPath)
            if (file.exists()) {
                val fileDeleted = runCatching { file.delete() }.getOrDefault(false)
                if (fileDeleted || !file.exists()) {
                    runCatching { context.contentResolver.delete(uri, null, null) }
                    MediaScannerConnection.scanFile(context, arrayOf(diskPath), null, null)
                }
            }
            return@withContext !File(diskPath).exists()
        }

        resolverDeleted || fetchLiveAssetIds(listOf(assetId)).isEmpty()
    }

    private fun queryMediaFileInfo(uri: Uri): Pair<String?, String?> {
        val projection = arrayOf(
            MediaStore.MediaColumns.DISPLAY_NAME,
            MediaStore.MediaColumns.DATA
        )
        return runCatching {
            context.contentResolver.query(uri, projection, null, null, null)?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val nameIdx = cursor.getColumnIndex(MediaStore.MediaColumns.DISPLAY_NAME)
                    val dataIdx = cursor.getColumnIndex(MediaStore.MediaColumns.DATA)
                    val name = if (nameIdx >= 0) cursor.getString(nameIdx) else null
                    val path = if (dataIdx >= 0) cursor.getString(dataIdx) else null
                    name to path
                } else {
                    null to null
                }
            } ?: (null to null)
        }.getOrDefault(null to null)
    }

    fun verifyLocalProxyReadableBytes(proxyAssetId: String?): Long {
        if (proxyAssetId.isNullOrBlank()) return 0L
        return runCatching {
            val uri = Uri.parse(proxyAssetId)
            val queriedSize = context.contentResolver.query(
                uri,
                arrayOf(MediaStore.MediaColumns.SIZE),
                null,
                null,
                null
            )?.use { cursor ->
                if (cursor.moveToFirst()) cursor.getLong(0) else 0L
            } ?: 0L
            if (queriedSize > 0L) return@runCatching queriedSize
            context.contentResolver.openAssetFileDescriptor(uri, "r")?.use { afd ->
                val len = afd.length
                if (len > 0L) len else 0L
            } ?: 0L
        }.getOrDefault(0L)
    }

    suspend fun findLatestImageCandidate(tracker: LocalProxyTracker): PhotoCandidate? = withContext(Dispatchers.IO) {
        scanCandidates(tracker = tracker, maxResults = 1, maxInspect = 30).firstOrNull()
    }

    /**
     * Enumerates local device photo/video albums safely across Android 10–14+ without any
     * legacy `GROUP BY` SQL clause in `sortOrder` (which crashes on Android 10+ scoped storage).
     */
    fun fetchDeviceAlbums(): List<com.photohub.compressor.data.DeviceMediaAlbum> {
        if (currentAccessLevel() == MediaAccessLevel.DENIED) return emptyList()
        val counts = LinkedHashMap<String, Pair<String, Int>>()
        val projection = arrayOf(
            MediaStore.MediaColumns._ID,
            MediaStore.MediaColumns.BUCKET_ID,
            MediaStore.MediaColumns.BUCKET_DISPLAY_NAME,
            MediaStore.MediaColumns.DATE_ADDED
        )
        val uris = listOf(
            MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
            MediaStore.Video.Media.EXTERNAL_CONTENT_URI
        )
        for (uri in uris) {
            runCatching {
                context.contentResolver.query(
                    uri,
                    projection,
                    null,
                    null,
                    "${MediaStore.MediaColumns.DATE_ADDED} DESC"
                )?.use { cursor ->
                    val bucketIdCol = cursor.getColumnIndex(MediaStore.MediaColumns.BUCKET_ID)
                    val bucketNameCol = cursor.getColumnIndex(MediaStore.MediaColumns.BUCKET_DISPLAY_NAME)
                    while (cursor.moveToNext()) {
                        val bId = if (bucketIdCol >= 0) cursor.getString(bucketIdCol).orEmpty() else ""
                        if (bId.isBlank()) continue
                        val bName = if (bucketNameCol >= 0) cursor.getString(bucketNameCol).orEmpty().ifBlank { "Album" } else "Album"
                        val existing = counts[bId]
                        if (existing == null) {
                            counts[bId] = bName to 1
                        } else {
                            counts[bId] = existing.first to (existing.second + 1)
                        }
                    }
                }
            }
        }
        return counts.entries.map { (id, pair) ->
            com.photohub.compressor.data.DeviceMediaAlbum(bucketId = id, name = pair.first, count = pair.second)
        }.sortedByDescending { it.count }
    }

    companion object {
        val galleryWriteMutex = Mutex()
        private val LAST_RECONCILE_ELAPSED_MS = AtomicLong(0L)
        private val UTC_DAY_FORMAT: ThreadLocal<SimpleDateFormat> = object : ThreadLocal<SimpleDateFormat>() {
            override fun initialValue(): SimpleDateFormat =
                SimpleDateFormat("yyyy-MM-dd", Locale.US).apply {
                    timeZone = TimeZone.getTimeZone("UTC")
                }
        }

        fun isSafeSilentDeleteFilename(filenameOrPath: String): Boolean {
            val trimmed = filenameOrPath.trim()
            if (trimmed.isEmpty()) return false
            return ProxyGenerator.extractMasterHashPrefix(File(trimmed).name) == null
        }

        fun galleryReadWritePermissions(): Array<String> = when {
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE -> arrayOf(
                Manifest.permission.READ_MEDIA_IMAGES,
                Manifest.permission.READ_MEDIA_VIDEO,
                Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED
            )
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU -> arrayOf(
                Manifest.permission.READ_MEDIA_IMAGES,
                Manifest.permission.READ_MEDIA_VIDEO
            )
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q -> arrayOf(
                Manifest.permission.READ_EXTERNAL_STORAGE
            )
            else -> arrayOf(
                Manifest.permission.READ_EXTERNAL_STORAGE,
                Manifest.permission.WRITE_EXTERNAL_STORAGE
            )
        }
    }
}

sealed class CompressedProxyDeleteResult {
    data class Deleted(val deletedIds: List<String>) : CompressedProxyDeleteResult()
    data class NeedsSystemConfirmation(
        val intentSender: IntentSender,
        val targetIds: List<String>,
        val alreadyDeletedIds: List<String>,
        val remainingIds: List<String>
    ) : CompressedProxyDeleteResult()
}

data class PreTrashVerificationInput(
    val assetId: String,
    val serverUploadChecksumVerified: Boolean,
    val serverAssetConfirmed: Boolean,
    val localProxyUri: String?,
    val localProxyReadableBytes: Long,
    val trackerMappingPersisted: Boolean,
    val isExcludedKeepOriginalAlways: Boolean = false
)

object TrashBatchPlanner {
    const val TRASH_BATCH_SIZE: Int = 30

    /**
     * Strict 4-step pre-trash verification gate:
     * 1. Server upload succeeded and checksum/ETag is verified.
     * 2. Server asset ID / record is confirmed saved.
     * 3. Local compressed proxy was written to MediaStore and verified readable (> 0 bytes).
     * 4. LocalProxyTracker has persisted the local-to-server proxy mapping.
     */
    fun passesFourStepVerificationGate(input: PreTrashVerificationInput): Boolean {
        if (input.assetId.isBlank()) return false
        if (input.isExcludedKeepOriginalAlways) return false
        return input.serverUploadChecksumVerified &&
            input.serverAssetConfirmed &&
            !input.localProxyUri.isNullOrBlank() &&
            input.localProxyReadableBytes > 0L &&
            input.trackerMappingPersisted
    }

    fun filterEligibleForReview(
        inputs: List<PreTrashVerificationInput>,
        excludedIds: Set<String>
    ): List<PreTrashVerificationInput> =
        inputs.filter { it.assetId !in excludedIds && passesFourStepVerificationGate(it) }

    fun chunkForTrashRequest(
        uris: List<String>,
        batchSize: Int = TRASH_BATCH_SIZE
    ): List<List<String>> {
        val clean = uris.map { it.trim() }.filter { it.isNotEmpty() }.distinct()
        if (clean.isEmpty()) return emptyList()
        return clean.chunked(batchSize.coerceAtLeast(1))
    }
}
