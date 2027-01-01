package com.photohub.compressor.sync

import android.content.Context
import android.net.Uri
import android.provider.MediaStore
import com.photohub.compressor.data.ServerPhoto
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONArray
import org.json.JSONObject
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap

data class MasterMatch(
    val masterHash: String,
    val originalName: String?
)

data class ReconciledProxyLink(
    val assetId: String,
    val proxySha256: String,
    val masterHash: String,
    val originalName: String
)

data class TrackedProxySizeEntry(
    val masterHash: String,
    val masterSizeBytes: Long,
    val localProxySizeBytes: Long,
    val isProtected: Boolean = false,
    val existsOnDevice: Boolean = true
)

object SpaceSavedCalculator {
    fun computeSpaceSavedBytes(entries: Collection<TrackedProxySizeEntry>): Long {
        var total = 0L
        val seenMasters = HashSet<String>()
        for (entry in entries) {
            val norm = entry.masterHash.trim().lowercase()
            if (norm.isEmpty() || !seenMasters.add(norm)) continue
            if (!entry.existsOnDevice || entry.isProtected) continue
            if (entry.masterSizeBytes <= 0L) continue
            val saved = (entry.masterSizeBytes - entry.localProxySizeBytes.coerceAtLeast(0L)).coerceAtLeast(0L)
            total += saved
        }
        return total
    }

    fun resolveDisplaySavedBytes(
        reconciledLocalBytes: Long?,
        serverEstimatedSavedBytes: Long?,
        stagedSavedBytes: Long = 0L
    ): Long {
        val local = reconciledLocalBytes?.takeIf { it > 0L }
        if (local != null) return local
        val server = serverEstimatedSavedBytes?.takeIf { it > 0L }
        if (server != null) return server
        return stagedSavedBytes.coerceAtLeast(0L)
    }
}

enum class TrackedAssetOrigin(val rawValue: String) {
    RESTORED_ORIGINAL("RESTORED_ORIGINAL"),
    GENERATED_PROXY("GENERATED_PROXY"),
    BACKED_UP_ORIGINAL("BACKED_UP_ORIGINAL");

    companion object {
        fun fromRaw(raw: String?): TrackedAssetOrigin? =
            entries.firstOrNull { it.rawValue.equals(raw?.trim(), ignoreCase = true) }
    }
}

/**
 * Distinct scanner skip policies across auto-backup, auto-compress, and manual Compress / Proxy All.
 */
sealed class ScannerPolicy {
    /** Auto-backup / upload scanner: skips BACKED_UP_ORIGINAL, RESTORED_ORIGINAL, and GENERATED_PROXY. */
    data object AutoBackup : ScannerPolicy()

    /** Automatic / background compression: skips RESTORED_ORIGINAL and GENERATED_PROXY. */
    data object AutoCompress : ScannerPolicy()

    /** Manual Compress / explicit Proxy All: skips GENERATED_PROXY; includes RESTORED_ORIGINAL when opted in. */
    data class ManualCompress(val includeRestoredOriginals: Boolean) : ScannerPolicy()
}

/**
 * Pure scanner policy decision helper (unit-testable without Android Context).
 */
fun evaluateScannerSkip(
    origin: TrackedAssetOrigin?,
    isInFlightSuppressed: Boolean,
    policy: ScannerPolicy,
    skipBackedUpOriginals: Boolean = false
): Boolean {
    if (isInFlightSuppressed) return true
    return when (policy) {
        ScannerPolicy.AutoBackup -> when (origin) {
            TrackedAssetOrigin.RESTORED_ORIGINAL,
            TrackedAssetOrigin.GENERATED_PROXY,
            TrackedAssetOrigin.BACKED_UP_ORIGINAL -> true
            null -> false
        }
        ScannerPolicy.AutoCompress -> when (origin) {
            TrackedAssetOrigin.RESTORED_ORIGINAL,
            TrackedAssetOrigin.GENERATED_PROXY -> true
            TrackedAssetOrigin.BACKED_UP_ORIGINAL -> skipBackedUpOriginals
            null -> false
        }
        is ScannerPolicy.ManualCompress -> when (origin) {
            TrackedAssetOrigin.GENERATED_PROXY -> true
            TrackedAssetOrigin.RESTORED_ORIGINAL -> !policy.includeRestoredOriginals
            TrackedAssetOrigin.BACKED_UP_ORIGINAL -> skipBackedUpOriginals
            null -> false
        }
    }
}

/**
 * Key-by-mediaStoreId coexistence registry (verifying that multiple local rows such as
 * `RESTORED_ORIGINAL` and a newly created `GENERATED_PROXY` can share the same `serverHash`
 * without UNIQUE(serverHash) conflicts until the user deletes the restored original).
 */
data class TrackedLocalAssetRow(
    val mediaStoreId: String,
    val serverHash: String,
    val origin: TrackedAssetOrigin
)

data class TrackedBackupMapping(
    val assetId: String,
    val serverHash: String,
    val origin: TrackedAssetOrigin
)

data class BackupReconciliationBreakdown(
    val foundOnPhone: Int = 0,
    val safelyBackedUp: Int = 0,
    val finishingOrWaiting: Int = 0,
    val matchedDuplicates: Int = 0,
    val skippedZeroByteCount: Int = 0,
    val isLimitedAccess: Boolean = false,
    val failedCount: Int = 0
) {
    val skippedCount: Int
        get() = skippedZeroByteCount

    val accountedTotal: Int
        get() = safelyBackedUp + finishingOrWaiting + matchedDuplicates + skippedCount + failedCount

    val skippedSummary: String?
        get() {
            val parts = mutableListOf<String>()
            if (skippedZeroByteCount > 0) parts.add("$skippedZeroByteCount empty or pending files")
            if (isLimitedAccess) parts.add("Limited Photos & Videos permission enabled")
            return if (parts.isEmpty()) null else parts.joinToString(" · ")
        }
}

data class ScannedLibraryItemDescriptor(
    val assetId: String,
    val isTrackedBackedUp: Boolean,
    val trackedServerHash: String? = null,
    val isProxyFilenameMatch: Boolean = false,
    val proxyPrefixKey: String? = null,
    val isZeroByteOrPending: Boolean = false,
    val isFailed: Boolean = false
)

/**
 * Pure reconciliation breakdown calculator (unit-testable without Android Context).
 */
object BackupReconciliationCalculator {
    fun compute(
        items: List<ScannedLibraryItemDescriptor>,
        serverFinishingHashes: Set<String> = emptySet(),
        isLimitedAccess: Boolean = false
    ): BackupReconciliationBreakdown {
        val normFinishing = serverFinishingHashes.map { it.trim().lowercase() }.filter { it.isNotEmpty() }.toSet()
        val seenBackedUpKeys = HashSet<String>()
        var backedUpUnique = 0
        var finishingOrWaiting = 0
        var matchedDuplicates = 0
        var skippedZeroByte = 0
        var failed = 0

        for (item in items) {
            if (item.isZeroByteOrPending) {
                skippedZeroByte++
                continue
            }
            if (item.isFailed) {
                failed++
                continue
            }
            if (item.isTrackedBackedUp) {
                val hashKey = item.trackedServerHash?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
                if (hashKey != null) {
                    if (seenBackedUpKeys.add(hashKey)) {
                        if (hashKey in normFinishing) {
                            finishingOrWaiting++
                        } else {
                            backedUpUnique++
                        }
                    } else {
                        matchedDuplicates++
                    }
                } else {
                    backedUpUnique++
                }
                continue
            }
            if (item.isProxyFilenameMatch) {
                val pKey = item.proxyPrefixKey?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }?.let { "proxy:$it" }
                if (pKey != null) {
                    if (seenBackedUpKeys.add(pKey)) {
                        backedUpUnique++
                    } else {
                        matchedDuplicates++
                    }
                } else {
                    backedUpUnique++
                }
                continue
            }
            finishingOrWaiting++
        }

        return BackupReconciliationBreakdown(
            foundOnPhone = items.size,
            safelyBackedUp = backedUpUnique,
            finishingOrWaiting = finishingOrWaiting,
            matchedDuplicates = matchedDuplicates,
            skippedZeroByteCount = skippedZeroByte,
            isLimitedAccess = isLimitedAccess,
            failedCount = failed
        )
    }
}

