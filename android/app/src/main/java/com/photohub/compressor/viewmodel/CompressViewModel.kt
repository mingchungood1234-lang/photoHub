package com.photohub.compressor.viewmodel

import android.app.Application
import android.content.IntentSender
import android.graphics.Bitmap
import android.text.format.Formatter
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.photohub.compressor.background.AssetUploadCoordinator
import com.photohub.compressor.background.BackgroundBackupManager
import com.photohub.compressor.background.UploadOwner
import com.photohub.compressor.data.*
import com.photohub.compressor.media.*
import com.photohub.compressor.network.ApiHttpException
import com.photohub.compressor.network.PhotoHubApiClient
import com.photohub.compressor.sync.BackupReconciliationBreakdown
import com.photohub.compressor.sync.CloudReverificationPlanner
import com.photohub.compressor.sync.LocalProxyStore
import com.photohub.compressor.sync.LocalProxySyncManager
import com.photohub.compressor.sync.LocalProxyTracker
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.sync.Semaphore
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

data class TrashPromptRequest(
    val intentSender: IntentSender,
    val targetIds: List<String>
)

data class CleanupPreviewItem(
    val id: String,
    val filename: String,
    val savedBytes: Long,
    val thumbnail: Bitmap?
)

data class DuplicateCleanerUiState(
    val isOpen: Boolean = false,
    val isScanning: Boolean = false,
    val isDeleting: Boolean = false,
    val progressCurrent: Int = 0,
    val progressTotal: Int = 1,
    val progressLabel: String = "Preparing duplicate scan…",
    val result: LocalDuplicateScanResult? = null,
    val selectedDeleteIds: Set<String> = emptySet(),
    val thumbnails: Map<String, Bitmap> = emptyMap(),
    val trashPromptRequest: TrashPromptRequest? = null,
    val pendingTrashQueue: List<List<String>> = emptyList(),
    val completedRemovedCount: Int = 0,
    val completedFreedBytes: Long = 0L,
    val statusMessage: String? = null,
    val errorMessage: String? = null
) {
    val selectedDeleteItems: List<LocalDuplicateItem>
        get() = result?.groups
            ?.flatMap { it.items }
            ?.filter { !it.isKeep && it.id in selectedDeleteIds }
            ?: emptyList()

    val selectedFreedBytes: Long
        get() = selectedDeleteItems.sumOf { it.sizeBytes.coerceAtLeast(0L) }
}

data class CompressUiState(
    val candidates: List<PhotoCandidate> = emptyList(),
    val thumbnails: Map<String, Bitmap> = emptyMap(),
    val cleanupPreviewItems: List<CleanupPreviewItem>? = null,
    val isLoadingCleanupPreview: Boolean = false,
    val isCheckingServerProxies: Boolean = false,
    val isInspectingGalleryUris: Boolean = false,
    val galleryInspectionResults: List<GalleryProxyInspectionItem>? = null,
    val inspectionBusyId: String? = null,
    val shareFileReady: java.io.File? = null,
    val pendingDeleteIds: List<String> = emptyList(),
    val pendingTrashQueue: List<List<String>> = emptyList(),
    val activeTrashBatchIndex: Int = 0,
    val totalTrashBatches: Int = 0,
    val trashPromptRequest: TrashPromptRequest? = null,
    val isAwaitingDeleteConfirmation: Boolean = false,
    val deleteErrorAlertMessage: String? = null,
    val isScanning: Boolean = false,
    val isProcessing: Boolean = false,
    val accessLevel: MediaAccessLevel = MediaAccessLevel.DENIED,
    val statusBanner: String? = null,
    val totalSavedBytes: Long = 0L,
    val completedCount: Int = 0,
    val totalToProcess: Int = 0,
    val overallProgressFraction: Float = 0f,
    val sortMode: CandidateSortMode = CandidateSortMode.LARGEST_VIDEOS_FIRST,
    val includeRestoredOriginals: Boolean = false,
    val restoredOriginalsCount: Int = 0,
    val recentlyDeletedNoticeCount: Int = 0,
    val recentlyDeletedNoticeBytes: Long = 0L,
    val backgroundActiveCount: Int = 0,
    val reconciliationBreakdown: BackupReconciliationBreakdown? = null,
    val isReverifyingCloud: Boolean = false,
    val reverifyStatusMessage: String? = null
) {
    val selectedCount: Int
        get() = candidates.count { it.isSelected && !it.state.isFinished }

    val pendingVideoCandidates: List<PhotoCandidate>
        get() = candidates.filter { it.isVideo && !it.state.isFinished }

    val pendingVideoEstimatedBytes: Long
        get() = pendingVideoCandidates.sumOf { it.estimatedBytes.coerceAtLeast(0L) }

    val totalEligibleEstimatedBytes: Long
        get() = candidates.filter { !it.state.isFinished }.sumOf { it.estimatedBytes.coerceAtLeast(0L) }
}

class CompressViewModel(application: Application) : AndroidViewModel(application) {
    private val context = application.applicationContext
    private val settings = AppSettings.getInstance(context)
    private val mediaService = MediaLibraryService(context)
    private val tracker = LocalProxyTracker.getInstance(context)
    private val bgManager = BackgroundBackupManager.getInstance(context)

    private val _uiState = MutableStateFlow(
        CompressUiState(
            accessLevel = mediaService.currentAccessLevel(),
            sortMode = settings.current.candidateSortMode,
            backgroundActiveCount = AssetUploadCoordinator.backgroundActiveAssetIds().size
        )
    )
    val uiState: StateFlow<CompressUiState> = _uiState.asStateFlow()

    private val _duplicateCleanerState = MutableStateFlow(DuplicateCleanerUiState())
    val duplicateCleanerState: StateFlow<DuplicateCleanerUiState> = _duplicateCleanerState.asStateFlow()

    private val itemProgress = ConcurrentHashMap<String, Double>()
    private var hasAutoStartedThisSession = false
    private var activeUploadJob: Job? = null
    private var deepProxyScanJob: Job? = null
    private var duplicateScanJob: Job? = null

    init {
        viewModelScope.launch {
            AssetUploadCoordinator.changes.collect {
                syncBackgroundStateToCandidates()
            }
        }
        viewModelScope.launch {
            bgManager.openCleanupEvents.collect {
                handleNotificationOpenCleanup()
            }
        }
    }

    fun refreshPermissionsAndSync() {
        val level = mediaService.currentAccessLevel()
        _uiState.update { it.copy(accessLevel = level) }
        if (level != MediaAccessLevel.DENIED) {
            bgManager.ensureMediaObserverAndSchedule()
        }
        bgManager.pruneMissingAssetsFromStaged()
        syncBackgroundStateToCandidates()
    }

    fun setSortMode(newMode: CandidateSortMode) {
        settings.setCandidateSortMode(newMode)
        _uiState.update {
            it.copy(
                sortMode = newMode,
                candidates = PhotoBackupPipeline.sortCandidates(it.candidates, newMode)
            )
        }
    }

