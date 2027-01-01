package com.photohub.compressor.data

import android.net.Uri
import android.text.format.Formatter
import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Date
import java.util.Locale

enum class UploadMode(val rawValue: String, val displayName: String) {
    DIRECT_VPS("direct_vps", "Direct"),
    S3_PRESIGNED("s3_presigned", "S3");

    companion object {
        fun fromRaw(raw: String?): UploadMode =
            entries.firstOrNull { it.rawValue == raw } ?: DIRECT_VPS
    }
}

enum class ProxyFormat(val rawValue: String, val displayName: String) {
    HEIC("heic", "HEIC"),
    JPEG("jpeg", "JPEG");

    companion object {
        fun fromRaw(raw: String?): ProxyFormat =
            entries.firstOrNull { it.rawValue == raw } ?: HEIC
    }
}

enum class CandidateSortMode(val rawValue: String, val displayName: String) {
    LARGEST_VIDEOS_FIRST("largest_videos_first", "Largest Videos First"),
    LARGEST_FIRST("largest_first", "Largest Files First"),
    NEWEST_FIRST("newest_first", "Newest First");

    companion object {
        fun fromRaw(raw: String?): CandidateSortMode =
            entries.firstOrNull { it.rawValue == raw } ?: LARGEST_VIDEOS_FIRST
    }
}

data class ServerStorageInfo(
    val usedBytes: Long,
    val mastersBytes: Long?,
    val proxiesBytes: Long?,
    val itemCount: Int?,
    val quotaBytes: Long?,
    val remainingBytes: Long?,
    val diskTotalBytes: Long?,
    val diskFreeBytes: Long?,
    val proxiedItemCount: Int? = null,
    val proxiedOriginalsBytes: Long? = null,
    val proxiedBytes: Long? = null,
    val spaceSavedBytes: Long? = null,
    val estimatedSpaceSavedBytes: Long? = null
) {
    val authoritativeSpaceSavedBytes: Long?
        get() = spaceSavedBytes ?: estimatedSpaceSavedBytes

    val effectiveLimitBytes: Long?
        get() = when {
            quotaBytes != null && quotaBytes > 0 -> quotaBytes
            diskTotalBytes != null && diskTotalBytes > 0 -> diskTotalBytes
            else -> null
        }

    val isFixedQuota: Boolean
        get() = (quotaBytes ?: 0L) > 0L

    val usageFraction: Float
        get() {
            val limit = effectiveLimitBytes ?: return 0f
            if (limit <= 0L) return 0f
            return (usedBytes.toDouble() / limit.toDouble()).coerceIn(0.0, 1.0).toFloat()
        }

    fun toJson(): JSONObject = JSONObject().apply {
        put("usedBytes", usedBytes)
        if (mastersBytes != null) put("mastersBytes", mastersBytes)
        if (proxiesBytes != null) put("proxiesBytes", proxiesBytes)
        if (itemCount != null) put("itemCount", itemCount)
        if (quotaBytes != null) put("quotaBytes", quotaBytes)
        if (remainingBytes != null) put("remainingBytes", remainingBytes)
        if (diskTotalBytes != null) put("diskTotalBytes", diskTotalBytes)
        if (diskFreeBytes != null) put("diskFreeBytes", diskFreeBytes)
        if (proxiedItemCount != null) put("proxiedItemCount", proxiedItemCount)
        if (proxiedOriginalsBytes != null) put("proxiedOriginalsBytes", proxiedOriginalsBytes)
        if (proxiedBytes != null) put("proxiedBytes", proxiedBytes)
        if (spaceSavedBytes != null) put("spaceSavedBytes", spaceSavedBytes)
        if (estimatedSpaceSavedBytes != null) put("estimatedSpaceSavedBytes", estimatedSpaceSavedBytes)
    }

    companion object {
        fun fromJson(obj: JSONObject?): ServerStorageInfo? {
            obj ?: return null
            return ServerStorageInfo(
                usedBytes = obj.optLong("usedBytes", 0L),
                mastersBytes = if (obj.has("mastersBytes") && !obj.isNull("mastersBytes")) obj.optLong("mastersBytes") else null,
                proxiesBytes = if (obj.has("proxiesBytes") && !obj.isNull("proxiesBytes")) obj.optLong("proxiesBytes") else null,
                itemCount = if (obj.has("itemCount") && !obj.isNull("itemCount")) obj.optInt("itemCount") else null,
                quotaBytes = if (obj.has("quotaBytes") && !obj.isNull("quotaBytes")) obj.optLong("quotaBytes") else null,
                remainingBytes = if (obj.has("remainingBytes") && !obj.isNull("remainingBytes")) obj.optLong("remainingBytes") else null,
                diskTotalBytes = if (obj.has("diskTotalBytes") && !obj.isNull("diskTotalBytes")) obj.optLong("diskTotalBytes") else null,
                diskFreeBytes = if (obj.has("diskFreeBytes") && !obj.isNull("diskFreeBytes")) obj.optLong("diskFreeBytes") else null,
                proxiedItemCount = if (obj.has("proxiedItemCount") && !obj.isNull("proxiedItemCount")) obj.optInt("proxiedItemCount") else null,
                proxiedOriginalsBytes = if (obj.has("proxiedOriginalsBytes") && !obj.isNull("proxiedOriginalsBytes")) obj.optLong("proxiedOriginalsBytes") else null,
                proxiedBytes = if (obj.has("proxiedBytes") && !obj.isNull("proxiedBytes")) obj.optLong("proxiedBytes") else null,
                spaceSavedBytes = if (obj.has("spaceSavedBytes") && !obj.isNull("spaceSavedBytes")) obj.optLong("spaceSavedBytes") else null,
                estimatedSpaceSavedBytes = if (obj.has("estimatedSpaceSavedBytes") && !obj.isNull("estimatedSpaceSavedBytes")) obj.optLong("estimatedSpaceSavedBytes") else null
            )
        }
    }
}