/**
 * Pure planner for "Re-verify Against Cloud" (unit-testable without Android Context).
 * Selects only local `BACKED_UP_ORIGINAL` / `RESTORED_ORIGINAL` assets whose `serverHash`
 * is confirmed missing or trashed on `/api/check`, keeping confirmed items skipped.
 */
object CloudReverificationPlanner {
    fun uniqueHashesToCheck(mappings: List<TrackedBackupMapping>): List<String> =
        mappings
            .filter { it.origin != TrackedAssetOrigin.GENERATED_PROXY }
            .map { it.serverHash.trim().lowercase() }
            .filter { it.isNotEmpty() }
            .distinct()

    fun findMissingAssetIds(
        mappings: List<TrackedBackupMapping>,
        serverExistsByHash: Map<String, Boolean>,
        serverInTrashByHash: Map<String, Boolean> = emptyMap()
    ): List<String> {
        val normExists = serverExistsByHash.mapKeys { it.key.trim().lowercase() }
        val normTrash = serverInTrashByHash.mapKeys { it.key.trim().lowercase() }
        val missing = mutableListOf<String>()
        for (row in mappings) {
            if (row.origin == TrackedAssetOrigin.GENERATED_PROXY) continue
            val normHash = row.serverHash.trim().lowercase()
            if (normHash.isEmpty()) continue
            val exists = normExists[normHash] == true
            val inTrash = normTrash[normHash] == true
            if (!exists || inTrash) {
                missing.add(row.assetId)
            }
        }
        return missing.distinct()
    }
}

class CoexistingAssetTrackerIndex {
    private val rowsByMediaStoreId = linkedMapOf<String, TrackedLocalAssetRow>()

    @Synchronized
    fun upsert(row: TrackedLocalAssetRow) {
        rowsByMediaStoreId[row.mediaStoreId.trim()] = row.copy(
            mediaStoreId = row.mediaStoreId.trim(),
            serverHash = row.serverHash.trim().lowercase()
        )
    }

    @Synchronized
    fun getByMediaStoreId(mediaStoreId: String): TrackedLocalAssetRow? =
        rowsByMediaStoreId[mediaStoreId.trim()]

    @Synchronized
    fun rowsForServerHash(serverHash: String): List<TrackedLocalAssetRow> {
        val norm = serverHash.trim().lowercase()
        return rowsByMediaStoreId.values.filter { it.serverHash == norm }
    }

    @Synchronized
    fun remove(mediaStoreId: String) {
        rowsByMediaStoreId.remove(mediaStoreId.trim())
    }
}

/**
 * Persists locally compressed proxy URIs, SHA-256 hashes, master-hash mappings,
 * asset origin (`RESTORED_ORIGINAL` / `GENERATED_PROXY` / `BACKED_UP_ORIGINAL`),
 * and in-flight restore suppression so restored assets and proxies are never re-uploaded.
 */
class LocalProxyTracker private constructor(context: Context) {
    private val appContext = context.applicationContext
    private val prefs = appContext.getSharedPreferences("photohub_local_proxy_tracker", Context.MODE_PRIVATE)
    private val lock = Any()

    private val assetIds = loadSet(KEY_ASSET_IDS)
    private val proxyHashes = loadSet(KEY_PROXY_HASHES)
    private val assetToMaster = loadMap(KEY_ASSET_TO_MASTER)
    private val assetToFilename = loadMap(KEY_ASSET_TO_FILENAME)
    private val proxyHashToMaster = loadMap(KEY_PROXY_HASH_TO_MASTER)
    private val masterToAssetId = loadMap(KEY_MASTER_TO_ASSET)
    private val autoHandledPhotosMasters = loadSet(KEY_AUTO_HANDLED)
    private val restoredAssetIds = loadSet(KEY_RESTORED_IDS)
    private val restoredMasterHashes = loadSet(KEY_RESTORED_MASTERS)
    private val restoredAssetToMaster = loadMap(KEY_RESTORED_ASSET_TO_MASTER)
    private val restoredMasterToAssetIds: MutableMap<String, MutableSet<String>> = HashMap<String, MutableSet<String>>().apply {
        for ((assetId, master) in restoredAssetToMaster) {
            val norm = master.trim().lowercase()
            if (assetId.isNotBlank() && norm.isNotEmpty()) {
                getOrPut(norm) { linkedSetOf() }.add(assetId)
            }
        }
    }
    private val uploadedOriginalMasterToAsset = loadMap(KEY_UPLOADED_ORIGINAL_MASTER_TO_ASSET)
    private val uploadedOriginalAssetToMaster: MutableMap<String, String> = loadMap(KEY_UPLOADED_ORIGINAL_ASSET_TO_MASTER).apply {
        for ((master, assetId) in uploadedOriginalMasterToAsset) {
            if (assetId.isNotBlank() && master.isNotBlank() && !containsKey(assetId)) {
                put(assetId, master.lowercase())
            }
        }
    }
    private val uploadedOriginalAssetIds = (uploadedOriginalMasterToAsset.values + uploadedOriginalAssetToMaster.keys)
        .filter { it.isNotBlank() }
        .toMutableSet()
    private val pendingProtectionSyncMasters = loadSet(KEY_PENDING_PROTECTION_SYNC)
    private val keepOriginalAlwaysIds = loadSet(KEY_KEEP_ORIGINAL_ALWAYS_IDS)
    private val masterSizeBytesByHash = loadLongMap(KEY_MASTER_SIZE_BYTES)
    private val proxySizeBytesByAsset = loadLongMap(KEY_PROXY_SIZE_BYTES)
    private val assetOriginById = loadMap(KEY_ASSET_ORIGIN_BY_ID)
    private val _reconciledSpaceSavedBytes = MutableStateFlow(prefs.getLong(KEY_RECONCILED_SAVED_BYTES, 0L))
    val reconciledSpaceSavedFlow: StateFlow<Long> = _reconciledSpaceSavedBytes.asStateFlow()

    // Lock-free hot-path caches for smooth Cloud grid scrolling (zero Binder IPC per tile).
    private val resolvedLiveUriCache = ConcurrentHashMap<String, Uri>()
    private val missingLiveUriHashes: MutableSet<String> = Collections.synchronizedSet(HashSet())

    // In-memory race-window suppression while MediaStore IS_PENDING=1 -> persist -> IS_PENDING=0 runs
    private val inFlightSuppressedKeys: MutableSet<String> = Collections.synchronizedSet(HashSet())
    private val activeRestoreOps = java.util.concurrent.atomic.AtomicInteger(0)

    private fun extractTrailingMediaId(uriOrId: String): String? {
        val clean = uriOrId.trim()
        if (clean.isEmpty()) return null
        if (clean.all { it.isDigit() }) return clean
        val lastSeg = clean.substringAfterLast('/')
        return lastSeg.takeIf { it.isNotEmpty() && it.all { ch -> ch.isDigit() } }
    }

    fun hasActiveRestores(): Boolean = activeRestoreOps.get() > 0 || inFlightSuppressedKeys.isNotEmpty()

    fun beginInFlightRestore() {
        activeRestoreOps.incrementAndGet()
    }

    fun suppressInFlightAsset(uriOrId: String) {
        val clean = uriOrId.trim()
        if (clean.isEmpty()) return
        inFlightSuppressedKeys.add(clean)
        extractTrailingMediaId(clean)?.let { inFlightSuppressedKeys.add(it) }
    }

    fun endInFlightRestore(uriOrId: String? = null) {
        if (!uriOrId.isNullOrBlank()) {
            val clean = uriOrId.trim()
            inFlightSuppressedKeys.remove(clean)
            extractTrailingMediaId(clean)?.let { inFlightSuppressedKeys.remove(it) }
        }
        activeRestoreOps.updateAndGet { (it - 1).coerceAtLeast(0) }
    }

    fun isInFlightSuppressed(uriOrId: String): Boolean {
        val clean = uriOrId.trim()
        if (clean.isEmpty()) return false
        if (inFlightSuppressedKeys.contains(clean)) return true
        val mediaId = extractTrailingMediaId(clean)
        return mediaId != null && inFlightSuppressedKeys.contains(mediaId)
    }