    fun scanLibrary() {
        if (_uiState.value.isScanning) return
        deepProxyScanJob?.cancel()
        _uiState.update { it.copy(isScanning = true, isCheckingServerProxies = false, statusBanner = null) }
        bgManager.pruneMissingAssetsFromStaged()

        val level = mediaService.currentAccessLevel()
        _uiState.update { it.copy(accessLevel = level) }
        if (level == MediaAccessLevel.DENIED) {
            _uiState.update {
                it.copy(
                    isScanning = false,
                    statusBanner = "Please allow Photos & Videos access in Android Settings to scan your library."
                )
            }
            return
        }
        bgManager.ensureMediaObserverAndSchedule()

        val mode = _uiState.value.sortMode
        val includeRestored = _uiState.value.includeRestoredOriginals
        val cur = settings.current
        val backupOnly = cur.isBackupOnlyMode
        viewModelScope.launch(Dispatchers.IO) {
            // Sync webpage Allow Re-Proxy / Protect updates BEFORE scanning Gallery
            // so unlocked originals immediately show up ready to compress!
            if (cur.isSignedIn) {
                val apiClient = PhotoHubApiClient(context, settings)
                runCatching { apiClient.flushPendingProtectionUploads() }
                runCatching { apiClient.fetchProtectedMasterHashes() }.getOrNull()?.let { serverProtected ->
                    tracker.syncProtectedMasterHashesFromServer(serverProtected)
                }
            }
            val restoredCount = tracker.countLiveRestoredOriginals()
            val cached = LocalProxyStore.getInstance(context)
                .cachedPhotos(cur.normalizedBaseUrl, cur.apiKeyCacheScope)
            val raw = mediaService.scanCandidates(
                tracker = tracker,
                knownServerPhotos = cached,
                skipBackedUpOriginals = backupOnly,
                policy = com.photohub.compressor.sync.ScannerPolicy.ManualCompress(includeRestored)
            )
            val breakdown = mediaService.buildBackupReconciliationBreakdown(
                tracker = tracker,
                knownServerPhotos = cached
            )
            val sorted = PhotoBackupPipeline.sortCandidates(raw, mode)
            val eligibleCount = sorted.count { !it.state.isFinished }
            withContext(Dispatchers.Main) {
                applyScannedCandidates(sorted)
                _uiState.update {
                    it.copy(
                        pendingDeleteIds = emptyList(),
                        isScanning = false,
                        restoredOriginalsCount = restoredCount,
                        reconciliationBreakdown = breakdown,
                        statusBanner = if (sorted.isEmpty()) {
                            if (backupOnly) {
                                "All gallery photos & videos are safely backed up · Originals kept on phone."
                            } else {
                                "No uncompressed gallery photos or videos found to compress."
                            }
                        } else {
                            null
                        }
                    )
                }
                if (eligibleCount > 0 && cur.isSignedIn) {
                    launchDeepProxyDetection(cached)
                }
            }
        }
    }

    fun scanAndAutoCompressIfEnabled(forceNow: Boolean = false) {
        if (!forceNow) return
        if (_uiState.value.isScanning || _uiState.value.isProcessing) return
        deepProxyScanJob?.cancel()
        _uiState.update { it.copy(isScanning = true, statusBanner = "Finding new photos & videos to back up…") }
        bgManager.pruneMissingAssetsFromStaged()

        val level = mediaService.currentAccessLevel()
        _uiState.update { it.copy(accessLevel = level) }
        if (level == MediaAccessLevel.DENIED) {
            _uiState.update {
                it.copy(
                    isScanning = false,
                    statusBanner = "Allow Photos & Videos access to auto-upload and free up space."
                )
            }
            return
        }
        bgManager.ensureMediaObserverAndSchedule()

        val mode = _uiState.value.sortMode
        val includeRestored = _uiState.value.includeRestoredOriginals
        val cur = settings.current
        val backupOnly = cur.isBackupOnlyMode
        viewModelScope.launch(Dispatchers.IO) {
            if (cur.isSignedIn) {
                val apiClient = PhotoHubApiClient(context, settings)
                runCatching { apiClient.flushPendingProtectionUploads() }
                runCatching { apiClient.fetchProtectedMasterHashes() }.getOrNull()?.let { serverProtected ->
                    tracker.syncProtectedMasterHashesFromServer(serverProtected)
                }
            }
            val restoredCount = tracker.countLiveRestoredOriginals()
            val cached = LocalProxyStore.getInstance(context)
                .cachedPhotos(cur.normalizedBaseUrl, cur.apiKeyCacheScope)
            val raw = mediaService.scanCandidates(
                tracker = tracker,
                knownServerPhotos = cached,
                maxResults = 200,
                maxInspect = 3000,
                skipBackedUpOriginals = backupOnly,
                policy = com.photohub.compressor.sync.ScannerPolicy.ManualCompress(includeRestored)
            )
            val breakdown = mediaService.buildBackupReconciliationBreakdown(
                tracker = tracker,
                knownServerPhotos = cached
            )
            var sorted = PhotoBackupPipeline.sortCandidates(raw, mode)
            if (cur.isSignedIn && sorted.any { it.state is PhotoCompressionState.Pending }) {
                withContext(Dispatchers.Main) {
                    _uiState.update {
                        it.copy(
                            restoredOriginalsCount = restoredCount,
                            reconciliationBreakdown = breakdown,
                            statusBanner = "Checking Gallery items for compressed proxies…"
                        )
                    }
                }
                val client = PhotoHubApiClient(context, settings)
                val matches = GalleryProxyDetector.enrichCandidatesWithServer(
                    context = context,
                    candidates = sorted,
                    tracker = tracker,
                    client = client,
                    cachedServerPhotos = cached
                )
                if (matches.isNotEmpty()) {
                    sorted = applyDeepMatches(sorted, matches, backupOnly = backupOnly)
                }
            }
            val eligibleCount = sorted.count { !it.state.isFinished }
            withContext(Dispatchers.Main) {
                applyScannedCandidates(sorted)
                _uiState.update { it.copy(isScanning = false, reconciliationBreakdown = breakdown) }
                if (eligibleCount > 0 && forceNow) {
                    selectAllEligible(true)
                    startProcessingSelectedPhotos()
                } else if (eligibleCount == 0) {
                    _uiState.update {
                        it.copy(statusBanner = "All scanned photos & videos are already backed up.")
                    }
                }
            }
        }
    }

    /**
     * Batches all locally tracked `BACKED_UP_ORIGINAL` / `RESTORED_ORIGINAL` server hashes through
     * `POST /api/check` (100 hashes per call) and safely clears stale local marks for any item
     * missing from Cloud, without re-uploading confirmed items or modifying server/local files.
     */
    fun reverifyAgainstCloud() {
        if (_uiState.value.isReverifyingCloud) return
        val cur = settings.current
        if (!cur.isSignedIn || cur.normalizedBaseUrl == null) {
            _uiState.update { it.copy(reverifyStatusMessage = "Sign in to PhotoHub Cloud first.") }
            return
        }

        _uiState.update {
            it.copy(
                isReverifyingCloud = true,
                reverifyStatusMessage = "Checking tracked items against Cloud…"
            )
        }

        viewModelScope.launch(Dispatchers.IO) {
            val mappings = tracker.allBackedUpAndRestoredAssetMappings()
            val cached = LocalProxyStore.getInstance(context)
                .cachedPhotos(cur.normalizedBaseUrl, cur.apiKeyCacheScope)
            if (mappings.isEmpty()) {
                val breakdown = mediaService.buildBackupReconciliationBreakdown(
                    tracker = tracker,
                    knownServerPhotos = cached
                )
                withContext(Dispatchers.Main) {
                    _uiState.update {
                        it.copy(
                            isReverifyingCloud = false,
                            reconciliationBreakdown = breakdown,
                            reverifyStatusMessage = "No tracked backups to re-verify yet."
                        )
                    }
                    scanLibrary()
                }
                return@launch
            }

            val uniqueHashes = CloudReverificationPlanner.uniqueHashesToCheck(mappings)
            val apiClient = PhotoHubApiClient(context, settings)
            val responses = runCatching { apiClient.checkHashesBatch(uniqueHashes, batchSize = 100) }
                .getOrElse { err ->
                    withContext(Dispatchers.Main) {
                        _uiState.update {
                            it.copy(
                                isReverifyingCloud = false,
                                reverifyStatusMessage = err.message ?: "Could not verify backups right now."
                            )
                        }
                    }
                    return@launch
                }

            val existsMap = responses.mapValues { it.value.exists }
            val trashMap = responses.mapValues { it.value.isTrashed }
            val missingAssetIds = CloudReverificationPlanner.findMissingAssetIds(
                mappings = mappings,
                serverExistsByHash = existsMap,
                serverInTrashByHash = trashMap
            )

            if (missingAssetIds.isNotEmpty()) {
                tracker.clearStaleBackupMarks(missingAssetIds)
            }

            val breakdown = mediaService.buildBackupReconciliationBreakdown(
                tracker = tracker,
                knownServerPhotos = cached
            )
            withContext(Dispatchers.Main) {
                val msg = if (missingAssetIds.isEmpty()) {
                    "All ${mappings.size} tracked items confirmed in Cloud."
                } else {
                    "Found ${missingAssetIds.size} item${if (missingAssetIds.size == 1) "" else "s"} missing from Cloud — ready to back up."
                }
                _uiState.update {
                    it.copy(
                        isReverifyingCloud = false,
                        reconciliationBreakdown = breakdown,
                        reverifyStatusMessage = msg
                    )
                }
                scanLibrary()
            }
        }
    }