data class ClientConfigResponse(
    val success: Boolean,
    val gatewayUrl: String?,
    val fallbackGatewayUrls: List<String> = emptyList(),
    val serverUrl: String?,
    val s3Enabled: Boolean?
)

data class WhoAmIResponse(
    val success: Boolean,
    val authMode: String?,
    val userFolder: String?,
    val email: String?,
    val name: String?,
    val nodeId: String?,
    val indexedPhotos: Int,
    val s3Enabled: Boolean?,
    val plan: String? = null,
    val storage: ServerStorageInfo?,
    val gatewayUrl: String? = null,
    val serverUrl: String? = null
)

data class GoogleUserProfile(
    val email: String,
    val name: String,
    val folderName: String
)

data class GoogleExchangeResponse(
    val success: Boolean,
    val token: String,
    val serverUrl: String,
    val nodeId: String,
    val user: GoogleUserProfile,
    val gatewayUrl: String? = null
)

data class AuthResolveResponse(
    val success: Boolean,
    val serverUrl: String,
    val nodeId: String?,
    val user: GoogleUserProfile?,
    val refreshedToken: String? = null,
    val gatewayUrl: String? = null
)

data class CheckResponse(
    val success: Boolean,
    val exists: Boolean,
    val isMaster: Boolean,
    val isProxy: Boolean,
    val hasProxy: Boolean,
    val proxySize: Long?,
    val isProtectedOriginal: Boolean,
    val keepOriginalOnDevice: Boolean,
    val canReplaceWithProxy: Boolean,
    val masterHash: String?,
    val savedPath: String?,
    val originalName: String? = null,
    val originalFilename: String? = null,
    val size: Long? = null,
    val isLivePhoto: Boolean = false,
    val pairedVideoHash: String? = null,
    val isMotionPhoto: Boolean = false,
    val motionPhotoFormat: String? = null,
    val assetRole: String? = null,
    val isTrashed: Boolean = false,
    val storageState: String? = null,
    val safeToDeleteLocal: Boolean = true
)

data class UploadConfirmResponse(
    val success: Boolean,
    val canDelete: Boolean,
    val checksumVerified: Boolean,
    val canReplaceWithProxy: Boolean,
    val serverSha256: String?,
    val hash: String?,
    val savedPath: String?,
    val error: String?
)