    fun assetOrigin(assetId: String): TrackedAssetOrigin? = synchronized(lock) {
        val clean = assetId.trim()
        TrackedAssetOrigin.fromRaw(assetOriginById[clean])
            ?: when {
                restoredAssetIds.contains(clean) -> TrackedAssetOrigin.RESTORED_ORIGINAL
                assetIds.contains(clean) -> TrackedAssetOrigin.GENERATED_PROXY
                uploadedOriginalAssetIds.contains(clean) -> TrackedAssetOrigin.BACKED_UP_ORIGINAL
                else -> null
            }
    }

    fun shouldSkipAutoBackup(assetId: String, skipBackedUpOriginals: Boolean = false): Boolean =
        shouldSkipAsset(
            assetId = assetId,
            policy = if (skipBackedUpOriginals) ScannerPolicy.AutoBackup else ScannerPolicy.AutoCompress,
            skipBackedUpOriginals = skipBackedUpOriginals
        )

    fun shouldSkipAsset(
        assetId: String,
        policy: ScannerPolicy,
        skipBackedUpOriginals: Boolean = false
    ): Boolean {
        val suppressed = isInFlightSuppressed(assetId)
        val origin = assetOrigin(assetId)
        return evaluateScannerSkip(
            origin = origin,
            isInFlightSuppressed = suppressed,
            policy = policy,
            skipBackedUpOriginals = skipBackedUpOriginals
        )
    }

    fun restoredMasterHash(assetId: String): String? = synchronized(lock) {
        restoredAssetToMaster[assetId.trim()]?.takeIf { it.isNotBlank() }
    }

    fun countLiveRestoredOriginals(): Int {
        val ids = synchronized(lock) { restoredAssetIds.toList() }
        if (ids.isEmpty()) return 0
        var live = 0
        for (raw in ids) {
            val exists = runCatching {
                appContext.contentResolver.query(
                    Uri.parse(raw),
                    arrayOf(MediaStore.MediaColumns._ID),
                    null,
                    null,
                    null
                )?.use { it.moveToFirst() } ?: false
            }.getOrDefault(false)
            if (exists) live++
        }
        return live
    }

    /**
     * Removes a specific deleted restored original URI from restored tracking after the user
     * confirms deletion in Review & Free Space (preserving the newly saved proxy row).
     */
    fun clearRestoredAsset(assetId: String) {
        val clean = assetId.trim()
        if (clean.isEmpty()) return
        synchronized(lock) {
            restoredAssetIds.remove(clean)
            val master = restoredAssetToMaster.remove(clean)
            if (!master.isNullOrBlank()) {
                val norm = master.lowercase()
                val set = restoredMasterToAssetIds[norm]
                set?.remove(clean)
                if (set.isNullOrEmpty()) {
                    restoredMasterToAssetIds.remove(norm)
                    restoredMasterHashes.remove(norm)
                }
            }
            if (assetOriginById[clean] == TrackedAssetOrigin.RESTORED_ORIGINAL.rawValue) {
                assetOriginById.remove(clean)
            }
            saveSet(KEY_RESTORED_IDS, restoredAssetIds)
            saveSet(KEY_RESTORED_MASTERS, restoredMasterHashes)
            saveMap(KEY_RESTORED_ASSET_TO_MASTER, restoredAssetToMaster)
            saveMap(KEY_ASSET_ORIGIN_BY_ID, assetOriginById)
        }
    }

    fun isKnownSyncedServerHash(hash: String): Boolean {
        val norm = hash.trim().lowercase()
        if (norm.isEmpty()) return false
        return synchronized(lock) {
            restoredMasterHashes.contains(norm) ||
                masterToAssetId.containsKey(norm) ||
                uploadedOriginalMasterToAsset.containsKey(norm)
        }
    }

    fun isKnownProxy(assetId: String): Boolean = synchronized(lock) {
        assetIds.contains(assetId)
    }

    fun markKeepOriginalAlways(assetId: String) {
        val clean = assetId.trim()
        if (clean.isEmpty()) return
        synchronized(lock) {
            if (keepOriginalAlwaysIds.add(clean)) {
                saveSet(KEY_KEEP_ORIGINAL_ALWAYS_IDS, keepOriginalAlwaysIds)
            }
        }
    }

    fun isKeptOriginalAlways(assetId: String): Boolean = synchronized(lock) {
        keepOriginalAlwaysIds.contains(assetId.trim())
    }

    fun allKeepOriginalAlwaysIds(): Set<String> = synchronized(lock) {
        HashSet(keepOriginalAlwaysIds)
    }

    fun hasPersistedProxyMapping(masterHash: String): Boolean {
        val norm = masterHash.trim().lowercase()
        if (norm.isEmpty()) return false
        return synchronized(lock) {
            val proxyAssetId = masterToAssetId[norm]
            !proxyAssetId.isNullOrBlank() && assetToMaster[proxyAssetId]?.equals(norm, ignoreCase = true) == true
        }
    }

    fun trackedProxyAssetId(forMasterHash: String): String? {
        val norm = forMasterHash.trim().lowercase()
        if (norm.isEmpty()) return null
        return synchronized(lock) {
            masterToAssetId[norm]?.takeIf { it.isNotBlank() }
        }
    }

    fun allTrackedProxyAssetToMaster(): Map<String, String> = synchronized(lock) {
        HashMap(assetToMaster)
    }

    fun allTrackedLocalAssetIdsByMaster(): Map<String, List<String>> = synchronized(lock) {
        val map = HashMap<String, MutableList<String>>()
        for ((master, assetId) in masterToAssetId) {
            if (master.isNotBlank() && assetId.isNotBlank()) {
                map.getOrPut(master.lowercase()) { mutableListOf() }.add(assetId)
            }
        }
        for ((master, ids) in restoredMasterToAssetIds) {
            val valid = ids.filter { it.isNotBlank() }
            if (master.isNotBlank() && valid.isNotEmpty()) {
                map.getOrPut(master.lowercase()) { mutableListOf() }.addAll(valid)
            }
        }
        for ((master, assetId) in uploadedOriginalMasterToAsset) {
            if (master.isNotBlank() && assetId.isNotBlank()) {
                map.getOrPut(master.lowercase()) { mutableListOf() }.add(assetId)
            }
        }
        map
    }

    fun isKnownProxySha256(sha256: String): Boolean = synchronized(lock) {
        proxyHashes.contains(sha256.lowercase())
    }

    fun masterLookup(assetId: String): MasterMatch? = synchronized(lock) {
        val master = assetToMaster[assetId]?.takeIf { it.isNotEmpty() } ?: return null
        MasterMatch(master, assetToFilename[assetId])
    }

    fun anyMasterHash(assetId: String): String? = synchronized(lock) {
        assetToMaster[assetId]?.takeIf { it.isNotEmpty() }
            ?: restoredAssetToMaster[assetId]?.takeIf { it.isNotEmpty() }
            ?: uploadedOriginalAssetToMaster[assetId]?.takeIf { it.isNotEmpty() }
            ?: if (uploadedOriginalAssetIds.contains(assetId)) {
                uploadedOriginalMasterToAsset.entries.firstOrNull { it.value == assetId }?.key
            } else {
                null
            }
    }

    fun masterHashForProxySha256(sha256: String): String? = synchronized(lock) {
        proxyHashToMaster[sha256.lowercase()]
    }

    fun isMasterHandledForPhotos(masterHash: String): Boolean = synchronized(lock) {
        autoHandledPhotosMasters.contains(masterHash.lowercase())
    }

    fun markMasterHandledForPhotos(masterHash: String) {
        val norm = masterHash.lowercase()
        if (norm.isEmpty()) return
        synchronized(lock) {
            autoHandledPhotosMasters.add(norm)
            saveSet(KEY_AUTO_HANDLED, autoHandledPhotosMasters)
        }
    }

    fun liveProxyAssetId(masterHash: String): String? {
        val savedId = synchronized(lock) { masterToAssetId[masterHash.lowercase()] } ?: return null
        val uri = Uri.parse(savedId)
        return try {
            appContext.contentResolver.query(
                uri,
                arrayOf(MediaStore.MediaColumns._ID),
                null,
                null,
                null
            )?.use { cursor ->
                if (cursor.moveToFirst()) savedId else null
            }
        } catch (_: Exception) {
            null
        }
    }