    private fun launchDeepProxyDetection(cachedServerPhotos: List<ServerPhoto>) {
        deepProxyScanJob?.cancel()
        val snapshot = _uiState.value.candidates
        if (snapshot.none { it.state is PhotoCompressionState.Pending && !it.isVideo }) return

        _uiState.update { it.copy(isCheckingServerProxies = true) }
        val backupOnly = settings.current.isBackupOnlyMode
        deepProxyScanJob = viewModelScope.launch(Dispatchers.IO) {
            try {
                val client = PhotoHubApiClient(context, settings)
                val matches = GalleryProxyDetector.enrichCandidatesWithServer(
                    context = context,
                    candidates = snapshot,
                    tracker = tracker,
                    client = client,
                    cachedServerPhotos = cachedServerPhotos
                )
                if (matches.isNotEmpty()) {
                    withContext(Dispatchers.Main) {
                        _uiState.update { prev ->
                            val updated = applyDeepMatches(prev.candidates, matches, backupOnly = backupOnly)
                            prev.copy(
                                candidates = updated,
                                isCheckingServerProxies = false,
                                statusBanner = if (updated.isEmpty()) {
                                    "All scanned photos & videos are already backed up."
                                } else {
                                    prev.statusBanner
                                }
                            )
                        }
                    }
                } else {
                    withContext(Dispatchers.Main) {
                        _uiState.update { it.copy(isCheckingServerProxies = false) }
                    }
                }
            } catch (_: Exception) {
                withContext(Dispatchers.Main) {
                    _uiState.update { it.copy(isCheckingServerProxies = false) }
                }
            }
        }
    }

    private fun applyDeepMatches(
        candidates: List<PhotoCandidate>,
        matches: Map<String, CandidateDeepCheckMatch>,
        backupOnly: Boolean = false
    ): List<PhotoCandidate> = candidates.mapNotNull { item ->
        val m = matches[item.id] ?: return@mapNotNull item
        when {
            m.isProxy || (m.isMaster && m.isProtectedOriginal) -> null
            backupOnly && m.isMaster -> {
                m.masterHash?.takeIf { it.isNotBlank() }?.let { tracker.markUploadedOriginal(item.id, it) }
                null
            }
            m.isMaster -> item.copy(
                masterHash = m.masterHash ?: item.masterHash,
                detectionSource = m.signal,
                linkedOriginalName = m.originalName ?: item.linkedOriginalName,
                linkedOriginalBytes = m.originalSizeBytes ?: item.linkedOriginalBytes,
                isBackedUpOnServer = true
            )
            else -> item
        }
    }

    private fun applyScannedCandidates(scanned: List<PhotoCandidate>) {
        val stagedById = bgManager.state.value.stagedItems.associateBy { it.id }
        val bgIds = AssetUploadCoordinator.backgroundActiveAssetIds()
        val mapped = scanned.map { item ->
            val staged = stagedById[item.id]
            when {
                staged != null -> item.copy(
                    state = PhotoCompressionState.ReadyToDelete(staged.savedBytes),
                    isSelected = false
                )
                item.id in bgIds -> item.copy(
                    state = PhotoCompressionState.UploadingInBackground,
                    isSelected = false
                )
                else -> item
            }
        }
        _uiState.update {
            it.copy(
                candidates = mapped,
                backgroundActiveCount = bgIds.size
            )
        }
    }

    fun syncBackgroundStateToCandidates() {
        val bgIds = AssetUploadCoordinator.backgroundActiveAssetIds()
        val stagedById = bgManager.state.value.stagedItems.associateBy { it.id }
        _uiState.update { prev ->
            val updated = prev.candidates.map { item ->
                val staged = stagedById[item.id]
                when {
                    staged != null -> item.copy(
                        state = PhotoCompressionState.ReadyToDelete(staged.savedBytes),
                        isSelected = false
                    )
                    item.id in bgIds -> item.copy(
                        state = PhotoCompressionState.UploadingInBackground,
                        isSelected = false
                    )
                    item.state is PhotoCompressionState.UploadingInBackground -> item.copy(
                        state = PhotoCompressionState.Pending
                    )
                    else -> item
                }
            }
            prev.copy(
                candidates = updated,
                backgroundActiveCount = bgIds.size
            )
        }
    }

    fun loadThumbnailIfNeeded(candidate: PhotoCandidate) {
        if (_uiState.value.thumbnails.containsKey(candidate.id)) return
        viewModelScope.launch {
            val bmp = mediaService.loadThumbnail(candidate.contentUri)
            if (bmp != null) {
                _uiState.update {
                    if (it.thumbnails.containsKey(candidate.id)) it
                    else it.copy(thumbnails = it.thumbnails + (candidate.id to bmp))
                }
            }
        }
    }

    fun toggleSelection(id: String) {
        _uiState.update { prev ->
            val next = prev.candidates.map { item ->
                if (item.id == id && !item.state.isFinished) {
                    item.copy(isSelected = !item.isSelected)
                } else {
                    item
                }
            }
            prev.copy(candidates = next)
        }
    }

    fun selectAllEligible(selected: Boolean) {
        _uiState.update { prev ->
            val next = prev.candidates.map { item ->
                if (!item.state.isFinished) item.copy(isSelected = selected) else item
            }
            prev.copy(candidates = next)
        }
    }

    fun selectTopVideos(maxCount: Int = 25) {
        val eligibleVideos = PhotoBackupPipeline.sortCandidates(
            _uiState.value.candidates.filter { it.isVideo && !it.state.isFinished },
            CandidateSortMode.LARGEST_FIRST
        ).take(maxCount).map { it.id }.toSet()

        _uiState.update { prev ->
            val next = prev.candidates.map { item ->
                if (!item.state.isFinished) item.copy(isSelected = item.id in eligibleVideos) else item
            }
            prev.copy(candidates = next)
        }
    }

    fun dismissRecentlyDeletedNotice() {
        _uiState.update { it.copy(recentlyDeletedNoticeCount = 0, recentlyDeletedNoticeBytes = 0L) }
    }

    fun pauseActiveBackup() {
        activeUploadJob?.cancel()
        activeUploadJob = null
        deepProxyScanJob?.cancel()
        deepProxyScanJob = null
        _uiState.update {
            it.copy(
                isProcessing = false,
                isScanning = false,
                statusBanner = "Backup paused."
            )
        }
    }

    fun setIncludeRestoredOriginals(include: Boolean) {
        if (_uiState.value.includeRestoredOriginals == include) return
        _uiState.update { it.copy(includeRestoredOriginals = include) }
        scanLibrary()
    }