data class ServerPhoto(
    val hash: String,
    val originalName: String,
    val size: Long,
    val photoDate: String,
    val takenAt: String?,
    val uploadedAt: String,
    val savedPath: String,
    val hasProxy: Boolean?,
    val hasPreview: Boolean?,
    val proxyHash: String?,
    val proxySize: Long?,
    val hasVideoProxy: Boolean?,
    val videoProxySize: Long?,
    val keepOriginalOnDevice: Boolean?,
    val isFavorite: Boolean? = null,
    val deletedAt: String? = null,
    val daysRemaining: Int? = null,
    val cameraModel: String? = null,
    val gpsLat: Double? = null,
    val gpsLng: Double? = null,
    val locationLabel: String? = null,
    val albumIds: List<String> = emptyList(),
    val hasOriginal: Boolean? = null,
    val isProxiedOnDevice: Boolean? = null,
    val createdAt: String? = null,
    val hasDeviceProxy: Boolean? = null,
    val deviceProxySize: Long? = null,
    val deviceProxyMime: String? = null,
    val mediaType: String? = null,
    val originalFilename: String? = null,
    val isLivePhoto: Boolean? = null,
    val pairedVideoHash: String? = null,
    val pairedVideoSize: Long? = null,
    val isMotionPhoto: Boolean? = null,
    val motionPhotoFormat: String? = null,
    val storageState: String? = null,
    val safeToDeleteLocal: Boolean? = null
) {
    val isLivePhotoAsset: Boolean
        get() = isLivePhoto == true && !pairedVideoHash.isNullOrBlank()

    val isMotionPhotoAsset: Boolean
        get() = isMotionPhoto == true

    val isProtectedOriginal: Boolean
        get() = keepOriginalOnDevice == true

    val isFavorited: Boolean
        get() = isFavorite == true

    val isTrashed: Boolean
        get() = !deletedAt.isNullOrBlank()

    val isVideo: Boolean
        get() {
            val ext = originalName.substringAfterLast('.', "").lowercase(Locale.ROOT)
            return ext in setOf("mov", "mp4", "m4v", "3gp", "avi", "mkv", "webm")
        }

    val needsProxy: Boolean
        get() = (hasProxy != true) || (hasPreview == false)

    val parsedCreationDateMs: Long?
        get() = parseDateMs(createdAt)
            ?: parseDateMs(takenAt)
            ?: parseDateMs(photoDate)
            ?: parseDayFromSavedPath(savedPath)
            ?: parseDateMs(uploadedAt)

    fun toJson(): JSONObject = JSONObject().apply {
        put("hash", hash)
        put("originalName", originalName)
        put("size", size)
        put("photoDate", photoDate)
        if (takenAt != null) put("takenAt", takenAt)
        put("uploadedAt", uploadedAt)
        if (createdAt != null) put("createdAt", createdAt)
        put("savedPath", savedPath)
        if (hasProxy != null) put("hasProxy", hasProxy)
        if (hasPreview != null) put("hasPreview", hasPreview)
        if (proxyHash != null) put("proxyHash", proxyHash)
        if (proxySize != null) put("proxySize", proxySize)
        if (hasVideoProxy != null) put("hasVideoProxy", hasVideoProxy)
        if (videoProxySize != null) put("videoProxySize", videoProxySize)
        if (keepOriginalOnDevice != null) put("keepOriginalOnDevice", keepOriginalOnDevice)
        if (isFavorite != null) put("isFavorite", isFavorite)
        if (deletedAt != null) put("deletedAt", deletedAt)
        if (daysRemaining != null) put("daysRemaining", daysRemaining)
        if (cameraModel != null) put("cameraModel", cameraModel)
        if (gpsLat != null) put("gpsLat", gpsLat)
        if (gpsLng != null) put("gpsLng", gpsLng)
        if (locationLabel != null) put("locationLabel", locationLabel)
        if (hasDeviceProxy != null) put("hasDeviceProxy", hasDeviceProxy)
        if (deviceProxySize != null) put("deviceProxySize", deviceProxySize)
        if (deviceProxyMime != null) put("deviceProxyMime", deviceProxyMime)
        if (mediaType != null) put("mediaType", mediaType)
        if (originalFilename != null) put("originalFilename", originalFilename)
        if (isLivePhoto != null) put("isLivePhoto", isLivePhoto)
        if (pairedVideoHash != null) put("pairedVideoHash", pairedVideoHash)
        if (pairedVideoSize != null) put("pairedVideoSize", pairedVideoSize)
        if (isMotionPhoto != null) put("isMotionPhoto", isMotionPhoto)
        if (motionPhotoFormat != null) put("motionPhotoFormat", motionPhotoFormat)
        if (storageState != null) put("storageState", storageState)
        if (safeToDeleteLocal != null) put("safeToDeleteLocal", safeToDeleteLocal)
    }

    companion object {
        private val pathDayRegex = Regex("""(?:^|/)(\d{4})[-_/](\d{2})[-_/](\d{2})(?:/|$)""")

        fun fromJson(obj: JSONObject): ServerPhoto = ServerPhoto(
            hash = obj.optString("hash", ""),
            originalName = obj.optString("originalName", "photo.jpg"),
            size = obj.optLong("size", 0L),
            photoDate = obj.optString("photoDate", ""),
            takenAt = obj.optString("takenAt", "").takeIf { it.isNotBlank() },
            uploadedAt = obj.optString("uploadedAt", ""),
            createdAt = obj.optString("createdAt", "").takeIf { it.isNotBlank() && !obj.isNull("createdAt") },
            savedPath = obj.optString("savedPath", ""),
            hasProxy = if (obj.has("hasProxy") && !obj.isNull("hasProxy")) obj.optBoolean("hasProxy") else null,
            hasPreview = if (obj.has("hasPreview") && !obj.isNull("hasPreview")) obj.optBoolean("hasPreview") else null,
            proxyHash = obj.optString("proxyHash", "").takeIf { it.isNotBlank() },
            proxySize = if (obj.has("proxySize") && !obj.isNull("proxySize")) obj.optLong("proxySize") else null,
            hasVideoProxy = if (obj.has("hasVideoProxy") && !obj.isNull("hasVideoProxy")) obj.optBoolean("hasVideoProxy") else null,
            videoProxySize = if (obj.has("videoProxySize") && !obj.isNull("videoProxySize")) obj.optLong("videoProxySize") else null,
            keepOriginalOnDevice = if (obj.has("keepOriginalOnDevice") && !obj.isNull("keepOriginalOnDevice")) obj.optBoolean("keepOriginalOnDevice") else null,
            isFavorite = if (obj.has("isFavorite") && !obj.isNull("isFavorite")) obj.optBoolean("isFavorite") else null,
            deletedAt = obj.optString("deletedAt", "").takeIf { it.isNotBlank() && !obj.isNull("deletedAt") },
            daysRemaining = if (obj.has("daysRemaining") && !obj.isNull("daysRemaining")) obj.optInt("daysRemaining") else null,
            cameraModel = obj.optString("cameraModel", "").takeIf { it.isNotBlank() && !obj.isNull("cameraModel") },
            gpsLat = if (obj.has("gpsLat") && !obj.isNull("gpsLat")) obj.optDouble("gpsLat").takeIf { it.isFinite() } else null,
            gpsLng = if (obj.has("gpsLng") && !obj.isNull("gpsLng")) obj.optDouble("gpsLng").takeIf { it.isFinite() } else null,
            locationLabel = obj.optString("locationLabel", "").takeIf { it.isNotBlank() && !obj.isNull("locationLabel") },
            hasDeviceProxy = if (obj.has("hasDeviceProxy") && !obj.isNull("hasDeviceProxy")) obj.optBoolean("hasDeviceProxy") else null,
            deviceProxySize = if (obj.has("deviceProxySize") && !obj.isNull("deviceProxySize")) obj.optLong("deviceProxySize") else null,
            deviceProxyMime = obj.optString("deviceProxyMime", "").takeIf { it.isNotBlank() && !obj.isNull("deviceProxyMime") },
            mediaType = obj.optString("mediaType", "").takeIf { it.isNotBlank() && !obj.isNull("mediaType") },
            originalFilename = obj.optString("originalFilename", "").takeIf { it.isNotBlank() && !obj.isNull("originalFilename") },
            isLivePhoto = if (obj.has("isLivePhoto") && !obj.isNull("isLivePhoto")) obj.optBoolean("isLivePhoto") else null,
            pairedVideoHash = obj.optString("pairedVideoHash", "").takeIf { it.isNotBlank() && !obj.isNull("pairedVideoHash") },
            pairedVideoSize = if (obj.has("pairedVideoSize") && !obj.isNull("pairedVideoSize")) obj.optLong("pairedVideoSize") else null,
            isMotionPhoto = if (obj.has("isMotionPhoto") && !obj.isNull("isMotionPhoto")) obj.optBoolean("isMotionPhoto") else null,
            motionPhotoFormat = obj.optString("motionPhotoFormat", "").takeIf { it.isNotBlank() && !obj.isNull("motionPhotoFormat") },
            storageState = obj.optString("storageState", "").takeIf { it.isNotBlank() && !obj.isNull("storageState") },
            safeToDeleteLocal = if (obj.has("safeToDeleteLocal") && !obj.isNull("safeToDeleteLocal")) obj.optBoolean("safeToDeleteLocal") else null
        )

        fun listFromJsonArray(arr: JSONArray?): List<ServerPhoto> {
            arr ?: return emptyList()
            val out = ArrayList<ServerPhoto>(arr.length())
            for (i in 0 until arr.length()) {
                val item = arr.optJSONObject(i) ?: continue
                if (item.optString("hash").isNotBlank()) {
                    runCatching { fromJson(item) }.getOrNull()?.let { out.add(it) }
                }
            }
            return out
        }

        fun listToJsonArray(list: List<ServerPhoto>): JSONArray {
            val arr = JSONArray()
            for (item in list) arr.put(item.toJson())
            return arr
        }

        fun parseDayKeyFromSavedPath(savedPath: String): String? {
            val norm = savedPath.replace('\\', '/')
            val match = pathDayRegex.find(norm) ?: return null
            val candidate = "${match.groupValues[1]}-${match.groupValues[2]}-${match.groupValues[3]}"
            return if (isValidYmd(candidate)) candidate else null
        }

        fun isValidYmd(raw: String?): Boolean {
            val s = raw?.trim().orEmpty()
            if (s.length != 10) return false
            return try {
                LocalDate.parse(s, DateTimeFormatter.ISO_LOCAL_DATE)
                true
            } catch (_: Exception) {
                false
            }
        }

        fun parseLocalNoonMs(ymd: String): Long? {
            return try {
                val date = LocalDate.parse(ymd, DateTimeFormatter.ISO_LOCAL_DATE)
                date.atTime(12, 0).atZone(java.time.ZoneId.systemDefault()).toInstant().toEpochMilli()
            } catch (_: Exception) {
                null
            }
        }

        fun formatEpochLocalYmd(epochMs: Long): String {
            return Instant.ofEpochMilli(epochMs)
                .atZone(java.time.ZoneId.systemDefault())
                .toLocalDate()
                .format(DateTimeFormatter.ISO_LOCAL_DATE)
        }

        private fun parseDayFromSavedPath(savedPath: String): Long? {
            val dayKey = parseDayKeyFromSavedPath(savedPath) ?: return null
            return parseLocalNoonMs(dayKey)
        }

        fun parseDateMs(raw: String?): Long? {
            val trimmed = raw?.trim().orEmpty()
            if (trimmed.isEmpty()) return null
            return try {
                Instant.parse(trimmed).toEpochMilli()
            } catch (_: Exception) {
                try {
                    java.time.OffsetDateTime.parse(trimmed).toInstant().toEpochMilli()
                } catch (_: Exception) {
                    parseLocalNoonMs(trimmed.take(10))
                }
            }
        }
    }

    val canonicalDayKey: String?
        get() {
            val trimmed = photoDate.trim()
            if (isValidYmd(trimmed)) return trimmed
            parseDayKeyFromSavedPath(savedPath)?.let { return it }
            val fallbackMs = parseDateMs(takenAt) ?: parseDateMs(uploadedAt) ?: return null
            return formatEpochLocalYmd(fallbackMs)
        }

    val canonicalLocalDayMs: Long?
        get() = canonicalDayKey?.let { parseLocalNoonMs(it) }

    val intraDaySortMs: Long?
        get() = parseDateMs(createdAt) ?: parseDateMs(takenAt) ?: parseDateMs(uploadedAt) ?: canonicalLocalDayMs
}