    fun markAsProxy(
        assetId: String,
        proxySha256: String,
        masterHash: String? = null,
        originalName: String? = null,
        additionalProxyHashes: List<String> = emptyList(),
        masterSizeBytes: Long? = null,
        localProxySizeBytes: Long? = null,
        isGeneratedProxy: Boolean = true
    ) {
        synchronized(lock) {
            val allProxyHashes = (listOf(proxySha256) + additionalProxyHashes)
                .map { it.trim().lowercase() }
                .filter { it.isNotEmpty() }
                .distinct()

            assetIds.add(assetId)
            saveSet(KEY_ASSET_IDS, assetIds)
            assetOriginById[assetId] = TrackedAssetOrigin.GENERATED_PROXY.rawValue
            saveMap(KEY_ASSET_ORIGIN_BY_ID, assetOriginById)

            if (allProxyHashes.isNotEmpty()) {
                proxyHashes.addAll(allProxyHashes)
                saveSet(KEY_PROXY_HASHES, proxyHashes)
            }

            if (!masterHash.isNullOrBlank()) {
                val normMaster = masterHash.lowercase()
                assetToMaster[assetId] = normMaster
                masterToAssetId[normMaster] = assetId
                autoHandledPhotosMasters.add(normMaster)
                missingLiveUriHashes.remove(normMaster)
                runCatching { Uri.parse(assetId) }.getOrNull()?.let { uri ->
                    resolvedLiveUriCache.putIfAbsent(normMaster, uri)
                }
                saveMap(KEY_ASSET_TO_MASTER, assetToMaster)
                saveMap(KEY_MASTER_TO_ASSET, masterToAssetId)
                saveSet(KEY_AUTO_HANDLED, autoHandledPhotosMasters)
                if (allProxyHashes.isNotEmpty()) {
                    for (pHash in allProxyHashes) {
                        proxyHashToMaster[pHash] = normMaster
                    }
                    saveMap(KEY_PROXY_HASH_TO_MASTER, proxyHashToMaster)
                }
                if (masterSizeBytes != null && masterSizeBytes > 0L) {
                    masterSizeBytesByHash[normMaster] = masterSizeBytes
                    saveLongMap(KEY_MASTER_SIZE_BYTES, masterSizeBytesByHash)
                }
            }

            if (localProxySizeBytes != null && localProxySizeBytes >= 0L) {
                proxySizeBytesByAsset[assetId] = localProxySizeBytes
                saveLongMap(KEY_PROXY_SIZE_BYTES, proxySizeBytesByAsset)
            }

            if (!originalName.isNullOrBlank()) {
                assetToFilename[assetId] = originalName
                saveMap(KEY_ASSET_TO_FILENAME, assetToFilename)
            }

            recomputeCachedSpaceSavedLocked()
        }
    }

    fun trackedProxyAssetIds(masterHashes: Set<String>): List<String> {
        val normHashes = masterHashes
            .map { it.trim().lowercase() }
            .filter { it.isNotEmpty() }
            .toSet()
        if (normHashes.isEmpty()) return emptyList()
        return synchronized(lock) {
            val result = linkedSetOf<String>()
            for (h in normHashes) {
                val direct = masterToAssetId[h]
                if (!direct.isNullOrBlank() && !restoredAssetIds.contains(direct)) {
                    result.add(direct)
                }
            }
            for ((assetId, mappedMaster) in assetToMaster) {
                if (mappedMaster.trim().lowercase() in normHashes && !restoredAssetIds.contains(assetId)) {
                    result.add(assetId)
                }
            }
            result.toList()
        }
    }

    fun clearProxyMappings(deletedAssetIds: Collection<String>) {
        val idSet = deletedAssetIds.filter { it.isNotBlank() }.toSet()
        if (idSet.isEmpty()) return
        synchronized(lock) {
            for (id in idSet) {
                assetIds.remove(id)
                assetToMaster.remove(id)
                assetToFilename.remove(id)
            }
            val mastersToRemove = masterToAssetId
                .filterValues { it in idSet }
                .keys
                .toList()
            for (master in mastersToRemove) {
                masterToAssetId.remove(master)
                resolvedLiveUriCache.remove(master)
                missingLiveUriHashes.remove(master)
            }
            saveSet(KEY_ASSET_IDS, assetIds)
            saveMap(KEY_ASSET_TO_MASTER, assetToMaster)
            saveMap(KEY_ASSET_TO_FILENAME, assetToFilename)
            saveMap(KEY_MASTER_TO_ASSET, masterToAssetId)
        }
    }

    fun isRestoredOriginal(assetId: String): Boolean = synchronized(lock) {
        restoredAssetIds.contains(assetId)
    }

    fun isRestoredMasterHash(masterHash: String): Boolean = synchronized(lock) {
        restoredMasterHashes.contains(masterHash.lowercase())
    }

    fun liveRestoredAssetId(masterHash: String): String? {
        val normMaster = masterHash.trim().lowercase()
        if (normMaster.isEmpty()) return null
        val candidateIds = synchronized(lock) {
            restoredMasterToAssetIds[normMaster]?.toList().orEmpty()
        }
        if (candidateIds.isEmpty()) return null
        for (raw in candidateIds) {
            val exists = runCatching {
                appContext.contentResolver.query(
                    Uri.parse(raw),
                    arrayOf(MediaStore.MediaColumns._ID),
                    null,
                    null,
                    null
                )?.use { it.moveToFirst() } ?: false
            }.getOrDefault(false)
            if (exists) return raw
        }
        return null
    }

    fun markRestoredOriginal(
        assetId: String?,
        masterHash: String,
        alreadyBackedUp: Boolean = true
    ) {
        val normMaster = masterHash.trim().lowercase()
        synchronized(lock) {
            if (!assetId.isNullOrBlank()) {
                restoredAssetIds.add(assetId)
                saveSet(KEY_RESTORED_IDS, restoredAssetIds)
                assetOriginById[assetId] = TrackedAssetOrigin.RESTORED_ORIGINAL.rawValue
                saveMap(KEY_ASSET_ORIGIN_BY_ID, assetOriginById)
                if (normMaster.isNotEmpty()) {
                    restoredAssetToMaster[assetId] = normMaster
                    restoredMasterToAssetIds.getOrPut(normMaster) { linkedSetOf() }.add(assetId)
                    missingLiveUriHashes.remove(normMaster)
                    runCatching { Uri.parse(assetId) }.getOrNull()?.let { resolvedLiveUriCache[normMaster] = it }
                    saveMap(KEY_RESTORED_ASSET_TO_MASTER, restoredAssetToMaster)
                }
            }
            if (normMaster.isNotEmpty()) {
                restoredMasterHashes.add(normMaster)
                saveSet(KEY_RESTORED_MASTERS, restoredMasterHashes)
            }
            recomputeCachedSpaceSavedLocked()
        }
    }

    fun markUploadedOriginal(assetId: String, masterHash: String) {
        val normMaster = masterHash.trim().lowercase()
        val cleanId = assetId.trim()
        if (normMaster.isEmpty() || cleanId.isEmpty()) return
        synchronized(lock) {
            uploadedOriginalAssetIds.add(cleanId)
            if (uploadedOriginalAssetToMaster[cleanId] != normMaster) {
                uploadedOriginalAssetToMaster[cleanId] = normMaster
                saveMap(KEY_UPLOADED_ORIGINAL_ASSET_TO_MASTER, uploadedOriginalAssetToMaster)
            }
            if (!assetOriginById.containsKey(cleanId)) {
                assetOriginById[cleanId] = TrackedAssetOrigin.BACKED_UP_ORIGINAL.rawValue
                saveMap(KEY_ASSET_ORIGIN_BY_ID, assetOriginById)
            }
            missingLiveUriHashes.remove(normMaster)
            runCatching { Uri.parse(cleanId) }.getOrNull()?.let { resolvedLiveUriCache.putIfAbsent(normMaster, it) }
            if (uploadedOriginalMasterToAsset[normMaster] != cleanId) {
                uploadedOriginalMasterToAsset[normMaster] = cleanId
                saveMap(KEY_UPLOADED_ORIGINAL_MASTER_TO_ASSET, uploadedOriginalMasterToAsset)
            }
        }
    }