    fun startProcessingSelectedPhotos() {
        if (_uiState.value.isProcessing) return
        val cur = settings.current
        val backupOnly = cur.isBackupOnlyMode
        val effectiveKeepLocal = !backupOnly && cur.keepLocalProxyInPhotos
        val selectedCandidates = _uiState.value.candidates.filter { it.isSelected && !it.state.isFinished }
        if (selectedCandidates.isEmpty()) return
        // When keeping lightweight proxies in Gallery, process & commit chronologically oldest-first
        // so the newest photo is inserted LAST and shows FIRST in WhatsApp / Telegram / Share pickers.
        val orderedCandidates = if (effectiveKeepLocal && selectedCandidates.size > 1) {
            PhotoBackupPipeline.sortCandidatesOldestFirst(selectedCandidates)
        } else {
            selectedCandidates
        }
        val targetIds = orderedCandidates.map { it.id }

        itemProgress.clear()
        _uiState.update {
            it.copy(
                isProcessing = true,
                completedCount = 0,
                totalToProcess = targetIds.size,
                overallProgressFraction = 0f,
                statusBanner = null
            )
        }

        val apiClient = PhotoHubApiClient(context, settings)

        activeUploadJob?.cancel()
        activeUploadJob = viewModelScope.launch {
            try {
                val info = apiClient.whoami()
                settings.updateServerStorage(info.storage)
            } catch (err: ApiHttpException) {
                if (err.statusCode == 401) {
                    _uiState.update {
                        it.copy(isProcessing = false, statusBanner = "Session expired. Please sign in again.")
                    }
                    LocalProxySyncManager.getInstance(context).cancel()
                    settings.signOut()
                    return@launch
                } else {
                    _uiState.update {
                        it.copy(isProcessing = false, statusBanner = "Server check failed: ${err.message}")
                    }
                    return@launch
                }
            } catch (err: Exception) {
                _uiState.update {
                    it.copy(isProcessing = false, statusBanner = "Server check failed: ${err.localizedMessage}")
                }
                return@launch
            }

            val orderedCandidates = targetIds.mapNotNull { tid ->
                _uiState.value.candidates.firstOrNull { it.id == tid }
            }
            val knownCheckResponses = PhotoBackupPipeline.precheckBatchResponses(
                context = context,
                candidates = orderedCandidates,
                apiClient = apiClient
            )
            val knownExistingHashes = knownCheckResponses.entries
                .filter { (_, resp) -> resp.exists && resp.safeToDeleteLocal }
                .map { it.key }
                .toSet()

            val queue = Channel<Pair<Int, String>>(Channel.UNLIMITED)
            targetIds.forEachIndexed { idx, id -> queue.trySend(idx to id) }
            queue.close()

            val videoSem = Semaphore(1)
            val gallerySem = Semaphore(1)
            val largeUploadSem = Semaphore(PhotoBackupPipeline.recommendedLargeVideoPermits(orderedCandidates))
            val commitGate = if (effectiveKeepLocal) {
                com.photohub.compressor.media.OrderedCommitGate()
            } else {
                null
            }
            val failedCount = AtomicInteger(0)
            val totalCount = targetIds.size

            try {
                coroutineScope {
                    val workerCount = minOf(PhotoBackupPipeline.MAX_PHOTO_CONCURRENCY, targetIds.size).coerceAtLeast(1)
                    val workers = List(workerCount) {
                        launch(Dispatchers.Default) {
                            for ((workIndex, id) in queue) {
                                if (!isActive) {
                                    commitGate?.cancelAll()
                                    break
                                }
                                val ok = processSingleCandidate(
                                    id = id,
                                    apiClient = apiClient,
                                    cur = cur,
                                    backupOnly = backupOnly,
                                    effectiveKeepLocal = effectiveKeepLocal,
                                    videoSem = videoSem,
                                    gallerySem = gallerySem,
                                    largeUploadSem = largeUploadSem,
                                    knownExistingHashes = knownExistingHashes,
                                    knownCheckResponses = knownCheckResponses,
                                    commitGate = commitGate,
                                    commitIndex = workIndex,
                                    totalCount = totalCount
                                )
                                if (!ok) failedCount.incrementAndGet()
                            }
                        }
                    }
                    workers.joinAll()
                }
            } finally {
                commitGate?.cancelAll()
            }

            runCatching { apiClient.whoami() }.getOrNull()?.let { updated ->
                settings.updateServerStorage(updated.storage)
            }

            val failures = failedCount.get()
            val pendingIds = _uiState.value.pendingDeleteIds
            val saved = _uiState.value.totalSavedBytes
            val savedStr = Formatter.formatFileSize(context, saved.coerceAtLeast(0L))

            _uiState.update {
                it.copy(
                    isProcessing = false,
                    overallProgressFraction = if (failures == 0) 1f else it.overallProgressFraction
                )
            }

            if (!backupOnly && pendingIds.isNotEmpty()) {
                val latestSettings = settings.current
                if (latestSettings.silentAutoDeleteOriginals && mediaService.canSilentlyDeleteOriginals()) {
                    val silentlyDeleted = mutableListOf<String>()
                    val remaining = mutableListOf<String>()
                    for (id in pendingIds) {
                        if (mediaService.trySilentDeleteOriginal(id)) {
                            silentlyDeleted.add(id)
                        } else {
                            remaining.add(id)
                        }
                    }
                    if (silentlyDeleted.isNotEmpty()) {
                        onTrashConfirmed(silentlyDeleted, silent = true)
                    }
                    if (remaining.isNotEmpty()) {
                        openStagedCleanupPreview()
                    }
                } else {
                    openStagedCleanupPreview()
                }
            } else if (failures > 0 && _uiState.value.statusBanner == null) {
                val msg = if (backupOnly) {
                    "Finished with $failures error(s). Backed-up originals kept on phone."
                } else {
                    "Finished with $failures error(s). Space saved: $savedStr."
                }
                _uiState.update { it.copy(statusBanner = msg) }
            } else if (failures == 0) {
                val msg = if (backupOnly) {
                    "Backed up $totalCount item(s) safely · Originals kept on phone."
                } else {
                    "Finished! All originals backed up & verified."
                }
                _uiState.update { it.copy(statusBanner = msg) }
            }
        }
    }