sealed class PhotoCompressionState {
    data object Pending : PhotoCompressionState()
    data object Hashing : PhotoCompressionState()
    data object AlreadyProxy : PhotoCompressionState()
    data object UploadingInBackground : PhotoCompressionState()
    data class Uploading(val progress: Double) : PhotoCompressionState()
    data object VerifyingChecksum : PhotoCompressionState()
    data object CreatingProxy : PhotoCompressionState()
    data object ReplacingInPhotos : PhotoCompressionState()
    data class ReadyToDelete(val savedBytes: Long) : PhotoCompressionState()
    data class Completed(val savedBytes: Long) : PhotoCompressionState()
    data class Skipped(val reason: String) : PhotoCompressionState()
    data class Failed(val message: String) : PhotoCompressionState()

    fun label(context: Context): String = when (this) {
        is Pending -> "Tap to Select"
        is Hashing -> "Hashing SHA-256…"
        is AlreadyProxy -> "Already Compressed Proxy"
        is UploadingInBackground -> "Uploading in Background…"
        is Uploading -> "Uploading ${(progress * 100).toInt()}%"
        is VerifyingChecksum -> "Verifying SHA-256…"
        is CreatingProxy -> "Compressing Proxy…"
        is ReplacingInPhotos -> "Saving Proxy to Gallery…"
        is ReadyToDelete -> {
            val formatted = Formatter.formatFileSize(context, savedBytes.coerceAtLeast(0L))
            "Backed Up · Ready to Delete Original (Free $formatted)"
        }
        is Completed -> {
            if (savedBytes <= 0L) {
                "Backed Up · Original Kept"
            } else {
                val formatted = Formatter.formatFileSize(context, savedBytes.coerceAtLeast(0L))
                "Verified & Saved $formatted"
            }
        }
        is Skipped -> reason
        is Failed -> "Error: $message"
    }