    /**
     * Returns all locally tracked `BACKED_UP_ORIGINAL` and `RESTORED_ORIGINAL` asset->serverHash mappings
     * so "Re-verify Against Cloud" can batch-check them via `POST /api/check`.
     */
    fun allBackedUpAndRestoredAssetMappings(): List<TrackedBackupMapping> = synchronized(lock) {
        val out = mutableListOf<TrackedBackupMapping>()
        val seen = HashSet<String>()
        for ((assetId, rawMaster) in restoredAssetToMaster) {
            val cleanId = assetId.trim()
            val norm = rawMaster.trim().lowercase()
            if (cleanId.isNotEmpty() && norm.isNotEmpty() && seen.add(cleanId)) {
                out.add(TrackedBackupMapping(cleanId, norm, TrackedAssetOrigin.RESTORED_ORIGINAL))
            }
        }
        for ((assetId, rawMaster) in uploadedOriginalAssetToMaster) {
            val cleanId = assetId.trim()
            val norm = rawMaster.trim().lowercase()
            if (cleanId.isNotEmpty() && norm.isNotEmpty() && seen.add(cleanId)) {
                out.add(TrackedBackupMapping(cleanId, norm, TrackedAssetOrigin.BACKED_UP_ORIGINAL))
            }
        }
        for ((rawMaster, assetId) in uploadedOriginalMasterToAsset) {
            val cleanId = assetId.trim()
            val norm = rawMaster.trim().lowercase()
            if (cleanId.isNotEmpty() && norm.isNotEmpty() && seen.add(cleanId)) {
                out.add(TrackedBackupMapping(cleanId, norm, TrackedAssetOrigin.BACKED_UP_ORIGINAL))
            }
        }
        out
    }

    /**
     * Safely clears stale local `BACKED_UP_ORIGINAL` / `RESTORED_ORIGINAL` marks for items confirmed
     * missing on the server during "Re-verify Against Cloud", without touching local files or
     * `GENERATED_PROXY` entries.
     */
    fun clearStaleBackupMarks(targetAssetIds: Collection<String>) {
        val idSet = targetAssetIds.map { it.trim() }.filter { it.isNotEmpty() }.toSet()
        if (idSet.isEmpty()) return
        synchronized(lock) {
            var dirtyUploadedMap = false
            var dirtyUploadedAssetMap = false
            var dirtyRestoredIds = false
            var dirtyRestoredMap = false
            var dirtyRestoredMasters = false
            var dirtyOrigins = false
            var dirtyHandled = false

            for (id in idSet) {
                if (assetIds.contains(id)) continue

                uploadedOriginalAssetIds.remove(id)
                val oldMaster = uploadedOriginalAssetToMaster.remove(id)
                if (oldMaster != null) {
                    dirtyUploadedAssetMap = true
                    if (autoHandledPhotosMasters.remove(oldMaster.lowercase())) dirtyHandled = true
                }
                if (restoredAssetIds.remove(id)) dirtyRestoredIds = true
                val restoredMaster = restoredAssetToMaster.remove(id)
                if (restoredMaster != null) {
                    dirtyRestoredMap = true
                    val norm = restoredMaster.lowercase()
                    val set = restoredMasterToAssetIds[norm]
                    set?.remove(id)
                    if (set.isNullOrEmpty()) {
                        restoredMasterToAssetIds.remove(norm)
                        if (restoredMasterHashes.remove(norm)) dirtyRestoredMasters = true
                    }
                }
                val origin = assetOriginById[id]
                if (origin != null && origin != TrackedAssetOrigin.GENERATED_PROXY.rawValue) {
                    assetOriginById.remove(id)
                    dirtyOrigins = true
                }
            }

            val staleMasters = uploadedOriginalMasterToAsset
                .filterValues { it in idSet }
                .keys
                .toList()
            for (master in staleMasters) {
                uploadedOriginalMasterToAsset.remove(master)
                dirtyUploadedMap = true
                if (autoHandledPhotosMasters.remove(master.lowercase())) dirtyHandled = true
            }

            if (dirtyUploadedMap) saveMap(KEY_UPLOADED_ORIGINAL_MASTER_TO_ASSET, uploadedOriginalMasterToAsset)
            if (dirtyUploadedAssetMap) saveMap(KEY_UPLOADED_ORIGINAL_ASSET_TO_MASTER, uploadedOriginalAssetToMaster)
            if (dirtyRestoredIds) saveSet(KEY_RESTORED_IDS, restoredAssetIds)
            if (dirtyRestoredMap) saveMap(KEY_RESTORED_ASSET_TO_MASTER, restoredAssetToMaster)
            if (dirtyRestoredMasters) saveSet(KEY_RESTORED_MASTERS, restoredMasterHashes)
            if (dirtyOrigins) saveMap(KEY_ASSET_ORIGIN_BY_ID, assetOriginById)
            if (dirtyHandled) saveSet(KEY_AUTO_HANDLED, autoHandledPhotosMasters)
        }
    }

    /**
     * Returns true if [assetId] is a full-resolution original already verified/uploaded to the server.
     * Used in Backup Only mode so originals kept on the phone are not repeatedly queued for upload.
     */
    fun isUploadedOriginal(assetId: String): Boolean = synchronized(lock) {
        uploadedOriginalAssetIds.contains(assetId)
    }