    private suspend fun processSingleCandidate(
        id: String,
        apiClient: PhotoHubApiClient,
        cur: AppSettingsState,
        backupOnly: Boolean = false,
        effectiveKeepLocal: Boolean = cur.keepLocalProxyInPhotos,
        videoSem: Semaphore,
        gallerySem: Semaphore,
        largeUploadSem: Semaphore? = null,
        knownExistingHashes: Set<String> = emptySet(),
        knownCheckResponses: Map<String, CheckResponse> = emptyMap(),
        commitGate: com.photohub.compressor.media.OrderedCommitGate? = null,
        commitIndex: Int? = null,
        totalCount: Int
    ): Boolean {
        val candidate = _uiState.value.candidates.firstOrNull { it.id == id }
        if (candidate == null) {
            if (commitGate != null && commitIndex != null) commitGate.completeTurn(commitIndex)
            recordDone(id, totalCount)
            return true
        }

        val stagedMatch = if (backupOnly) null else bgManager.state.value.stagedItems.firstOrNull { it.id == id }
        if (stagedMatch != null) {
            if (commitGate != null && commitIndex != null) commitGate.completeTurn(commitIndex)
            withContext(Dispatchers.Main) {
                stageOriginalForDeletion(id, stagedMatch.savedBytes)
            }
            recordDone(id, totalCount)
            return true
        }

        if (AssetUploadCoordinator.isClaimedByBackground(id) ||
            !AssetUploadCoordinator.tryClaimAsset(id, UploadOwner.MANUAL)
        ) {
            if (commitGate != null && commitIndex != null) commitGate.completeTurn(commitIndex)
            updateCandidateState(id, PhotoCompressionState.UploadingInBackground, clearSelect = true)
            recordDone(id, totalCount)
            return true
        }

        try {
            updateCandidateState(id, PhotoCompressionState.Hashing)
            val result = PhotoBackupPipeline.backupAndProxyAsset(
                context = context,
                candidate = candidate,
                mediaService = mediaService,
                apiClient = apiClient,
                tracker = tracker,
                format = cur.proxyFormat,
                maxPixelSize = cur.proxyMaxPixelSize,
                quality = cur.proxyQuality,
                uploadMode = cur.uploadMode,
                keepLocalProxy = effectiveKeepLocal,
                normalizedBaseUrl = cur.normalizedBaseUrl,
                cacheScopeKey = cur.apiKeyCacheScope,
                videoSemaphore = videoSem,
                gallerySaveSemaphore = gallerySem,
                largeUploadSemaphore = largeUploadSem,
                knownExistingHashes = knownExistingHashes,
                knownCheckResponses = knownCheckResponses,
                allowRestoredOriginal = true,
                commitGate = commitGate,
                commitIndex = commitIndex,
                onStageChange = { stage ->
                    updateCandidateState(id, stage)
                    recordItemProgress(id, stage.stageFraction, totalCount)
                }
            )

            withContext(Dispatchers.Main) {
                when (result) {
                    is BackupPipelineResult.BackedUp -> {
                        if (backupOnly) {
                            updateCandidateState(id, PhotoCompressionState.Completed(0L), clearSelect = true)
                        } else {
                            stageOriginalForDeletion(id, result.outcome.savedBytes)
                            bgManager.appendStagedItems(
                                listOf(
                                    StagedCleanupItem(
                                        id = id,
                                        filename = result.outcome.filename,
                                        masterSha256 = result.outcome.masterSha256,
                                        savedBytes = result.outcome.savedBytes,
                                        verifiedAtMs = System.currentTimeMillis()
                                    )
                                )
                            )
                        }
                    }
                    is BackupPipelineResult.SkippedExistingProxy,
                    is BackupPipelineResult.SkippedProtectedOriginal -> {
                        _uiState.update { prev ->
                            prev.copy(candidates = prev.candidates.filterNot { it.id == id })
                        }
                    }
                    is BackupPipelineResult.SkippedInFlight -> {
                        val state = if (AssetUploadCoordinator.isClaimedByBackground(id)) {
                            PhotoCompressionState.UploadingInBackground
                        } else {
                            PhotoCompressionState.Skipped("Already Uploading")
                        }
                        updateCandidateState(id, state, clearSelect = true)
                    }
                }
            }
            recordDone(id, totalCount)
            return true
        } catch (err: ApiHttpException) {
            val disposition = PhotoBackupPipeline.classifyUploadError(err.statusCode, err.errorCode)
            if (disposition.action == PhotoBackupPipeline.UploadErrorAction.PAUSE_AND_BACKOFF) {
                // 503 HOME_NODE_OFFLINE or 507 STAGING_BUFFER_FULL: pause queue cleanly without
                // marking originals permanently failed or deleting local files.
                updateCandidateState(id, PhotoCompressionState.Pending)
                _uiState.update { it.copy(statusBanner = err.message) }
                activeUploadJob?.cancel()
                return false
            }
            val msg = PhotoBackupPipeline.userFriendlyCompressionError(err)
            updateCandidateState(id, PhotoCompressionState.Failed(msg))
            _uiState.update { it.copy(statusBanner = msg) }
            recordDone(id, totalCount)
            return false
        } catch (err: Exception) {
            val msg = PhotoBackupPipeline.userFriendlyCompressionError(err)
            updateCandidateState(id, PhotoCompressionState.Failed(msg))
            _uiState.update { it.copy(statusBanner = msg) }
            recordDone(id, totalCount)
            return false
        } finally {
            AssetUploadCoordinator.releaseAsset(id, UploadOwner.MANUAL)
        }
    }

    private fun stageOriginalForDeletion(id: String, savedBytes: Long) {
        _uiState.update { prev ->
            val updatedCandidates = prev.candidates.map {
                if (it.id == id) {
                    it.copy(state = PhotoCompressionState.ReadyToDelete(savedBytes), isSelected = false)
                } else {
                    it
                }
            }
            val nextPending = if (id in prev.pendingDeleteIds) prev.pendingDeleteIds else prev.pendingDeleteIds + id
            prev.copy(
                candidates = updatedCandidates,
                pendingDeleteIds = nextPending,
                totalSavedBytes = prev.totalSavedBytes + savedBytes
            )
        }
    }

    private fun updateCandidateState(id: String, state: PhotoCompressionState, clearSelect: Boolean = false) {
        _uiState.update { prev ->
            val updated = prev.candidates.map {
                if (it.id == id) {
                    it.copy(
                        state = state,
                        isSelected = if (clearSelect) false else it.isSelected
                    )
                } else {
                    it
                }
            }
            prev.copy(candidates = updated)
        }
    }

    private fun recordItemProgress(id: String, fraction: Double, totalCount: Int) {
        itemProgress.merge(id, fraction.coerceIn(0.0, 1.0)) { a, b -> maxOf(a, b) }
        val overall = (itemProgress.values.sum() / totalCount.coerceAtLeast(1).toDouble()).toFloat().coerceIn(0f, 1f)
        _uiState.update { it.copy(overallProgressFraction = overall) }
    }

    private fun recordDone(id: String, totalCount: Int) {
        recordItemProgress(id, 1.0, totalCount)
        _uiState.update { it.copy(completedCount = it.completedCount + 1) }
    }

    /**
     * Enforces the strict 4-step Pre-Trash Verification Gate before any URI can enter
     * the Review sheet or a MediaStore.createTrashRequest() batch:
     *  1. Server upload succeeded and SHA-256 / ETag verified (staged with valid masterSha256).
     *  2. Server asset record confirmed saved (verifiedAtMs > 0).
     *  3. Local compressed proxy written to MediaStore and verified readable (> 0 bytes).
     *  4. LocalProxyTracker has persisted the local-to-server proxy mapping.
     */
    private fun filterVerifiedForTrash(
        stagedItems: List<StagedCleanupItem>,
        onlyIds: Set<String>? = null
    ): List<StagedCleanupItem> {
        val excludedIds = tracker.allKeepOriginalAlwaysIds()
        val filteredStaged = if (onlyIds != null) {
            stagedItems.filter { it.id in onlyIds }
        } else {
            stagedItems
        }
        val inputs = filteredStaged.map { item ->
            val proxyId = tracker.trackedProxyAssetId(item.masterSha256)
            val proxyReadableBytes = mediaService.verifyLocalProxyReadableBytes(proxyId)
            PreTrashVerificationInput(
                assetId = item.id,
                serverUploadChecksumVerified = item.masterSha256.isNotBlank(),
                serverAssetConfirmed = item.verifiedAtMs > 0L,
                localProxyUri = proxyId,
                localProxyReadableBytes = proxyReadableBytes,
                trackerMappingPersisted = tracker.hasPersistedProxyMapping(item.masterSha256)
            )
        }
        val eligibleIds = TrashBatchPlanner.filterEligibleForReview(inputs, excludedIds)
            .map { it.assetId }
            .toSet()
        return filteredStaged.filter { it.id in eligibleIds }
    }

    fun keepOriginalAlways(assetId: String) {
        tracker.markKeepOriginalAlways(assetId)
        bgManager.removeStagedItems(setOf(assetId))
        _uiState.update { prev ->
            val updatedPreview = prev.cleanupPreviewItems
                ?.filterNot { it.id == assetId }
                ?.takeIf { it.isNotEmpty() }
            prev.copy(
                cleanupPreviewItems = updatedPreview,
                pendingDeleteIds = prev.pendingDeleteIds.filterNot { it == assetId },
                candidates = prev.candidates.filterNot { it.id == assetId },
                statusBanner = "Marked as Keep Original Always · This photo won't be suggested for cleanup."
            )
        }
    }

    fun openStagedCleanupPreview() {
        val staged = bgManager.state.value.stagedItems
        if (staged.isEmpty()) return
        _uiState.update { it.copy(isLoadingCleanupPreview = true) }
        viewModelScope.launch(Dispatchers.IO) {
            val excludedIds = tracker.allKeepOriginalAlwaysIds()
            val excludedStagedIds = staged.filter { it.id in excludedIds }.map { it.id }.toSet()
            if (excludedStagedIds.isNotEmpty()) {
                bgManager.removeStagedItems(excludedStagedIds)
            }

            val liveIds = mediaService.fetchLiveAssetIds(staged.map { it.id }).map { it.toString() }.toSet()
            val liveStaged = staged.filter { it.id in liveIds && it.id !in excludedIds }
            if (liveStaged.isEmpty()) {
                bgManager.clearAllStagedItems()
                withContext(Dispatchers.Main) {
                    _uiState.update { it.copy(isLoadingCleanupPreview = false, cleanupPreviewItems = null) }
                }
                return@launch
            }

            val verifiedStaged = filterVerifiedForTrash(liveStaged)
            if (verifiedStaged.isEmpty()) {
                withContext(Dispatchers.Main) {
                    _uiState.update {
                        it.copy(
                            isLoadingCleanupPreview = false,
                            cleanupPreviewItems = null,
                            statusBanner = "No backed-up items are ready to remove yet."
                        )
                    }
                }
                return@launch
            }

            val previews = verifiedStaged.mapIndexed { idx, item ->
                val bmp = if (idx < 30) {
                    runCatching {
                        mediaService.loadThumbnail(android.net.Uri.parse(item.id), sizePx = 180)
                    }.getOrNull()
                } else {
                    null
                }
                CleanupPreviewItem(
                    id = item.id,
                    filename = item.filename,
                    savedBytes = item.savedBytes,
                    thumbnail = bmp
                )
            }
            withContext(Dispatchers.Main) {
                _uiState.update {
                    it.copy(
                        isLoadingCleanupPreview = false,
                        cleanupPreviewItems = previews
                    )
                }
            }
        }
    }