    val isFinished: Boolean
        get() = when (this) {
            is Completed, is ReadyToDelete, is AlreadyProxy, is UploadingInBackground, is Skipped -> true
            else -> false
        }

    val isIntegrityVerified: Boolean
        get() = when (this) {
            is ReadyToDelete, is Completed -> true
            is Skipped -> reason.contains("Backed up", ignoreCase = true)
            else -> false
        }

    val stageFraction: Double
        get() = when (this) {
            is Pending -> 0.0
            is Hashing -> 0.06
            is Uploading -> 0.12 + progress.coerceIn(0.0, 1.0) * 0.62
            is VerifyingChecksum -> 0.78
            is CreatingProxy -> 0.86
            is ReplacingInPhotos -> 0.94
            is AlreadyProxy, is UploadingInBackground, is ReadyToDelete, is Completed, is Skipped, is Failed -> 1.0
        }
}

data class PhotoCandidate(
    val id: String, // content:// MediaStore URI string
    val mediaStoreId: Long,
    val isVideo: Boolean,
    val durationMs: Long,
    val filename: String,
    val mimeType: String,
    val pixelWidth: Int,
    val pixelHeight: Int,
    val creationDateMs: Long?,
    val estimatedBytes: Long,
    val state: PhotoCompressionState = PhotoCompressionState.Pending,
    val isSelected: Boolean = false,
    val masterHash: String? = null,
    val detectionSource: String? = null,
    val linkedOriginalName: String? = null,
    val linkedOriginalBytes: Long? = null,
    val isBackedUpOnServer: Boolean = false,
    val isRestoredOriginal: Boolean = false
) {
    val contentUri: Uri get() = Uri.parse(id)
    val isDetectedProxy: Boolean get() = state is PhotoCompressionState.AlreadyProxy
    fun estimatedSizeLabel(context: Context): String =
        "~${Formatter.formatFileSize(context, estimatedBytes.coerceAtLeast(0L))}"

    val resolutionLabel: String
        get() {
            if (isVideo) {
                val totalSec = (durationMs / 1000L).coerceAtLeast(0L)
                val mins = totalSec / 60L
                val secs = totalSec % 60L
                val durStr = String.format(Locale.US, "%d:%02d", mins, secs)
                return if (pixelWidth > 0 && pixelHeight > 0) {
                    "Video $durStr ($pixelWidth×$pixelHeight)"
                } else {
                    "Video $durStr"
                }
            }
            if (pixelWidth <= 0 || pixelHeight <= 0) return "Photo"
            val mp = (pixelWidth.toDouble() * pixelHeight.toDouble()) / 1_000_000.0
            return String.format(Locale.US, "%.1f MP (%d×%d)", mp, pixelWidth, pixelHeight)
        }
}