    private fun isLiveMediaStoreUri(rawUri: String): Boolean {
        if (rawUri.isBlank()) return false
        val uri = runCatching { Uri.parse(rawUri) }.getOrNull() ?: return false
        return runCatching {
            val cols = if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.R) {
                arrayOf(MediaStore.MediaColumns._ID, MediaStore.MediaColumns.IS_TRASHED)
            } else {
                arrayOf(MediaStore.MediaColumns._ID)
            }
            appContext.contentResolver.query(uri, cols, null, null, null)?.use { cursor ->
                if (!cursor.moveToFirst()) return@use false
                if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.R) {
                    val trashedIdx = cursor.getColumnIndex(MediaStore.MediaColumns.IS_TRASHED)
                    if (trashedIdx >= 0 && cursor.getInt(trashedIdx) != 0) return@use false
                }
                true
            } ?: false
        }.getOrDefault(false)
    }

    fun liveUploadedOriginalAssetId(masterHash: String): String? {
        val normMaster = masterHash.trim().lowercase()
        if (normMaster.isEmpty()) return null
        val savedId = synchronized(lock) { uploadedOriginalMasterToAsset[normMaster] } ?: return null
        return if (isLiveMediaStoreUri(savedId)) savedId else null
    }

    private fun candidateGalleryUriStringsLocked(normMaster: String): List<String> {
        val list = linkedSetOf<String>()
        restoredMasterToAssetIds[normMaster]?.forEach { assetId ->
            if (assetId.isNotBlank()) list.add(assetId)
        }
        uploadedOriginalMasterToAsset[normMaster]?.takeIf { it.isNotBlank() }?.let { list.add(it) }
        masterToAssetId[normMaster]?.takeIf { it.isNotBlank() }?.let { list.add(it) }
        return list.toList()
    }

    /**
     * Pure in-memory O(1) candidate URI lookup (zero Binder IPC) ordered by:
     * restored original -> still-present uploaded original -> local compressed proxy.
     */
    fun candidateGalleryAssetUris(masterHash: String): List<Uri> {
        val normMaster = masterHash.trim().lowercase()
        if (normMaster.isEmpty()) return emptyList()
        val rawList = synchronized(lock) { candidateGalleryUriStringsLocked(normMaster) }
        return rawList.mapNotNull { runCatching { Uri.parse(it) }.getOrNull() }
    }

    fun cachedLiveGalleryUri(masterHash: String): Uri? {
        val norm = masterHash.trim().lowercase()
        if (norm.isEmpty()) return null
        return resolvedLiveUriCache[norm]
    }

    fun isKnownMissingLiveGalleryUri(masterHash: String): Boolean {
        val norm = masterHash.trim().lowercase()
        return norm.isNotEmpty() && missingLiveUriHashes.contains(norm)
    }

    fun markLiveUriConfirmed(masterHash: String, uri: Uri) {
        val norm = masterHash.trim().lowercase()
        if (norm.isEmpty()) return
        resolvedLiveUriCache[norm] = uri
        missingLiveUriHashes.remove(norm)
    }

    fun markLiveUriMissing(masterHash: String) {
        val norm = masterHash.trim().lowercase()
        if (norm.isEmpty()) return
        resolvedLiveUriCache.remove(norm)
        missingLiveUriHashes.add(norm)
    }

    fun invalidateLiveUri(masterHash: String, failedUri: Uri? = null) {
        val norm = masterHash.trim().lowercase()
        if (norm.isEmpty()) return
        if (failedUri == null) {
            resolvedLiveUriCache.remove(norm)
        } else {
            resolvedLiveUriCache.remove(norm, failedUri)
        }
        missingLiveUriHashes.remove(norm)
    }

    /**
     * Verifies all tracked URIs for [masterHashes] against a single-pass MediaStore [liveUriSet]
     * in pure O(1) RAM (eliminating thousands of per-photo Binder IPC queries).
     * Returns the set of normalized master hashes confirmed live in native Gallery.
     */
    fun primeLiveUriCacheFromLiveSet(masterHashes: Collection<String>, liveUriSet: Set<String>): Set<String> {
        val confirmed = HashSet<String>(masterHashes.size)
        synchronized(lock) {
            for (rawHash in masterHashes) {
                val norm = rawHash.trim().lowercase()
                if (norm.isEmpty()) continue
                val candidates = candidateGalleryUriStringsLocked(norm)
                val liveMatch = candidates.firstOrNull { it in liveUriSet }
                if (liveMatch != null) {
                    runCatching { Uri.parse(liveMatch) }.getOrNull()?.let {
                        resolvedLiveUriCache[norm] = it
                    }
                    missingLiveUriHashes.remove(norm)
                    confirmed.add(norm)
                } else {
                    resolvedLiveUriCache.remove(norm)
                    missingLiveUriHashes.add(norm)
                }
            }
        }
        return confirmed
    }

    /**
     * Batch-commits reconciled proxy & uploaded-original links with ONE SharedPreferences JSON write
     * instead of O(N²) per-item serialization inside reconcile/sync loops.
     */
    fun batchRecordReconciledLinks(
        proxies: List<ReconciledProxyLink>,
        uploadedOriginals: List<Pair<String, String>>
    ) {
        if (proxies.isEmpty() && uploadedOriginals.isEmpty()) return
        synchronized(lock) {
            var dirtyAssetIds = false
            var dirtyProxyHashes = false
            var dirtyAssetToMaster = false
            var dirtyMasterToAsset = false
            var dirtyAutoHandled = false
            var dirtyProxyHashToMaster = false
            var dirtyAssetToFilename = false
            var dirtyUploadedOriginals = false

            for (item in proxies) {
                val cleanId = item.assetId.trim()
                val normMaster = item.masterHash.trim().lowercase()
                val normProxy = item.proxySha256.trim().lowercase()
                if (cleanId.isEmpty()) continue

                if (assetIds.add(cleanId)) dirtyAssetIds = true
                if (normProxy.isNotEmpty() && proxyHashes.add(normProxy)) dirtyProxyHashes = true
                if (normMaster.isNotEmpty()) {
                    if (assetToMaster[cleanId] != normMaster) {
                        assetToMaster[cleanId] = normMaster
                        dirtyAssetToMaster = true
                    }
                    if (masterToAssetId[normMaster] != cleanId) {
                        masterToAssetId[normMaster] = cleanId
                        dirtyMasterToAsset = true
                    }
                    if (autoHandledPhotosMasters.add(normMaster)) dirtyAutoHandled = true
                    if (normProxy.isNotEmpty() && proxyHashToMaster[normProxy] != normMaster) {
                        proxyHashToMaster[normProxy] = normMaster
                        dirtyProxyHashToMaster = true
                    }
                    missingLiveUriHashes.remove(normMaster)
                    runCatching { Uri.parse(cleanId) }.getOrNull()?.let {
                        resolvedLiveUriCache.putIfAbsent(normMaster, it)
                    }
                }
                if (item.originalName.isNotBlank() && assetToFilename[cleanId] != item.originalName) {
                    assetToFilename[cleanId] = item.originalName
                    dirtyAssetToFilename = true
                }
            }

            var dirtyUploadedAssetMap = false
            for ((assetId, masterHash) in uploadedOriginals) {
                val cleanId = assetId.trim()
                val normMaster = masterHash.trim().lowercase()
                if (cleanId.isEmpty() || normMaster.isEmpty()) continue
                uploadedOriginalAssetIds.add(cleanId)
                if (uploadedOriginalAssetToMaster[cleanId] != normMaster) {
                    uploadedOriginalAssetToMaster[cleanId] = normMaster
                    dirtyUploadedAssetMap = true
                }
                missingLiveUriHashes.remove(normMaster)
                runCatching { Uri.parse(cleanId) }.getOrNull()?.let {
                    resolvedLiveUriCache.putIfAbsent(normMaster, it)
                }
                if (uploadedOriginalMasterToAsset[normMaster] != cleanId) {
                    uploadedOriginalMasterToAsset[normMaster] = cleanId
                    dirtyUploadedOriginals = true
                }
            }

            if (dirtyAssetIds) saveSet(KEY_ASSET_IDS, assetIds)
            if (dirtyProxyHashes) saveSet(KEY_PROXY_HASHES, proxyHashes)
            if (dirtyAssetToMaster) saveMap(KEY_ASSET_TO_MASTER, assetToMaster)
            if (dirtyMasterToAsset) saveMap(KEY_MASTER_TO_ASSET, masterToAssetId)
            if (dirtyAutoHandled) saveSet(KEY_AUTO_HANDLED, autoHandledPhotosMasters)
            if (dirtyProxyHashToMaster) saveMap(KEY_PROXY_HASH_TO_MASTER, proxyHashToMaster)
            if (dirtyAssetToFilename) saveMap(KEY_ASSET_TO_FILENAME, assetToFilename)
            if (dirtyUploadedOriginals) saveMap(KEY_UPLOADED_ORIGINAL_MASTER_TO_ASSET, uploadedOriginalMasterToAsset)
            if (dirtyUploadedAssetMap) saveMap(KEY_UPLOADED_ORIGINAL_ASSET_TO_MASTER, uploadedOriginalAssetToMaster)
        }
    }

    /**
     * Returns the best live MediaStore content URI currently in the phone's native Gallery for [masterHash],
     * preferring restored original -> still-present uploaded original -> local compressed proxy.
     */
    fun liveGalleryAssetUri(masterHash: String): Uri? {
        val normMaster = masterHash.trim().lowercase()
        if (normMaster.isEmpty()) return null
        val orderedCandidates = synchronized(lock) {
            candidateGalleryUriStringsLocked(normMaster)
        }
        for (raw in orderedCandidates) {
            if (isLiveMediaStoreUri(raw)) {
                val parsed = Uri.parse(raw)
                resolvedLiveUriCache[normMaster] = parsed
                missingLiveUriHashes.remove(normMaster)
                return parsed
            }
        }
        resolvedLiveUriCache.remove(normMaster)
        missingLiveUriHashes.add(normMaster)
        return null
    }

    fun hasAnyLiveGalleryAsset(masterHash: String): Boolean = liveGalleryAssetUri(masterHash) != null

    fun clearRestoredProtection(masterHash: String) {
        val normMaster = masterHash.trim().lowercase()
        if (normMaster.isEmpty()) return
        synchronized(lock) {
            restoredMasterHashes.remove(normMaster)
            pendingProtectionSyncMasters.remove(normMaster)
            val matching = restoredMasterToAssetIds.remove(normMaster)?.toList()
                ?: restoredAssetToMaster.filterValues { it == normMaster }.keys.toList()
            var dirtyUploaded = false
            for (assetId in matching) {
                restoredAssetIds.remove(assetId)
                restoredAssetToMaster.remove(assetId)
                // Preserve asset link as uploaded original so Cloud browsing remains zero-download while Optimize can re-proxy it.
                if (assetId.isNotBlank() && !assetIds.contains(assetId) && uploadedOriginalMasterToAsset[normMaster].isNullOrBlank()) {
                    uploadedOriginalMasterToAsset[normMaster] = assetId
                    uploadedOriginalAssetIds.add(assetId)
                    dirtyUploaded = true
                }
            }
            resolvedLiveUriCache.remove(normMaster)
            missingLiveUriHashes.remove(normMaster)
            saveSet(KEY_RESTORED_MASTERS, restoredMasterHashes)
            saveSet(KEY_RESTORED_IDS, restoredAssetIds)
            saveMap(KEY_RESTORED_ASSET_TO_MASTER, restoredAssetToMaster)
            saveSet(KEY_PENDING_PROTECTION_SYNC, pendingProtectionSyncMasters)
            if (dirtyUploaded) {
                saveMap(KEY_UPLOADED_ORIGINAL_MASTER_TO_ASSET, uploadedOriginalMasterToAsset)
            }
        }
    }

    fun markPendingProtectionSync(masterHashes: Collection<String>) {
        val cleaned = masterHashes.map { it.trim().lowercase() }.filter { it.isNotEmpty() }
        if (cleaned.isEmpty()) return
        synchronized(lock) {
            var dirty = false
            for (h in cleaned) {
                if (pendingProtectionSyncMasters.add(h)) dirty = true
            }
            if (dirty) saveSet(KEY_PENDING_PROTECTION_SYNC, pendingProtectionSyncMasters)
        }
    }

    fun clearPendingProtectionSync(masterHashes: Collection<String>) {
        val cleaned = masterHashes.map { it.trim().lowercase() }.filter { it.isNotEmpty() }
        if (cleaned.isEmpty()) return
        synchronized(lock) {
            var dirty = false
            for (h in cleaned) {
                if (pendingProtectionSyncMasters.remove(h)) dirty = true
            }
            if (dirty) saveSet(KEY_PENDING_PROTECTION_SYNC, pendingProtectionSyncMasters)
        }
    }

    fun isPendingProtectionSync(masterHash: String): Boolean {
        val norm = masterHash.trim().lowercase()
        if (norm.isEmpty()) return false
        return synchronized(lock) { pendingProtectionSyncMasters.contains(norm) }
    }

    fun pendingProtectionSyncHashes(): List<String> = synchronized(lock) {
        pendingProtectionSyncMasters.toList()
    }

    /**
     * Reconciles local restored-original locks with the server's authoritative `keepOriginalOnDevice` set:
     * - Items unlocked on the webpage (`keepOriginalOnDevice == false`) are unlocked locally so they vanish
     *   from Protected and become immediately eligible for re-proxying in Backup/Compress.
     * - Items protected on the webpage (`keepOriginalOnDevice == true`) are protected locally too.
     */
    fun syncProtectedMasterHashesFromServer(
        serverProtectedHashes: Set<String>,
        scopedToHashes: Set<String>? = null
    ): Boolean {
        val normalizedProtected = serverProtectedHashes
            .map { it.trim().lowercase() }
            .filter { it.isNotEmpty() }
            .toSet()

        return synchronized(lock) {
            var dirtyRestoredMasters = false
            var dirtyRestoredAssets = false
            var dirtyRestoredMap = false
            var dirtyUploaded = false

            // 1. Unlock locally protected items no longer protected on the server (e.g. Allow Re-Proxy from webpage)
            for (h in restoredMasterHashes.toList()) {
                if (scopedToHashes != null && h !in scopedToHashes) continue
                if (h in pendingProtectionSyncMasters) continue
                if (h !in normalizedProtected) {
                    restoredMasterHashes.remove(h)
                    dirtyRestoredMasters = true
                    val linkedIds = restoredMasterToAssetIds.remove(h)?.toList()
                        ?: restoredAssetToMaster.filterValues { it == h }.keys.toList()
                    for (assetId in linkedIds) {
                        if (restoredAssetIds.remove(assetId)) dirtyRestoredAssets = true
                        if (restoredAssetToMaster.remove(assetId) != null) dirtyRestoredMap = true
                        if (assetId.isNotBlank() && !assetIds.contains(assetId) && uploadedOriginalMasterToAsset[h].isNullOrBlank()) {
                            uploadedOriginalMasterToAsset[h] = assetId
                            uploadedOriginalAssetIds.add(assetId)
                            dirtyUploaded = true
                        }
                    }
                    resolvedLiveUriCache.remove(h)
                    missingLiveUriHashes.remove(h)
                }
            }

            // Sweep orphaned restoredAssetToMaster entries whose master was unlocked on server
            for ((assetId, mappedMaster) in restoredAssetToMaster.entries.toList()) {
                val norm = mappedMaster.trim().lowercase()
                if (scopedToHashes != null && norm !in scopedToHashes) continue
                if (norm in pendingProtectionSyncMasters) continue
                if (norm !in normalizedProtected) {
                    restoredAssetToMaster.remove(assetId)
                    restoredMasterToAssetIds[norm]?.remove(assetId)
                    if (restoredMasterToAssetIds[norm]?.isEmpty() == true) {
                        restoredMasterToAssetIds.remove(norm)
                    }
                    if (restoredAssetIds.remove(assetId)) dirtyRestoredAssets = true
                    dirtyRestoredMap = true
                    if (assetId.isNotBlank() && !assetIds.contains(assetId) && uploadedOriginalMasterToAsset[norm].isNullOrBlank()) {
                        uploadedOriginalMasterToAsset[norm] = assetId
                        uploadedOriginalAssetIds.add(assetId)
                        dirtyUploaded = true
                    }
                }
            }

            // 2. Protect locally any items marked protected on the server (e.g. protected from webpage or another phone)
            for (h in normalizedProtected) {
                if (restoredMasterHashes.add(h)) dirtyRestoredMasters = true
                val knownOrigAsset = uploadedOriginalMasterToAsset[h]
                if (!knownOrigAsset.isNullOrBlank() && !assetIds.contains(knownOrigAsset)) {
                    if (restoredAssetIds.add(knownOrigAsset)) dirtyRestoredAssets = true
                    if (restoredAssetToMaster[knownOrigAsset] != h) {
                        restoredAssetToMaster[knownOrigAsset] = h
                        dirtyRestoredMap = true
                    }
                    restoredMasterToAssetIds.getOrPut(h) { linkedSetOf() }.add(knownOrigAsset)
                }
            }

            if (dirtyRestoredMasters) saveSet(KEY_RESTORED_MASTERS, restoredMasterHashes)
            if (dirtyRestoredAssets) saveSet(KEY_RESTORED_IDS, restoredAssetIds)
            if (dirtyRestoredMap) saveMap(KEY_RESTORED_ASSET_TO_MASTER, restoredAssetToMaster)
            if (dirtyUploaded) saveMap(KEY_UPLOADED_ORIGINAL_MASTER_TO_ASSET, uploadedOriginalMasterToAsset)

            dirtyRestoredMasters || dirtyRestoredAssets || dirtyRestoredMap
        }
    }

    fun syncProtectionStateFromServer(photos: List<com.photohub.compressor.data.ServerPhoto>): Boolean {
        val serverProtected = HashSet<String>()
        val allServerHashes = HashSet<String>(photos.size * 2)
        for (photo in photos) {
            val norm = photo.hash.trim().lowercase()
            if (norm.isEmpty()) continue
            allServerHashes.add(norm)
            if (photo.isProtectedOriginal) {
                serverProtected.add(norm)
            }
        }
        return syncProtectedMasterHashesFromServer(serverProtected, scopedToHashes = allServerHashes)
    }

    private fun loadSet(key: String): MutableSet<String> {
        val raw = prefs.getString(key, null) ?: return mutableSetOf()
        return try {
            val arr = JSONArray(raw)
            val set = mutableSetOf<String>()
            for (i in 0 until arr.length()) {
                arr.optString(i)?.takeIf { it.isNotEmpty() }?.let { set.add(it) }
            }
            set
        } catch (_: Exception) {
            mutableSetOf()
        }
    }

    private fun saveSet(key: String, set: Set<String>) {
        val arr = JSONArray()
        for (item in set) arr.put(item)
        prefs.edit().putString(key, arr.toString()).apply()
    }

    private fun loadMap(key: String): MutableMap<String, String> {
        val raw = prefs.getString(key, null) ?: return mutableMapOf()
        return try {
            val obj = JSONObject(raw)
            val map = mutableMapOf<String, String>()
            val iter = obj.keys()
            while (iter.hasNext()) {
                val k = iter.next()
                map[k] = obj.optString(k, "")
            }
            map
        } catch (_: Exception) {
            mutableMapOf()
        }
    }

    private fun queryLiveMediaStoreSize(rawUri: String): Long? {
        if (rawUri.isBlank()) return null
        val uri = runCatching { Uri.parse(rawUri) }.getOrNull() ?: return null
        return runCatching {
            val cols = if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.R) {
                arrayOf(MediaStore.MediaColumns.SIZE, MediaStore.MediaColumns.IS_TRASHED)
            } else {
                arrayOf(MediaStore.MediaColumns.SIZE)
            }
            appContext.contentResolver.query(uri, cols, null, null, null)?.use { cursor ->
                if (!cursor.moveToFirst()) return@use null
                if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.R) {
                    val trashedIdx = cursor.getColumnIndex(MediaStore.MediaColumns.IS_TRASHED)
                    if (trashedIdx >= 0 && cursor.getInt(trashedIdx) != 0) return@use null
                }
                val sizeIdx = cursor.getColumnIndex(MediaStore.MediaColumns.SIZE)
                if (sizeIdx >= 0) cursor.getLong(sizeIdx).coerceAtLeast(0L) else 0L
            }
        }.getOrNull()
    }

    private fun recomputeCachedSpaceSavedLocked(): Long {
        val entries = mutableListOf<TrackedProxySizeEntry>()
        for ((assetId, rawMaster) in assetToMaster) {
            val normMaster = rawMaster.trim().lowercase()
            if (normMaster.isEmpty()) continue
            val isProtected = restoredMasterHashes.contains(normMaster) || restoredAssetIds.contains(assetId)
            val masterBytes = masterSizeBytesByHash[normMaster] ?: 0L
            val proxyBytes = proxySizeBytesByAsset[assetId] ?: 0L
            entries.add(
                TrackedProxySizeEntry(
                    masterHash = normMaster,
                    masterSizeBytes = masterBytes,
                    localProxySizeBytes = proxyBytes,
                    isProtected = isProtected,
                    existsOnDevice = true
                )
            )
        }
        val total = SpaceSavedCalculator.computeSpaceSavedBytes(entries)
        if (_reconciledSpaceSavedBytes.value != total) {
            _reconciledSpaceSavedBytes.value = total
        }
        prefs.edit().putLong(KEY_RECONCILED_SAVED_BYTES, total).apply()
        return total
    }

    /**
     * Reconciles on-device space saved using authoritative storage-node original sizes minus
     * live MediaStore local proxy sizes, excluding restored/protected originals and backfilling
     * missing master sizes (e.g., after app reinstall or migration).
     */
    fun reconcileSpaceSavedWithServerPhotos(serverPhotos: List<ServerPhoto>): Long {
        val serverByHash = HashMap<String, ServerPhoto>(serverPhotos.size)
        for (p in serverPhotos) {
            val norm = p.hash.trim().lowercase()
            if (norm.isNotEmpty()) serverByHash[norm] = p
        }

        val trackedSnapshot: List<Pair<String, String>> = synchronized(lock) {
            assetToMaster.entries.map { it.key to it.value }
        }

        val liveSizeByAsset = HashMap<String, Long?>()
        for ((assetId, _) in trackedSnapshot) {
            liveSizeByAsset[assetId] = queryLiveMediaStoreSize(assetId)
        }

        return synchronized(lock) {
            var masterSizesDirty = false
            var proxySizesDirty = false
            val entries = mutableListOf<TrackedProxySizeEntry>()

            for ((assetId, rawMaster) in trackedSnapshot) {
                val normMaster = rawMaster.trim().lowercase()
                if (normMaster.isEmpty()) continue
                val serverPhoto = serverByHash[normMaster]
                if (serverPhoto != null && serverPhoto.size > 0L && masterSizeBytesByHash[normMaster] != serverPhoto.size) {
                    masterSizeBytesByHash[normMaster] = serverPhoto.size
                    masterSizesDirty = true
                }
                val liveSize = liveSizeByAsset[assetId]
                val existsOnDevice = liveSize != null
                if (liveSize != null && proxySizeBytesByAsset[assetId] != liveSize) {
                    proxySizeBytesByAsset[assetId] = liveSize
                    proxySizesDirty = true
                }
                val isProtected = restoredMasterHashes.contains(normMaster) ||
                    restoredAssetIds.contains(assetId) ||
                    (serverPhoto?.keepOriginalOnDevice == true)
                val masterBytes = masterSizeBytesByHash[normMaster] ?: serverPhoto?.size ?: 0L
                val proxyBytes = liveSize ?: proxySizeBytesByAsset[assetId] ?: 0L
                entries.add(
                    TrackedProxySizeEntry(
                        masterHash = normMaster,
                        masterSizeBytes = masterBytes,
                        localProxySizeBytes = proxyBytes,
                        isProtected = isProtected,
                        existsOnDevice = existsOnDevice
                    )
                )
            }

            if (masterSizesDirty) saveLongMap(KEY_MASTER_SIZE_BYTES, masterSizeBytesByHash)
            if (proxySizesDirty) saveLongMap(KEY_PROXY_SIZE_BYTES, proxySizeBytesByAsset)

            val total = SpaceSavedCalculator.computeSpaceSavedBytes(entries)
            _reconciledSpaceSavedBytes.value = total
            prefs.edit().putLong(KEY_RECONCILED_SAVED_BYTES, total).apply()
            total
        }
    }

    private fun loadLongMap(key: String): MutableMap<String, Long> {
        val raw = prefs.getString(key, null) ?: return mutableMapOf()
        return try {
            val obj = JSONObject(raw)
            val map = mutableMapOf<String, Long>()
            val iter = obj.keys()
            while (iter.hasNext()) {
                val k = iter.next()
                val v = obj.optLong(k, -1L)
                if (v >= 0L) map[k] = v
            }
            map
        } catch (_: Exception) {
            mutableMapOf()
        }
    }

    private fun saveLongMap(key: String, map: Map<String, Long>) {
        val obj = JSONObject()
        for ((k, v) in map) obj.put(k, v)
        prefs.edit().putString(key, obj.toString()).apply()
    }

    private fun saveMap(key: String, map: Map<String, String>) {
        val obj = JSONObject()
        for ((k, v) in map) obj.put(k, v)
        prefs.edit().putString(key, obj.toString()).apply()
    }

    companion object {
        private const val KEY_ASSET_IDS = "photohub_proxy_asset_ids"
        private const val KEY_PROXY_HASHES = "photohub_proxy_sha256_hashes"
        private const val KEY_ASSET_TO_MASTER = "photohub_proxy_asset_to_master"
        private const val KEY_ASSET_TO_FILENAME = "photohub_proxy_asset_to_filename"
        private const val KEY_PROXY_HASH_TO_MASTER = "photohub_proxy_hash_to_master"
        private const val KEY_MASTER_TO_ASSET = "photohub_master_to_proxy_asset"
        private const val KEY_AUTO_HANDLED = "photohub_auto_handled_photos_masters"
        private const val KEY_RESTORED_IDS = "photohub_restored_asset_ids"
        private const val KEY_RESTORED_MASTERS = "photohub_restored_master_hashes"
        private const val KEY_RESTORED_ASSET_TO_MASTER = "photohub_restored_asset_to_master"
        private const val KEY_UPLOADED_ORIGINAL_MASTER_TO_ASSET = "photohub_uploaded_original_master_to_asset"
        private const val KEY_UPLOADED_ORIGINAL_ASSET_TO_MASTER = "photohub_uploaded_original_asset_to_master"
        private const val KEY_PENDING_PROTECTION_SYNC = "photohub_pending_protection_sync_masters"
        private const val KEY_KEEP_ORIGINAL_ALWAYS_IDS = "photohub_keep_original_always_ids"
        private const val KEY_MASTER_SIZE_BYTES = "photohub_proxy_master_size_bytes"
        private const val KEY_PROXY_SIZE_BYTES = "photohub_proxy_local_size_bytes"
        private const val KEY_RECONCILED_SAVED_BYTES = "photohub_reconciled_space_saved_bytes"
        private const val KEY_ASSET_ORIGIN_BY_ID = "photohub_asset_origin_by_id"

        @Volatile
        private var instance: LocalProxyTracker? = null

        fun getInstance(context: Context): LocalProxyTracker =
            instance ?: synchronized(this) {
                instance ?: LocalProxyTracker(context).also { instance = it }
            }
    }
}