    fun dismissCleanupPreview() {
        _uiState.update { it.copy(cleanupPreviewItems = null, isLoadingCleanupPreview = false) }
    }

    fun confirmCleanupPreviewAndDelete(selectedIds: List<String>? = null) {
        val items = _uiState.value.cleanupPreviewItems ?: return
        val chosen = if (selectedIds != null) {
            val selectedSet = selectedIds.toSet()
            items.filter { it.id in selectedSet }
        } else {
            items
        }
        _uiState.update { it.copy(cleanupPreviewItems = null) }
        if (chosen.isEmpty()) return
        val ids = chosen.map { it.id }
        val totalSaved = chosen.sumOf { it.savedBytes.coerceAtLeast(0L) }
        _uiState.update {
            it.copy(
                pendingDeleteIds = ids,
                totalSavedBytes = totalSaved
            )
        }
        triggerTrashConfirmation(ids)
    }

    fun triggerStagedOvernightCleanupPrompt() {
        openStagedCleanupPreview()
    }

    fun handleNotificationOpenCleanup() {
        bgManager.consumeOpenCleanupFlag()
        if (_uiState.value.isProcessing) return
        if (bgManager.state.value.stagedItems.isNotEmpty() || _uiState.value.pendingDeleteIds.isNotEmpty()) {
            openStagedCleanupPreview()
        }
    }

    fun triggerTrashConfirmation(targetIds: List<String>) {
        if (targetIds.isEmpty() || _uiState.value.isAwaitingDeleteConfirmation) return
        _uiState.update { it.copy(isAwaitingDeleteConfirmation = true) }

        viewModelScope.launch(Dispatchers.IO) {
            val staged = bgManager.state.value.stagedItems
            val verifiedItems = filterVerifiedForTrash(staged, onlyIds = targetIds.toSet())
            val verifiedIds = verifiedItems.map { it.id }
            if (verifiedIds.isEmpty()) {
                withContext(Dispatchers.Main) {
                    _uiState.update {
                        it.copy(
                            isAwaitingDeleteConfirmation = false,
                            statusBanner = "Wait until backup verification finishes before removing phone copies."
                        )
                    }
                }
                return@launch
            }

            val chunks = TrashBatchPlanner.chunkForTrashRequest(verifiedIds)
            val firstBatch = chunks.first()
            val remainingChunks = chunks.drop(1)

            withContext(Dispatchers.Main) {
                _uiState.update {
                    it.copy(
                        pendingTrashQueue = remainingChunks,
                        activeTrashBatchIndex = 1,
                        totalTrashBatches = chunks.size
                    )
                }
                launchTrashBatch(firstBatch, batchIndex = 1, totalBatches = chunks.size)
            }
        }
    }

    private fun launchTrashBatch(batchIds: List<String>, batchIndex: Int, totalBatches: Int) {
        val batchPrefix = if (totalBatches > 1) "Batch $batchIndex of $totalBatches · " else ""
        _uiState.update {
            it.copy(
                isAwaitingDeleteConfirmation = true,
                statusBanner = "${batchPrefix}Confirm Android Trash popup to move ${batchIds.size} verified original(s) to Trash (30 days)."
            )
        }

        try {
            when (val res = mediaService.prepareTrashOrDeleteOriginals(batchIds)) {
                is TrashOrDeleteRequestResult.DeletedImmediately -> {
                    onTrashConfirmed(res.deletedIds)
                }
                is TrashOrDeleteRequestResult.NeedsSystemConfirmation -> {
                    _uiState.update {
                        it.copy(
                            trashPromptRequest = TrashPromptRequest(
                                intentSender = res.intentSender,
                                targetIds = res.targetIds
                            )
                        )
                    }
                }
            }
        } catch (err: Exception) {
            _uiState.update {
                it.copy(
                    isAwaitingDeleteConfirmation = false,
                    pendingTrashQueue = emptyList(),
                    activeTrashBatchIndex = 0,
                    totalTrashBatches = 0,
                    deleteErrorAlertMessage = err.localizedMessage ?: "Failed to trigger Trash confirmation."
                )
            }
        }
    }

    fun clearTrashPromptRequest() {
        _uiState.update { it.copy(trashPromptRequest = null) }
    }

    fun onTrashConfirmed(targetIds: List<String>, silent: Boolean = false) {
        val deletedSet = targetIds.toSet()
        val stagedSaved = bgManager.state.value.stagedItems
            .filter { it.id in deletedSet }
            .sumOf { it.savedBytes.coerceAtLeast(0L) }
        val freed = if (stagedSaved > 0L) stagedSaved else _uiState.value.totalSavedBytes

        // Persist progress immediately after each confirmed chunk and clear deleted restored-original rows
        deletedSet.forEach { tracker.clearRestoredAsset(it) }
        bgManager.removeStagedItems(deletedSet)
        val freedStr = Formatter.formatFileSize(context, freed.coerceAtLeast(0L))

        val nextQueue = _uiState.value.pendingTrashQueue
        val nextBatch = nextQueue.firstOrNull()
        val remainingQueue = if (nextQueue.isNotEmpty()) nextQueue.drop(1) else emptyList()
        val nextBatchIndex = _uiState.value.activeTrashBatchIndex + 1
        val totalBatches = _uiState.value.totalTrashBatches

        _uiState.update { prev ->
            val remainingPending = prev.pendingDeleteIds.filterNot { it in deletedSet }
            prev.copy(
                isAwaitingDeleteConfirmation = nextBatch != null,
                trashPromptRequest = null,
                pendingTrashQueue = remainingQueue,
                activeTrashBatchIndex = if (nextBatch != null) nextBatchIndex else 0,
                totalTrashBatches = if (nextBatch != null) totalBatches else 0,
                candidates = prev.candidates.filterNot { it.id in deletedSet },
                pendingDeleteIds = remainingPending,
                recentlyDeletedNoticeCount = if (silent) prev.recentlyDeletedNoticeCount else prev.recentlyDeletedNoticeCount + deletedSet.size,
                recentlyDeletedNoticeBytes = if (silent) prev.recentlyDeletedNoticeBytes else prev.recentlyDeletedNoticeBytes + freed.coerceAtLeast(0L),
                statusBanner = when {
                    silent && remainingPending.isEmpty() ->
                        "Verified & silently freed $freedStr across ${deletedSet.size} original(s)."
                    silent ->
                        "Silently deleted ${deletedSet.size} original(s). ${remainingPending.size} remain."
                    nextBatch != null ->
                        "Batch ${nextBatchIndex - 1} of $totalBatches moved to Trash · Preparing next ${nextBatch.size} item(s)…"
                    remainingPending.isEmpty() ->
                        "Verified & moved ${deletedSet.size} original(s) ($freedStr) to Trash (30 days)."
                    else ->
                        "Moved ${deletedSet.size} original(s) to Trash. ${remainingPending.size} remain."
                }
            )
        }

        if (nextBatch != null) {
            launchTrashBatch(nextBatch, batchIndex = nextBatchIndex, totalBatches = totalBatches)
        }
    }