data class ShareLinkResult(
    val token: String,
    val shareUrl: String,
    val title: String,
    val expiresAt: String,
    val hasPasscode: Boolean
)

data class TrashListResult(
    val photos: List<ServerPhoto>,
    val total: Int,
    val trashBytes: Long,
    val retentionDays: Int
)

data class ServerAlbum(
    val id: String,
    val name: String,
    val category: String,
    val description: String,
    val coverHash: String?,
    val photoCount: Int,
    val hashes: List<String> = emptyList()
)

data class DeviceMediaAlbum(
    val bucketId: String,
    val name: String,
    val count: Int
)

data class CleanupSuggestionGroup(
    val id: String,
    val kind: String,
    val title: String,
    val keepHash: String?,
    val suggestedHashes: List<String>,
    val reclaimableBytes: Long,
    val photos: List<ServerPhoto>
)

data class CleanupSuggestionsResult(
    val similarGroups: List<CleanupSuggestionGroup>,
    val blurryPhotos: List<ServerPhoto>,
    val totalReclaimableBytes: Long
)

data class StagedCleanupItem(
    val id: String,
    val filename: String,
    val masterSha256: String,
    val savedBytes: Long,
    val verifiedAtMs: Long
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("id", id)
        put("filename", filename)
        put("masterSha256", masterSha256)
        put("savedBytes", savedBytes)
        put("verifiedAtMs", verifiedAtMs)
    }

    companion object {
        fun fromJson(obj: JSONObject): StagedCleanupItem = StagedCleanupItem(
            id = obj.optString("id"),
            filename = obj.optString("filename"),
            masterSha256 = obj.optString("masterSha256"),
            savedBytes = obj.optLong("savedBytes", 0L),
            verifiedAtMs = obj.optLong("verifiedAtMs", System.currentTimeMillis())
        )
    }
}

data class PhotoMapCluster(
    val id: String,
    val label: String,
    val lat: Double,
    val lng: Double,
    val count: Int,
    val coverHash: String?,
    val hashes: List<String>,
    val latestDate: String?
) {
    companion object {
        fun fromJson(obj: JSONObject): PhotoMapCluster {
            val hashArr = obj.optJSONArray("hashes")
            val hashes = mutableListOf<String>()
            if (hashArr != null) {
                for (i in 0 until hashArr.length()) {
                    val h = hashArr.optString(i).trim()
                    if (h.isNotEmpty()) hashes.add(h)
                }
            }
            return PhotoMapCluster(
                id = obj.optString("id"),
                label = obj.optString("label", "Location"),
                lat = obj.optDouble("lat", 0.0),
                lng = obj.optDouble("lng", 0.0),
                count = obj.optInt("count", hashes.size),
                coverHash = obj.optString("coverHash", "").takeIf { it.isNotBlank() && !obj.isNull("coverHash") },
                hashes = hashes,
                latestDate = obj.optString("latestDate", "").takeIf { it.isNotBlank() && !obj.isNull("latestDate") }
            )
        }
    }
}

data class PhotoMapConfig(
    val streetStyleUrl: String = DEFAULT_LIBERTY_STYLE,
    val brightStyleUrl: String = DEFAULT_BRIGHT_STYLE,
    val positronStyleUrl: String = DEFAULT_POSITRON_STYLE
) {
    fun styleUrlFor(styleKey: String): String = when (styleKey.lowercase()) {
        "bright" -> brightStyleUrl
        "positron", "clean" -> positronStyleUrl
        else -> streetStyleUrl
    }

    companion object {
        const val DEFAULT_LIBERTY_STYLE = "https://tiles.openfreemap.org/styles/liberty"
        const val DEFAULT_BRIGHT_STYLE = "https://tiles.openfreemap.org/styles/bright"
        const val DEFAULT_POSITRON_STYLE = "https://tiles.openfreemap.org/styles/positron"

        fun fromJson(obj: JSONObject?): PhotoMapConfig {
            if (obj == null) return PhotoMapConfig()
            val styles = obj.optJSONObject("openFreeMapStyles")
                ?: obj.optJSONObject("openFreeMap")?.optJSONObject("styles")
            return PhotoMapConfig(
                streetStyleUrl = styles?.optString("street")?.takeIf { it.isNotBlank() } ?: DEFAULT_LIBERTY_STYLE,
                brightStyleUrl = styles?.optString("bright")?.takeIf { it.isNotBlank() } ?: DEFAULT_BRIGHT_STYLE,
                positronStyleUrl = styles?.optString("positron")?.takeIf { it.isNotBlank() } ?: DEFAULT_POSITRON_STYLE
            )
        }
    }
}

data class PhotoMapResponse(
    val geoTaggedCount: Int = 0,
    val remainingToScan: Int = 0,
    val clusters: List<PhotoMapCluster> = emptyList(),
    val photos: List<ServerPhoto> = emptyList(),
    val mapConfig: PhotoMapConfig = PhotoMapConfig()
) {
    companion object {
        fun fromJson(obj: JSONObject): PhotoMapResponse {
            val clustersArr = obj.optJSONArray("clusters")
            val clusters = mutableListOf<PhotoMapCluster>()
            if (clustersArr != null) {
                for (i in 0 until clustersArr.length()) {
                    clustersArr.optJSONObject(i)?.let { clusters.add(PhotoMapCluster.fromJson(it)) }
                }
            }
            return PhotoMapResponse(
                geoTaggedCount = obj.optInt("geoTaggedCount", 0),
                remainingToScan = obj.optInt("remainingToScan", 0),
                clusters = clusters,
                photos = ServerPhoto.listFromJsonArray(obj.optJSONArray("photos")),
                mapConfig = PhotoMapConfig.fromJson(obj.optJSONObject("mapConfig"))
            )
        }
    }
}

data class StoragePoolMember(
    val userId: String,
    val displayName: String,
    val email: String,
    val usedBytes: Long,
    val personalCapBytes: Long?,
    val joinedAt: String?
) {
    val name: String get() = displayName

    companion object {
        fun fromJson(obj: JSONObject): StoragePoolMember {
            val resolvedName = obj.optString("displayName")
                .ifBlank { obj.optString("name") }
                .ifBlank { obj.optString("email", "Member") }
            return StoragePoolMember(
                userId = obj.optString("userId"),
                displayName = resolvedName,
                email = obj.optString("email"),
                usedBytes = obj.optLong("usedBytes", 0L).coerceAtLeast(0L),
                personalCapBytes = if (obj.has("personalCapBytes") && !obj.isNull("personalCapBytes")) {
                    obj.optLong("personalCapBytes", 0L).takeIf { it > 0L }
                } else null,
                joinedAt = obj.optString("joinedAt").takeIf { it.isNotBlank() }
            )
        }
    }
}

data class StoragePoolInvite(
    val token: String,
    val shareUrl: String,
    val personalCapBytes: Long?,
    val expiresAt: String?,
    val isReusable: Boolean = true,
    val useCount: Int = 0,
    val revokedAt: String? = null
) {
    companion object {
        fun buildStaticShareUrl(baseUrl: String, token: String): String {
            val cleanBase = baseUrl.trim().trimEnd('/').ifEmpty { "https://page.mingchun.us.ci" }
            val encoded = java.net.URLEncoder.encode(token.trim(), "UTF-8")
            return "$cleanBase/join-storage?token=$encoded"
        }

        fun fromJson(obj: JSONObject): StoragePoolInvite {
            val token = obj.optString("inviteToken").ifBlank { obj.optString("token") }
            val shareUrl = obj.optString("shareUrl").ifBlank {
                obj.optString("url").ifBlank {
                    buildStaticShareUrl("https://page.mingchun.us.ci", token)
                }
            }
            return StoragePoolInvite(
                token = token,
                shareUrl = shareUrl,
                personalCapBytes = if (obj.has("personalCapBytes") && !obj.isNull("personalCapBytes")) {
                    obj.optLong("personalCapBytes", 0L).takeIf { it > 0L }
                } else null,
                expiresAt = obj.optString("expiresAt").takeIf { it.isNotBlank() && it != "null" },
                isReusable = obj.optBoolean("isReusable", true),
                useCount = obj.optInt("useCount", 0).coerceAtLeast(0),
                revokedAt = obj.optString("revokedAt").takeIf { it.isNotBlank() && it != "null" }
            )
        }
    }
}