    fun onTrashCancelled(targetIds: List<String>) {
        val targetSet = targetIds.toSet()
        // Keep items staged in BackgroundBackupManager as BackedUpPendingCleanup so the user
        // can retry freeing space anytime without re-uploading!
        _uiState.update { prev ->
            prev.copy(
                isAwaitingDeleteConfirmation = false,
                trashPromptRequest = null,
                pendingTrashQueue = emptyList(),
                activeTrashBatchIndex = 0,
                totalTrashBatches = 0,
                candidates = prev.candidates.map {
                    if (it.id in targetSet) {
                        it.copy(
                            state = PhotoCompressionState.Skipped("BackedUpPendingCleanup"),
                            isSelected = false
                        )
                    } else {
                        it
                    }
                },
                statusBanner = "Backed up · Pending cleanup. Tap Free Up Space anytime to retry."
            )
        }
    }

    fun dismissPendingDeleteAfterError() {
        val pendingSet = _uiState.value.pendingDeleteIds.toSet()
        _uiState.update { prev ->
            prev.copy(
                isAwaitingDeleteConfirmation = false,
                pendingDeleteIds = emptyList(),
                pendingTrashQueue = emptyList(),
                activeTrashBatchIndex = 0,
                totalTrashBatches = 0,
                deleteErrorAlertMessage = null,
                candidates = prev.candidates.map {
                    if (it.id in pendingSet) {
                        it.copy(
                            state = PhotoCompressionState.Skipped("BackedUpPendingCleanup"),
                            isSelected = false
                        )
                    } else {
                        it
                    }
                }
            )
        }
    }

    fun clearDeleteError() {
        _uiState.update { it.copy(deleteErrorAlertMessage = null) }
    }

    fun clearShareFileReady() {
        _uiState.update { it.copy(shareFileReady = null) }
    }

    // ==================== ON-DEVICE AUTO DUPLICATE PHOTO CLEANER ====================

    fun openDuplicateCleaner() {
        _duplicateCleanerState.value = DuplicateCleanerUiState(
            isOpen = true,
            isScanning = true,
            progressLabel = "Reading gallery metadata…"
        )
        startDuplicateScan()
    }

    fun startDuplicateScan() {
        duplicateScanJob?.cancel()
        val level = mediaService.currentAccessLevel()
        _uiState.update { it.copy(accessLevel = level) }
        if (level == MediaAccessLevel.DENIED) {
            _duplicateCleanerState.update {
                it.copy(
                    isScanning = false,
                    result = LocalDuplicateScanResult(0, emptyList()),
                    errorMessage = "Please allow Photos & Videos access to scan for duplicates."
                )
            }
            return
        }

        _duplicateCleanerState.update {
            it.copy(
                isScanning = true,
                errorMessage = null,
                statusMessage = null,
                progressCurrent = 0,
                progressTotal = 1,
                progressLabel = "Scanning your gallery…"
            )
        }

        duplicateScanJob = viewModelScope.launch(Dispatchers.IO) {
            val scanResult = LocalDuplicateCleaner.scanForDuplicates(
                context = context,
                tracker = tracker
            ) { current, total, label ->
                _duplicateCleanerState.update {
                    it.copy(
                        progressCurrent = current,
                        progressTotal = total.coerceAtLeast(1),
                        progressLabel = label
                    )
                }
            }
            val defaultDeleteIds = scanResult.groups
                .flatMap { it.removableItems }
                .map { it.id }
                .toSet()
            _duplicateCleanerState.update {
                it.copy(
                    isScanning = false,
                    result = scanResult,
                    selectedDeleteIds = defaultDeleteIds
                )
            }
        }
    }

    fun loadDuplicateThumbnailIfNeeded(itemId: String) {
        if (_duplicateCleanerState.value.thumbnails.containsKey(itemId)) return
        viewModelScope.launch(Dispatchers.IO) {
            val bmp = LocalDuplicateCleaner.loadThumbnailBitmap(context, itemId, 192) ?: return@launch
            _duplicateCleanerState.update { prev ->
                if (!prev.isOpen || prev.thumbnails.containsKey(itemId)) prev
                else prev.copy(thumbnails = prev.thumbnails + (itemId to bmp))
            }
        }
    }

    fun toggleDuplicateItemSelection(itemId: String) {
        _duplicateCleanerState.update { prev ->
            val next = if (itemId in prev.selectedDeleteIds) {
                prev.selectedDeleteIds - itemId
            } else {
                prev.selectedDeleteIds + itemId
            }
            prev.copy(selectedDeleteIds = next)
        }
    }

    fun removeSelectedDuplicates() {
        val current = _duplicateCleanerState.value
        val targets = current.selectedDeleteItems
        if (targets.isEmpty() || current.isDeleting) return

        val targetIds = targets.map { it.id }
        val chunks = TrashBatchPlanner.chunkForTrashRequest(targetIds)
        if (chunks.isEmpty()) return
        val firstBatch = chunks.first()
        val remainingChunks = chunks.drop(1)
        _duplicateCleanerState.update {
            it.copy(
                isDeleting = true,
                pendingTrashQueue = remainingChunks,
                errorMessage = null,
                statusMessage = null
            )
        }

        launchDuplicateTrashBatch(firstBatch)
    }

    private fun launchDuplicateTrashBatch(batchIds: List<String>) {
        viewModelScope.launch(Dispatchers.IO) {
            try {
                when (val res = mediaService.prepareTrashOrDeleteOriginals(batchIds)) {
                    is TrashOrDeleteRequestResult.DeletedImmediately -> {
                        withContext(Dispatchers.Main) {
                            onDuplicateTrashConfirmed(res.deletedIds)
                        }
                    }
                    is TrashOrDeleteRequestResult.NeedsSystemConfirmation -> {
                        _duplicateCleanerState.update {
                            it.copy(
                                trashPromptRequest = TrashPromptRequest(
                                    intentSender = res.intentSender,
                                    targetIds = res.targetIds
                                )
                            )
                        }
                    }
                }
            } catch (err: Exception) {
                _duplicateCleanerState.update {
                    it.copy(
                        isDeleting = false,
                        pendingTrashQueue = emptyList(),
                        errorMessage = err.localizedMessage ?: "Could not remove duplicate photos."
                    )
                }
            }
        }
    }

    fun clearDuplicateTrashPrompt() {
        _duplicateCleanerState.update { it.copy(trashPromptRequest = null) }
    }

    fun onDuplicateTrashConfirmed(deletedIds: List<String>) {
        val deletedSet = deletedIds.toSet()
        val prev = _duplicateCleanerState.value
        val deletedItems = prev.result?.groups
            ?.flatMap { it.items }
            ?.filter { it.id in deletedSet }
            ?: emptyList()
        val freedBytes = deletedItems.sumOf { it.sizeBytes.coerceAtLeast(0L) }
        val deletedProxyIds = deletedItems.filter { it.isProxy }.map { it.id }
        if (deletedProxyIds.isNotEmpty()) {
            tracker.clearProxyMappings(deletedProxyIds)
        }

        val updatedGroups = prev.result?.groups?.mapNotNull { grp ->
            val remaining = grp.items.filterNot { it.id in deletedSet }
            if (remaining.size >= 2) grp.copy(items = remaining) else null
        } ?: emptyList()

        val nextQueue = prev.pendingTrashQueue
        val nextBatch = nextQueue.firstOrNull()
        val remainingQueue = if (nextQueue.isNotEmpty()) nextQueue.drop(1) else emptyList()

        _duplicateCleanerState.update {
            it.copy(
                isDeleting = nextBatch != null,
                trashPromptRequest = null,
                pendingTrashQueue = remainingQueue,
                selectedDeleteIds = it.selectedDeleteIds - deletedSet,
                completedRemovedCount = it.completedRemovedCount + deletedSet.size,
                completedFreedBytes = it.completedFreedBytes + freedBytes,
                result = it.result?.copy(groups = updatedGroups)
            )
        }

        val freedStr = Formatter.formatFileSize(context, freedBytes)
        _uiState.update {
            it.copy(
                candidates = it.candidates.filterNot { c -> c.id in deletedSet },
                recentlyDeletedNoticeCount = it.recentlyDeletedNoticeCount + deletedSet.size,
                recentlyDeletedNoticeBytes = it.recentlyDeletedNoticeBytes + freedBytes,
                statusBanner = "Moved ${deletedSet.size} duplicate photo(s) to Trash (~$freedStr freed)."
            )
        }

        if (nextBatch != null) {
            launchDuplicateTrashBatch(nextBatch)
        }
    }