data class StoragePoolInfo(
    val role: String,
    val ownerId: String,
    val ownerName: String,
    val ownerEmail: String,
    val totalQuotaBytes: Long,
    val selfUsedBytes: Long,
    val othersUsedBytes: Long,
    val poolUsedBytes: Long,
    val poolFreeBytes: Long,
    val maxAllocatableCapBytes: Long,
    val personalCapBytes: Long?,
    val members: List<StoragePoolMember>,
    val invite: StoragePoolInvite? = null,
    val inviteToken: String? = null,
    val shareUrl: String? = null
) {
    val isMember: Boolean get() = role.equals("member", ignoreCase = true)

    val resolvedStaticShareUrl: String?
        get() = shareUrl?.takeIf { it.isNotBlank() }
            ?: invite?.shareUrl?.takeIf { it.isNotBlank() }
            ?: inviteToken?.takeIf { it.isNotBlank() }?.let {
                StoragePoolInvite.buildStaticShareUrl("https://page.mingchun.us.ci", it)
            }

    companion object {
        fun fromJson(obj: JSONObject): StoragePoolInfo {
            val membersArr = obj.optJSONArray("members")
            val members = mutableListOf<StoragePoolMember>()
            if (membersArr != null) {
                for (i in 0 until membersArr.length()) {
                    membersArr.optJSONObject(i)?.let { members.add(StoragePoolMember.fromJson(it)) }
                }
            }
            val totalQuota = when {
                obj.has("totalQuotaBytes") -> obj.optLong("totalQuotaBytes", 0L)
                obj.has("total_quota_bytes") -> obj.optLong("total_quota_bytes", 0L)
                else -> 0L
            }.coerceAtLeast(0L)
            val selfUsed = when {
                obj.has("selfUsedBytes") -> obj.optLong("selfUsedBytes", 0L)
                obj.has("self_used_bytes") -> obj.optLong("self_used_bytes", 0L)
                else -> obj.optLong("yourUsedBytes", 0L)
            }.coerceAtLeast(0L)
            val othersUsed = when {
                obj.has("othersUsedBytes") -> obj.optLong("othersUsedBytes", 0L)
                obj.has("others_used_bytes") -> obj.optLong("others_used_bytes", 0L)
                else -> obj.optLong("otherMembersUsedBytes", 0L)
            }.coerceAtLeast(0L)
            val poolUsed = when {
                obj.has("poolUsedBytes") -> obj.optLong("poolUsedBytes", selfUsed + othersUsed)
                obj.has("pool_used_bytes") -> obj.optLong("pool_used_bytes", selfUsed + othersUsed)
                else -> obj.optLong("totalUsedBytes", selfUsed + othersUsed)
            }.coerceAtLeast(0L)
            val poolFree = when {
                obj.has("poolFreeBytes") -> obj.optLong("poolFreeBytes", 0L)
                obj.has("pool_free_bytes") -> obj.optLong("pool_free_bytes", 0L)
                else -> (totalQuota - poolUsed)
            }.coerceAtLeast(0L)
            val maxAlloc = when {
                obj.has("maxAllocatableCapBytes") -> obj.optLong("maxAllocatableCapBytes", 0L)
                obj.has("max_allocatable_cap_bytes") -> obj.optLong("max_allocatable_cap_bytes", 0L)
                else -> (totalQuota - selfUsed)
            }.coerceAtLeast(0L)
            val capBytes = when {
                obj.has("personalCapBytes") && !obj.isNull("personalCapBytes") ->
                    obj.optLong("personalCapBytes", 0L).takeIf { it > 0L }
                obj.has("personal_cap_bytes") && !obj.isNull("personal_cap_bytes") ->
                    obj.optLong("personal_cap_bytes", 0L).takeIf { it > 0L }
                else -> null
            }
            val parsedInvite = obj.optJSONObject("invite")?.let { StoragePoolInvite.fromJson(it) }
            val parsedToken = obj.optString("inviteToken").takeIf { it.isNotBlank() && it != "null" }
                ?: parsedInvite?.token
            val parsedUrl = obj.optString("shareUrl").takeIf { it.isNotBlank() && it != "null" }
                ?: parsedInvite?.shareUrl
            return StoragePoolInfo(
                role = obj.optString("role", "owner"),
                ownerId = obj.optString("ownerId"),
                ownerName = obj.optString("ownerName", "Shared Pool"),
                ownerEmail = obj.optString("ownerEmail"),
                totalQuotaBytes = totalQuota,
                selfUsedBytes = selfUsed,
                othersUsedBytes = othersUsed,
                poolUsedBytes = poolUsed,
                poolFreeBytes = poolFree,
                maxAllocatableCapBytes = maxAlloc,
                personalCapBytes = capBytes,
                members = members,
                invite = parsedInvite,
                inviteToken = parsedToken,
                shareUrl = parsedUrl
            )
        }
    }
}

data class StoragePoolJoinResult(
    val joined: Boolean,
    val alreadyMember: Boolean = false,
    val ownerName: String,
    val oldQuotaBytes: Long,
    val newQuotaBytes: Long,
    val personalCapBytes: Long?,
    val pool: StoragePoolInfo?
) {
    companion object {
        fun fromJson(obj: JSONObject): StoragePoolJoinResult = StoragePoolJoinResult(
            joined = obj.optBoolean("joined", obj.optBoolean("success", false)),
            alreadyMember = obj.optBoolean("alreadyMember", false),
            ownerName = obj.optString("ownerName", "Shared Storage"),
            oldQuotaBytes = obj.optLong("oldQuotaBytes", 0L).coerceAtLeast(0L),
            newQuotaBytes = obj.optLong("newQuotaBytes", 0L).coerceAtLeast(0L),
            personalCapBytes = if (obj.has("personalCapBytes") && !obj.isNull("personalCapBytes")) {
                obj.optLong("personalCapBytes", 0L).takeIf { it > 0L }
            } else null,
            pool = obj.optJSONObject("pool")?.let { StoragePoolInfo.fromJson(it) }
        )
    }
}