    fun onDuplicateTrashCancelled() {
        _duplicateCleanerState.update {
            it.copy(
                isDeleting = false,
                trashPromptRequest = null,
                pendingTrashQueue = emptyList(),
                statusMessage = "Removal cancelled — no duplicates were moved to Trash."
            )
        }
    }

    fun dismissDuplicateCleaner() {
        duplicateScanJob?.cancel()
        val hadRemovals = _duplicateCleanerState.value.completedRemovedCount > 0
        _duplicateCleanerState.value = DuplicateCleanerUiState(isOpen = false)
        if (hadRemovals) {
            scanLibrary()
        }
    }

    fun inspectGalleryUris(uris: List<android.net.Uri>) {
        if (uris.isEmpty()) return
        _uiState.update {
            it.copy(
                isInspectingGalleryUris = true,
                galleryInspectionResults = null,
                statusBanner = null
            )
        }
        viewModelScope.launch {
            try {
                val results = GalleryProxyDetector.inspectPickedUris(context, settings, uris)
                val updatedCandidates = _uiState.value.candidates.filterNot { cand ->
                    results.any {
                        (it.kind == GalleryMediaKind.PROXY || it.isProtectedOriginal) &&
                            (it.id == cand.id || (cand.masterHash != null && cand.masterHash.equals(it.masterHash, ignoreCase = true)))
                    }
                }
                _uiState.update {
                    it.copy(
                        candidates = updatedCandidates,
                        isInspectingGalleryUris = false,
                        galleryInspectionResults = results
                    )
                }
            } catch (err: Exception) {
                _uiState.update {
                    it.copy(
                        isInspectingGalleryUris = false,
                        statusBanner = "Gallery Check failed: ${err.localizedMessage ?: "Unknown error"}"
                    )
                }
            }
        }
    }

    fun dismissGalleryInspection() {
        _uiState.update { it.copy(galleryInspectionResults = null, inspectionBusyId = null) }
    }

    fun restoreOriginalFromDetectedProxy(
        itemId: String,
        rawMasterHash: String?,
        originalFilename: String?,
        isVideo: Boolean
    ) {
        if (rawMasterHash.isNullOrBlank()) {
            _uiState.update { it.copy(statusBanner = "Master hash unavailable for this offline proxy.") }
            return
        }
        if (!mediaService.canWriteGallery()) {
            _uiState.update { it.copy(statusBanner = "Photos & Videos permission is required to restore originals.") }
            return
        }
        _uiState.update { it.copy(inspectionBusyId = itemId, statusBanner = "Restoring original to Gallery…") }
        viewModelScope.launch {
            try {
                val client = PhotoHubApiClient(context, settings)
                val resolved = resolveFullServerPhotoForHashOrPrefix(client, rawMasterHash)
                val fullHash = resolved?.hash ?: rawMasterHash.takeIf { ProxyGenerator.isFullSha256Hex(it) }
                    ?: throw IllegalStateException("Could not resolve server master photo for this proxy.")
                val preferredName = resolved?.originalName ?: originalFilename ?: "RESTORED_$fullHash.jpg"
                val (file, _) = OriginalDownloadCache.getOrFetchOriginal(
                    context = context,
                    apiClient = client,
                    masterHash = fullHash,
                    preferredFilename = preferredName,
                    expectedSizeBytes = resolved?.size
                )
                val bgManager = BackgroundBackupManager.getInstance(context)
                bgManager.beginRestorePause()
                val savedId = try {
                    mediaService.saveRestoredOriginalToGallery(
                        file = file,
                        isVideo = resolved?.isVideo ?: isVideo,
                        originalFilename = preferredName,
                        creationDateMs = resolved?.parsedCreationDateMs,
                        beforePublishPending = { pendingUri ->
                            tracker.markRestoredOriginal(pendingUri, fullHash)
                        }
                    )
                } finally {
                    bgManager.endRestorePause()
                }
                tracker.markRestoredOriginal(savedId, fullHash)
                runCatching { client.setOriginalProtected(fullHash, true) }
                val sz = Formatter.formatFileSize(context, file.length())
                _uiState.update { prev ->
                    val updatedList = prev.galleryInspectionResults?.map { row ->
                        if (row.id == itemId) {
                            row.copy(isProtectedOriginal = true, masterHash = fullHash, originalName = preferredName)
                        } else {
                            row
                        }
                    }
                    prev.copy(
                        inspectionBusyId = null,
                        galleryInspectionResults = updatedList,
                        statusBanner = "Restored original $preferredName ($sz) to Gallery & protected it."
                    )
                }
            } catch (err: Exception) {
                _uiState.update {
                    it.copy(
                        inspectionBusyId = null,
                        statusBanner = "Restore failed: ${err.localizedMessage ?: "Error"}"
                    )
                }
            }
        }
    }

    fun shareOriginalFromDetectedProxy(
        itemId: String,
        rawMasterHash: String?,
        originalFilename: String?,
        isVideo: Boolean = false
    ) {
        if (rawMasterHash.isNullOrBlank()) {
            _uiState.update { it.copy(statusBanner = "Master hash unavailable for this offline proxy.") }
            return
        }
        _uiState.update { it.copy(inspectionBusyId = itemId) }
        viewModelScope.launch {
            try {
                val client = PhotoHubApiClient(context, settings)
                val resolved = resolveFullServerPhotoForHashOrPrefix(client, rawMasterHash)
                val fullHash = resolved?.hash ?: rawMasterHash.takeIf { ProxyGenerator.isFullSha256Hex(it) }
                    ?: throw IllegalStateException("Could not resolve server master photo.")
                val preferredName = resolved?.originalName
                    ?: originalFilename
                    ?: if (isVideo) "ORIGINAL_$fullHash.mp4" else "ORIGINAL_$fullHash.jpg"
                val (file, _) = OriginalDownloadCache.getOrFetchOriginal(
                    context = context,
                    apiClient = client,
                    masterHash = fullHash,
                    preferredFilename = preferredName,
                    expectedSizeBytes = resolved?.size,
                    isVideo = resolved?.isVideo ?: isVideo
                )
                _uiState.update { it.copy(inspectionBusyId = null, shareFileReady = file) }
            } catch (err: Exception) {
                _uiState.update {
                    it.copy(
                        inspectionBusyId = null,
                        statusBanner = "Share failed: ${err.localizedMessage ?: "Error"}"
                    )
                }
            }
        }
    }

    private suspend fun resolveFullServerPhotoForHashOrPrefix(
        client: PhotoHubApiClient,
        rawHashOrPrefix: String
    ): ServerPhoto? {
        val clean = rawHashOrPrefix.trim().lowercase(java.util.Locale.ROOT)
        val cur = settings.current
        val store = LocalProxyStore.getInstance(context)
        val cached = store.cachedPhotos(cur.normalizedBaseUrl, cur.apiKeyCacheScope)
        cached.firstOrNull {
            it.hash.equals(clean, ignoreCase = true) ||
                ProxyGenerator.proxyPrefixTag(it.hash) == clean
        }?.let { return it }

        val fresh = runCatching { client.fetchAllServerPhotos(sync = false) }.getOrNull() ?: return null
        store.savePhotos(fresh, cur.normalizedBaseUrl, cur.apiKeyCacheScope)
        return fresh.firstOrNull {
            it.hash.equals(clean, ignoreCase = true) ||
                ProxyGenerator.proxyPrefixTag(it.hash) == clean
        }
    }
}
