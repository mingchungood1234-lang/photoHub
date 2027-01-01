package com.photohub.compressor

import com.photohub.compressor.background.AssetUploadCoordinator
import com.photohub.compressor.background.UploadOwner
import com.photohub.compressor.data.*
import com.photohub.compressor.media.MediaLibraryService
import com.photohub.compressor.media.OrderedCommitGate
import com.photohub.compressor.media.PhotoBackupPipeline
import com.photohub.compressor.media.PreTrashVerificationInput
import com.photohub.compressor.media.ProxyGenerator
import com.photohub.compressor.media.ShareUtils
import com.photohub.compressor.media.TrashBatchPlanner
import kotlinx.coroutines.delay
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import com.photohub.compressor.network.ContentRangeInfo
import com.photohub.compressor.network.DownloadRangePlanner
import com.photohub.compressor.network.PhotoHubApiClient
import java.util.concurrent.atomic.AtomicInteger
import com.photohub.compressor.provider.PhotoHubDocumentIdParser
import com.photohub.compressor.sync.BackupReconciliationCalculator
import com.photohub.compressor.sync.CloudReverificationPlanner
import com.photohub.compressor.sync.CoexistingAssetTrackerIndex
import com.photohub.compressor.sync.ScannedLibraryItemDescriptor
import com.photohub.compressor.sync.ScannerPolicy
import com.photohub.compressor.sync.SpaceSavedCalculator
import com.photohub.compressor.sync.TrackedAssetOrigin
import com.photohub.compressor.sync.TrackedBackupMapping
import com.photohub.compressor.sync.TrackedLocalAssetRow
import com.photohub.compressor.sync.TrackedProxySizeEntry
import com.photohub.compressor.sync.evaluateScannerSkip
import com.photohub.compressor.viewmodel.BatchRestoreExecutor
import com.photohub.compressor.viewmodel.BatchRestorePlanner
import com.photohub.compressor.viewmodel.OrderedRestorePipelineBuffer
import com.photohub.compressor.viewmodel.PhotoMapClusterBuilder
import com.photohub.compressor.viewmodel.ServerGalleryFilter
import com.photohub.compressor.viewmodel.ServerMediaTypeFilter
import com.photohub.compressor.viewmodel.ServerTimelineBuilder
import com.photohub.compressor.viewmodel.ServerTimelineGrouping
import org.junit.Assert.*
import org.junit.Test

class PhotoHubUnitTest {

    @Test
    fun `proxy filename prefix extraction matches cross-platform convention`() {
        val prefix = ProxyGenerator.extractMasterHashPrefix("PHOTOHUB_PROXY_0123456789ABCDEF.jpg")
        assertEquals("0123456789abcdef", prefix)
        assertNull(ProxyGenerator.extractMasterHashPrefix("IMG_1234.HEIC"))
    }

    @Test
    fun `coordinator prevents manual and background claiming same asset or master hash`() {
        val assetId = "content://media/external/images/media/999"
        val hash = "a".repeat(64)

        assertTrue(AssetUploadCoordinator.tryClaimAsset(assetId, UploadOwner.BACKGROUND))
        assertFalse(AssetUploadCoordinator.tryClaimAsset(assetId, UploadOwner.MANUAL))
        assertTrue(AssetUploadCoordinator.isClaimedByBackground(assetId))

        AssetUploadCoordinator.releaseAsset(assetId, UploadOwner.MANUAL) // wrong owner must not release
        assertTrue(AssetUploadCoordinator.isAssetActive(assetId))

        AssetUploadCoordinator.releaseAsset(assetId, UploadOwner.BACKGROUND)
        assertFalse(AssetUploadCoordinator.isAssetActive(assetId))

        assertTrue(AssetUploadCoordinator.tryClaimMasterHash(hash))
        assertFalse(AssetUploadCoordinator.tryClaimMasterHash(hash.uppercase()))
        AssetUploadCoordinator.releaseMasterHash(hash)
        assertTrue(AssetUploadCoordinator.tryClaimMasterHash(hash))
        AssetUploadCoordinator.releaseMasterHash(hash)
    }

    @Test
    fun `largest videos first sort puts videos ahead of larger or newer images`() {
        val candidates = listOf(
            PhotoCandidate("1", 1L, false, 0L, "IMG_1.jpg", "image/jpeg", 4000, 3000, 2000L, 12_000_000L),
            PhotoCandidate("2", 2L, true, 15000L, "VID_2.mp4", "video/mp4", 3840, 2160, 1000L, 50_000_000L),
            PhotoCandidate("3", 3L, true, 5000L, "VID_3.mp4", "video/mp4", 1920, 1080, 3000L, 10_000_000L)
        )
        val sorted = PhotoBackupPipeline.sortCandidates(candidates, CandidateSortMode.LARGEST_VIDEOS_FIRST)
        assertEquals(listOf("2", "3", "1"), sorted.map { it.id })
    }

    @Test
    fun `timeline builder groups sections by year and applies needsProxy filter`() {
        val photos = listOf(
            ServerPhoto("h1", "A.jpg", 1000L, "2026-11-20", null, "2026-11-20T10:00:00Z", "2026/2026-11-20/A.jpg", true, true, "p1", 100L, false, null, false),
            ServerPhoto("h2", "B.mp4", 5000L, "2025-07-04", null, "2025-07-04T10:00:00Z", "2025/2025-07-04/B.mp4", false, false, null, null, false, null, false)
        )
        val all = ServerTimelineBuilder.build(photos, ServerGalleryFilter.ALL, ServerMediaTypeFilter.ALL, ServerTimelineGrouping.YEAR)
        assertEquals(2, all.years.size)
        assertEquals(listOf("2026", "2025"), all.years.map { it.label })

        val onlyNeedsProxy = ServerTimelineBuilder.build(photos, ServerGalleryFilter.NEEDS_PROXY, ServerMediaTypeFilter.ALL, ServerTimelineGrouping.DAY)
        assertEquals(1, onlyNeedsProxy.sections.size)
        assertEquals("h2", onlyNeedsProxy.sections.first().photos.first().hash)
    }

    @Test
    fun `proxy prefix and full sha256 helpers handle gallery duplicates and hex validation`() {
        val fullHash = "0123456789abcdef".repeat(4)
        assertTrue(ProxyGenerator.isFullSha256Hex(fullHash))
        assertFalse(ProxyGenerator.isFullSha256Hex(fullHash.take(16)))
        assertFalse(ProxyGenerator.isFullSha256Hex("zzzz" + fullHash.drop(4)))

        assertEquals(
            "0123456789abcdef",
            ProxyGenerator.extractMasterHashPrefix("PHOTOHUB_PROXY_0123456789ABCDEF (1).jpg")
        )
        assertEquals(
            "fedcba9876543210",
            ProxyGenerator.extractMasterHashPrefix("PHOTOHUB_PROXY_fedcba9876543210.mp4")
        )
    }

    @Test
    fun `share mime computation and document id parser behave consistently`() {
        assertEquals("image/heic", ShareUtils.computeCombinedShareMimeType(listOf("image/heic")))
        assertEquals("image/*", ShareUtils.computeCombinedShareMimeType(listOf("image/jpeg", "image/png")))
        assertEquals("video/*", ShareUtils.computeCombinedShareMimeType(listOf("video/mp4", "video/quicktime")))
        assertEquals("*/*", ShareUtils.computeCombinedShareMimeType(listOf("image/jpeg", "video/mp4")))

        val yearId = PhotoHubDocumentIdParser.yearDirId(2026)
        assertEquals(2026, PhotoHubDocumentIdParser.parseYearDir(yearId))
        assertNull(PhotoHubDocumentIdParser.parseYearDir("dir:all"))

        val docId = PhotoHubDocumentIdParser.photoDocId("ABCD1234EFGH5678")
        assertEquals("abcd1234efgh5678", PhotoHubDocumentIdParser.parsePhotoHash(docId))
        assertNull(PhotoHubDocumentIdParser.parsePhotoHash("dir:year:2026"))
    }

    @Test
    fun `content range planner parses headers and shards remaining bytes cleanly`() {
        assertEquals(
            ContentRangeInfo(0L, 2097151L, 10485760L),
            DownloadRangePlanner.parseContentRangeInfo("bytes 0-2097151/10485760")
        )
        assertNull(DownloadRangePlanner.parseContentRangeInfo("bytes */10485760"))
        assertNull(DownloadRangePlanner.parseContentRangeInfo(null))

        val ranges = DownloadRangePlanner.buildRemainingByteRanges(
            startOffset = 2_000_000L,
            totalSize = 11_000_000L,
            maxSegments = 3
        )
        assertEquals(3, ranges.size)
        assertEquals(2_000_000L, ranges.first().first)
        assertEquals(10_999_999L, ranges.last().last)
        for (i in 0 until ranges.lastIndex) {
            assertEquals(ranges[i].last + 1L, ranges[i + 1].first)
        }
        assertEquals(11_000_000L - 2_000_000L, ranges.sumOf { (it.last - it.first) + 1L })
    }

    @Test
    fun `silent delete filename guard protects compressed proxies and blank names`() {
        assertTrue(MediaLibraryService.isSafeSilentDeleteFilename("IMG_20261121_120000.HEIC"))
        assertTrue(MediaLibraryService.isSafeSilentDeleteFilename("/storage/emulated/0/DCIM/Camera/VID_0001.mp4"))
        assertFalse(MediaLibraryService.isSafeSilentDeleteFilename("PHOTOHUB_PROXY_0123456789abcdef.jpg"))
        assertFalse(MediaLibraryService.isSafeSilentDeleteFilename("/storage/emulated/0/Movies/PhotoHub/PHOTOHUB_PROXY_fedcba9876543210 (1).mp4"))
        assertFalse(MediaLibraryService.isSafeSilentDeleteFilename(""))
    }

    @Test
    fun `batch restore planner skips already protected or locally restored originals by default`() {
        val p1 = ServerPhoto("HashOne", "A.jpg", 1000L, "2026-11-20", null, "2026-11-20T10:00:00Z", "2026/2026-11-20/A.jpg", true, true, "p1", 100L, false, null, true)
        val p2 = ServerPhoto("HashTwo", "B.jpg", 2500L, "2026-11-20", null, "2026-11-20T10:01:00Z", "2026/2026-11-20/B.jpg", true, true, "p2", 150L, false, null, false)
        val p3 = ServerPhoto("HashThree", "C.mp4", 5000L, "2026-11-21", null, "2026-11-21T10:00:00Z", "2026/2026-11-21/C.mp4", true, true, "p3", 300L, true, 200L, false)

        val req = BatchRestorePlanner.buildConfirmRequest(
            title = "Restore All Originals",
            targets = listOf(p1, p2, p3),
            locallyProtectedHashes = setOf("hashtwo"),
            isRestoreAll = true,
            leftoverProxyHashes = setOf("hashone", "hashtwo"),
            leftoverProxyCount = 2
        )

        assertEquals(3, req.allTargets.size)
        assertEquals(listOf("HashThree"), req.unrestoredTargets.map { it.hash })
        assertEquals(2, req.skippedCount)
        assertEquals(5000L, req.unrestoredBytes)
        assertEquals(8500L, req.allBytes)
        assertEquals(2, req.leftoverProxyCount)
        assertEquals(setOf("hashone", "hashtwo"), req.leftoverProxyHashes)

        assertEquals(
            "Restored 5 original(s) to Gallery & protected them and deleted 5 compressed copy(s).",
            BatchRestoreExecutor.formatSummaryMessage(
                ok = 5,
                errCount = 0,
                cancelled = false,
                deletedProxyCount = 5
            )
        )

        assertEquals(
            listOf("HashThree"),
            BatchRestorePlanner.resolveExecutionTargets(req, includeAlreadyRestored = false).map { it.hash }
        )
        assertEquals(
            listOf("HashOne", "HashTwo", "HashThree"),
            BatchRestorePlanner.resolveExecutionTargets(req, includeAlreadyRestored = true).map { it.hash }
        )

        val allRestoredReq = BatchRestorePlanner.buildConfirmRequest(
            title = "Restore Selected Originals",
            targets = listOf(p1, p2),
            locallyProtectedHashes = setOf("HASHTWO"),
            isRestoreAll = false
        )
        assertTrue(allRestoredReq.unrestoredTargets.isEmpty())
        assertEquals(2, allRestoredReq.skippedCount)
        assertEquals(
            listOf("HashOne", "HashTwo"),
            BatchRestorePlanner.resolveExecutionTargets(allRestoredReq, includeAlreadyRestored = false).map { it.hash }
        )
    }

    @Test
    fun `proxy detection markers and candidate states identify compressed proxies cleanly`() {
        val fullHash = "abcdef0123456789".repeat(4)
        val simulatedMp4Metadata = ("\u0000\u0000\u0018udtaPhotoHubProxy:$fullHash\u0000").toByteArray(Charsets.ISO_8859_1)
        assertEquals(fullHash, ProxyGenerator.findProxyMarkerInByteArray(simulatedMp4Metadata))
        assertNull(ProxyGenerator.findProxyMarkerInByteArray("normal video metadata without tag".toByteArray()))

        val proxyCandidate = PhotoCandidate(
            id = "content://media/external/images/media/10",
            mediaStoreId = 10L,
            isVideo = false,
            durationMs = 0L,
            filename = "PHOTOHUB_PROXY_abcdef0123456789.jpg",
            mimeType = "image/jpeg",
            pixelWidth = 1440,
            pixelHeight = 1080,
            creationDateMs = 1000L,
            estimatedBytes = 250_000L,
            state = PhotoCompressionState.AlreadyProxy,
            isSelected = false,
            masterHash = fullHash,
            detectionSource = "Filename Tag",
            linkedOriginalName = "IMG_1001.HEIC",
            linkedOriginalBytes = 4_200_000L,
            isBackedUpOnServer = true
        )
        assertTrue(proxyCandidate.isDetectedProxy)
        assertTrue(proxyCandidate.state.isFinished)

        val originalCandidate = PhotoCandidate(
            id = "content://media/external/images/media/11",
            mediaStoreId = 11L,
            isVideo = false,
            durationMs = 0L,
            filename = "IMG_1002.HEIC",
            mimeType = "image/jpeg",
            pixelWidth = 4032,
            pixelHeight = 3024,
            creationDateMs = 2000L,
            estimatedBytes = 5_100_000L
        )
        assertFalse(originalCandidate.isDetectedProxy)
        assertFalse(originalCandidate.state.isFinished)
    }

    @Test
    fun `storage node normalization supports http without forcing https while gateway defaults to https`() {
        val httpNodeState = AppSettingsState(assignedServerUrl = "http://192.168.1.50:3000")
        assertEquals("http://192.168.1.50:3000", httpNodeState.normalizedBaseUrl)

        val schemelessNodeState = AppSettingsState(assignedServerUrl = "100.64.0.12:3000")
        assertEquals("http://100.64.0.12:3000", schemelessNodeState.normalizedBaseUrl)

        val httpsNodeState = AppSettingsState(assignedServerUrl = "https://photohub.mingchun.us.ci")
        assertEquals("https://photohub.mingchun.us.ci", httpsNodeState.normalizedBaseUrl)

        assertEquals(
            "https://photohub.mingchun.us.ci",
            AppSettingsState.normalizeUrl("photohub.mingchun.us.ci", defaultScheme = "https")
        )
    }

    @Test
    fun `proxy resolution and detail presets map legacy pixel sizes and quality cleanly`() {
        assertEquals(ProxyResolutionPreset.AUTO_SMART, ProxyResolutionPreset.fromStoredPixels(0))
        assertEquals(ProxyResolutionPreset.P480, ProxyResolutionPreset.fromStoredPixels(854))
        assertEquals(ProxyResolutionPreset.P720, ProxyResolutionPreset.fromStoredPixels(1280))
        assertEquals(ProxyResolutionPreset.P1080, ProxyResolutionPreset.fromStoredPixels(1920))
        assertEquals(ProxyResolutionPreset.P1080, ProxyResolutionPreset.fromStoredPixels(2048))
        assertEquals(ProxyResolutionPreset.P1440, ProxyResolutionPreset.fromStoredPixels(2560))

        assertEquals(ProxyDetailPreset.COMPACT, ProxyDetailPreset.fromStoredQuality(0.50f))
        assertEquals(ProxyDetailPreset.BALANCED, ProxyDetailPreset.fromStoredQuality(0.72f))
        assertEquals(ProxyDetailPreset.HIGH_DETAIL, ProxyDetailPreset.fromStoredQuality(0.85f))
    }

    @Test
    fun `batch restore executor formats summary messages consistently`() {
        assertEquals(
            "Stopped after restoring 3 original(s).",
            BatchRestoreExecutor.formatSummaryMessage(ok = 3, errCount = 1, cancelled = true)
        )
        assertEquals(
            "Restore failed for 4 item(s).",
            BatchRestoreExecutor.formatSummaryMessage(ok = 0, errCount = 4, cancelled = false)
        )
        assertEquals(
            "Restored 5 original(s) & protected them; 2 failed.",
            BatchRestoreExecutor.formatSummaryMessage(ok = 5, errCount = 2, cancelled = false)
        )
        assertEquals(
            "Restored 6 original(s) to Gallery & protected them.",
            BatchRestoreExecutor.formatSummaryMessage(ok = 6, errCount = 0, cancelled = false)
        )
        assertEquals(
            "Restored 6 original(s) to Gallery & protected them · Auto Backup off.",
            BatchRestoreExecutor.formatSummaryMessage(
                ok = 6,
                errCount = 0,
                cancelled = false,
                autoBackupDisabled = true
            )
        )
    }

    @Test
    fun `batch restore storage guard blocks restore when free space is below headroom and preserves auto-backup flag`() {
        val bigPhoto = ServerPhoto("HashBig", "BIG.mov", 2_000_000_000L, "2026-11-20", null, "2026-11-20T10:00:00Z", "2026/BIG.mov", true, true, "p1", 100L, true, 500L, false)
        val lowSpaceReq = BatchRestorePlanner.buildConfirmRequest(
            title = "Restore All Originals",
            targets = listOf(bigPhoto),
            locallyProtectedHashes = emptySet(),
            isRestoreAll = true,
            deviceAvailableBytes = 1_500_000_000L,
            willDisableAutoBackup = true
        )
        assertFalse(lowSpaceReq.hasEnoughStorageForUnrestored)
        assertFalse(lowSpaceReq.hasEnoughStorageForAll)
        assertTrue(lowSpaceReq.willDisableAutoBackup)

        val okSpaceReq = BatchRestorePlanner.buildConfirmRequest(
            title = "Restore All Originals",
            targets = listOf(bigPhoto),
            locallyProtectedHashes = emptySet(),
            isRestoreAll = true,
            deviceAvailableBytes = 4_000_000_000L,
            willDisableAutoBackup = true
        )
        assertTrue(okSpaceReq.hasEnoughStorageForUnrestored)
        assertTrue(okSpaceReq.hasEnoughStorageForAll)
        assertEquals(listOf("Smallest", "Balance", "High"), ProxyDetailPreset.entries.map { it.title })
        assertEquals(listOf("Auto", "480p", "720p", "1080p", "1440p"), ProxyResolutionPreset.entries.map { it.title })
    }

    @Test
    fun `share utils infer image, video, and mixed mime types cleanly`() {
        assertEquals("image/heic", ShareUtils.inferMimeType(java.io.File("IMG_001.HEIC")))
        assertEquals("video/mp4", ShareUtils.inferMimeType(java.io.File("VID_002.MP4")))
        assertEquals("video/quicktime", ShareUtils.inferMimeType(java.io.File("VID_003.MOV")))
        assertEquals(
            "image/*",
            ShareUtils.computeCombinedShareMimeType(listOf("image/jpeg", "image/heic"))
        )
        assertEquals(
            "video/*",
            ShareUtils.computeCombinedShareMimeType(listOf("video/mp4", "video/quicktime"))
        )
        assertEquals(
            "*/*",
            ShareUtils.computeCombinedShareMimeType(listOf("image/jpeg", "video/mp4"))
        )
    }

    @Test
    fun `oldest first sorting orders photos chronologically so newest commits last to gallery`() {
        val newest = ServerPhoto("h3", "NEW.jpg", 1000L, "2026-11-25", "2026-11-25T10:00:00Z", "2026-11-25T10:00:00Z", "2026/NEW.jpg", true, true, null, null, false, null, false)
        val oldest = ServerPhoto("h1", "OLD.jpg", 1000L, "2023-01-10", "2023-01-10T08:00:00Z", "2023-01-10T08:00:00Z", "2023/OLD.jpg", true, true, null, null, false, null, false)
        val middle = ServerPhoto("h2", "MID.jpg", 1000L, "2025-06-15", "2025-06-15T12:00:00Z", "2025-06-15T12:00:00Z", "2025/MID.jpg", true, true, null, null, false, null, false)

        val orderedServer = PhotoBackupPipeline.sortServerPhotosOldestFirst(listOf(newest, middle, oldest))
        assertEquals(listOf("h1", "h2", "h3"), orderedServer.map { it.hash })

        val cNewest = PhotoCandidate("c3", 3L, false, 0L, "NEW.jpg", "image/jpeg", 4000, 3000, 3000L, 1_000_000L)
        val cUndated = PhotoCandidate("c0", 0L, false, 0L, "NO_DATE.jpg", "image/jpeg", 4000, 3000, null, 1_000_000L)
        val cOldest = PhotoCandidate("c1", 1L, false, 0L, "OLD.jpg", "image/jpeg", 4000, 3000, 1000L, 1_000_000L)
        val orderedCandidates = PhotoBackupPipeline.sortCandidatesOldestFirst(listOf(cNewest, cOldest, cUndated))
        assertEquals(listOf("c0", "c1", "c3"), orderedCandidates.map { it.id })
    }

    @Test
    fun `ordered commit gate enforces oldest-to-newest gallery writes across out-of-order workers and skips`() = runBlocking {
        val gate = OrderedCommitGate()
        val committed = java.util.Collections.synchronizedList(mutableListOf<Int>())

        val jobs = listOf(
            // Index 3 finishes downloading first (5ms) -> must wait for 0, 1(skip), 2
            launch {
                delay(5)
                assertTrue(gate.waitForTurn(3))
                committed.add(3)
                gate.completeTurn(3)
            },
            // Index 2 finishes second (15ms) -> must wait for 0, 1(skip)
            launch {
                delay(15)
                assertTrue(gate.waitForTurn(2))
                committed.add(2)
                gate.completeTurn(2)
            },
            // Index 1 fails download (10ms) and skips without calling waitForTurn
            launch {
                delay(10)
                gate.completeTurn(1)
            },
            // Index 0 finishes last (40ms, e.g. large old video) -> still commits FIRST!
            launch {
                delay(40)
                assertTrue(gate.waitForTurn(0))
                committed.add(0)
                gate.completeTurn(0)
            }
        )
        jobs.joinAll()

        assertEquals(listOf(0, 2, 3), committed)
    }

    @Test
    fun `backup storage mode parsing and onboarding defaults behave consistently`() {
        assertEquals(BackupStorageMode.OPTIMIZE_STORAGE, BackupStorageMode.fromRaw("optimize_storage"))
        assertEquals(BackupStorageMode.BACKUP_ONLY, BackupStorageMode.fromRaw("backup_only"))
        assertEquals(BackupStorageMode.OPTIMIZE_STORAGE, BackupStorageMode.fromRaw("unknown_or_null"))
        assertEquals(BackupStorageMode.OPTIMIZE_STORAGE, BackupStorageMode.fromRaw(null))

        val freshState = AppSettingsState()
        assertFalse(freshState.hasCompletedOnboarding)
        assertFalse(freshState.isBackupOnlyMode)

        val backupOnlyState = freshState.copy(
            backupStorageMode = BackupStorageMode.BACKUP_ONLY,
            hasCompletedOnboarding = true
        )
        assertTrue(backupOnlyState.hasCompletedOnboarding)
        assertTrue(backupOnlyState.isBackupOnlyMode)
    }

    @Test
    fun `ordered restore pipeline buffer decouples parallel downloads while preserving strict oldest-first commit order`() = runBlocking {
        val discarded = java.util.Collections.synchronizedList(mutableListOf<Int>())
        val buffer = OrderedRestorePipelineBuffer<Int>(
            totalCount = 5,
            maxBufferedAhead = 4,
            maxBufferedBytes = 10_000L,
            onDiscard = { discarded.add(it) }
        )

        val committed = mutableListOf<Int>()
        val consumer = launch {
            while (true) {
                val next = buffer.takeNextInOrder() ?: break
                committed.add(next)
            }
        }

        // Simulate 5 concurrent downloads finishing completely out of order (item 0 slowest, like an old 4K video)
        val producers = listOf(
            launch { delay(5); assertTrue(buffer.waitForDownloadSlot(3)); buffer.submit(3, 30, 100L) },
            launch { delay(8); assertTrue(buffer.waitForDownloadSlot(1)); buffer.submit(1, 10, 100L) },
            launch { delay(12); assertTrue(buffer.waitForDownloadSlot(2)); buffer.submit(2, 20, 100L) },
            launch { delay(25); assertTrue(buffer.waitForDownloadSlot(0)); buffer.submit(0, 0, 500L) },
            launch { delay(15); assertTrue(buffer.waitForDownloadSlot(4)); buffer.submit(4, 40, 100L) }
        )
        producers.joinAll()
        consumer.join()

        assertEquals(listOf(0, 10, 20, 30, 40), committed)
        assertTrue(discarded.isEmpty())

        // Stopping a partially filled buffer cleans up buffered items & wakes waiting consumers
        val cancelBuf = OrderedRestorePipelineBuffer<Int>(
            totalCount = 3,
            onDiscard = { discarded.add(it) }
        )
        cancelBuf.submit(1, 99, 50L)
        cancelBuf.stop()
        assertEquals(listOf(99), discarded)
        assertNull(cancelBuf.takeNextInOrder())
    }

    @Test
    fun `space saved calculator clamps negative items excludes restored or missing entries and resolves fallback`() {
        val entries = listOf(
            // Normal proxied photo: 10 MB original - 1 MB proxy = 9 MB saved
            TrackedProxySizeEntry("hash_a", 10_000_000L, 1_000_000L, isProtected = false, existsOnDevice = true),
            // Duplicate master hash should not double-count
            TrackedProxySizeEntry("HASH_A", 10_000_000L, 1_000_000L, isProtected = false, existsOnDevice = true),
            // Tiny file where proxy > original must clamp to 0 (never subtract from total)
            TrackedProxySizeEntry("hash_tiny", 200_000L, 450_000L, isProtected = false, existsOnDevice = true),
            // Restored / protected original must be excluded
            TrackedProxySizeEntry("hash_restored", 25_000_000L, 2_000_000L, isProtected = true, existsOnDevice = true),
            // Proxy deleted from phone must be excluded
            TrackedProxySizeEntry("hash_deleted", 15_000_000L, 1_500_000L, isProtected = false, existsOnDevice = false),
            // 4K video proxy: 120 MB original - 8 MB proxy = 112 MB saved
            TrackedProxySizeEntry("hash_video", 120_000_000L, 8_000_000L, isProtected = false, existsOnDevice = true)
        )
        assertEquals(121_000_000L, SpaceSavedCalculator.computeSpaceSavedBytes(entries))

        // Prefer reconciled local bytes when > 0, else fall back to server node estimate, else staged bytes
        assertEquals(
            121_000_000L,
            SpaceSavedCalculator.resolveDisplaySavedBytes(121_000_000L, 90_000_000L, 5_000_000L)
        )
        assertEquals(
            90_000_000L,
            SpaceSavedCalculator.resolveDisplaySavedBytes(0L, 90_000_000L, 5_000_000L)
        )
        assertEquals(
            5_000_000L,
            SpaceSavedCalculator.resolveDisplaySavedBytes(0L, null, 5_000_000L)
        )
    }

    @Test
    fun `photo map cluster builder merges nearby coordinates at low zoom and splits at high zoom`() {
        val p1 = ServerPhoto("h1", "A.jpg", 1000L, "2026-11-20", null, "2026-11-20T10:00:00Z", "2026/2026-11-20/A.jpg", true, true, "p1", 100L, false, null, false, gpsLat = 35.6762, gpsLng = 139.6503, locationLabel = "Tokyo, Japan")
        val p2 = ServerPhoto("h2", "B.jpg", 1200L, "2026-11-20", null, "2026-11-20T10:05:00Z", "2026/2026-11-20/B.jpg", true, true, "p2", 120L, false, null, false, gpsLat = 35.6895, gpsLng = 139.6917, locationLabel = "Tokyo, Japan")
        val p3 = ServerPhoto("h3", "C.jpg", 1500L, "2026-11-21", null, "2026-11-21T10:00:00Z", "2026/2026-11-21/C.jpg", true, true, "p3", 150L, false, null, false, gpsLat = 48.8566, gpsLng = 2.3522, locationLabel = "Paris, France")

        val lowZoom = PhotoMapClusterBuilder.build(listOf(p1, p2, p3), zoom = 3.0)
        assertEquals(2, lowZoom.size)
        val tokyoLow = lowZoom.first { it.label == "Tokyo, Japan" }
        assertEquals(2, tokyoLow.count)

        val highZoom = PhotoMapClusterBuilder.build(listOf(p1, p2, p3), zoom = 15.0)
        assertEquals(3, highZoom.size)
    }

    @Test
    fun `ISO-8601 date parser resolves fractional, plain UTC, and offset timestamps to the exact same epoch instant`() {
        val withFrac = ServerPhoto.parseDateMs("2026-12-04T02:57:00.000Z")
        val plainUtc = ServerPhoto.parseDateMs("2026-12-04T02:57:00Z")
        val withOffset = ServerPhoto.parseDateMs("2026-12-04T10:57:00+08:00")

        assertNotNull(withFrac)
        assertEquals(withFrac, plainUtc)
        assertEquals(withFrac, withOffset)

        val photo = ServerPhoto(
            hash = "abc",
            originalName = "OLD.JPG",
            size = 1000L,
            photoDate = "2024-06-15",
            takenAt = "2024-06-15T14:30:00.000Z",
            uploadedAt = "2026-12-04T02:57:00.000Z",
            createdAt = "2024-06-15T14:30:00.000Z",
            savedPath = "2024/2024-06-15/OLD.JPG",
            hasProxy = true,
            hasPreview = true,
            proxyHash = "def",
            proxySize = 100L,
            hasVideoProxy = false,
            videoProxySize = null,
            keepOriginalOnDevice = false
        )
        assertEquals(ServerPhoto.parseDateMs("2024-06-15T14:30:00.000Z"), photo.parsedCreationDateMs)
    }

    @Test
    fun `trash batch planner chunks URIs into batches of 30 for 0, 1, 30, 31, and 75 items`() {
        assertEquals(30, TrashBatchPlanner.TRASH_BATCH_SIZE)

        assertTrue(TrashBatchPlanner.chunkForTrashRequest(emptyList()).isEmpty())

        val one = TrashBatchPlanner.chunkForTrashRequest(listOf("uri://1"))
        assertEquals(1, one.size)
        assertEquals(listOf(1), one.map { it.size })

        val thirty = TrashBatchPlanner.chunkForTrashRequest((1..30).map { "uri://$it" })
        assertEquals(1, thirty.size)
        assertEquals(listOf(30), thirty.map { it.size })

        val thirtyOne = TrashBatchPlanner.chunkForTrashRequest((1..31).map { "uri://$it" })
        assertEquals(2, thirtyOne.size)
        assertEquals(listOf(30, 1), thirtyOne.map { it.size })

        val seventyFive = TrashBatchPlanner.chunkForTrashRequest((1..75).map { "uri://$it" })
        assertEquals(3, seventyFive.size)
        assertEquals(listOf(30, 30, 15), seventyFive.map { it.size })
        assertEquals((1..75).map { "uri://$it" }, seventyFive.flatten())
    }

    @Test
    fun `four-step pre-trash verification gate blocks any item missing a required check`() {
        val valid = PreTrashVerificationInput(
            assetId = "content://media/external/images/media/101",
            serverUploadChecksumVerified = true,
            serverAssetConfirmed = true,
            localProxyUri = "content://media/external/images/media/901",
            localProxyReadableBytes = 148_200L,
            trackerMappingPersisted = true
        )
        assertTrue(TrashBatchPlanner.passesFourStepVerificationGate(valid))

        assertFalse(TrashBatchPlanner.passesFourStepVerificationGate(valid.copy(assetId = "  ")))
        assertFalse(TrashBatchPlanner.passesFourStepVerificationGate(valid.copy(serverUploadChecksumVerified = false)))
        assertFalse(TrashBatchPlanner.passesFourStepVerificationGate(valid.copy(serverAssetConfirmed = false)))
        assertFalse(TrashBatchPlanner.passesFourStepVerificationGate(valid.copy(localProxyUri = null)))
        assertFalse(TrashBatchPlanner.passesFourStepVerificationGate(valid.copy(localProxyReadableBytes = 0L)))
        assertFalse(TrashBatchPlanner.passesFourStepVerificationGate(valid.copy(localProxyReadableBytes = -1L)))
        assertFalse(TrashBatchPlanner.passesFourStepVerificationGate(valid.copy(trackerMappingPersisted = false)))
        assertFalse(TrashBatchPlanner.passesFourStepVerificationGate(valid.copy(isExcludedKeepOriginalAlways = true)))
    }

    @Test
    fun `review eligibility filter removes unverified items and keep-original-always excluded IDs`() {
        val verifiedKeepAlways = PreTrashVerificationInput(
            assetId = "content://media/external/images/media/1",
            serverUploadChecksumVerified = true,
            serverAssetConfirmed = true,
            localProxyUri = "content://media/external/images/media/901",
            localProxyReadableBytes = 120_000L,
            trackerMappingPersisted = true
        )
        val verifiedEligible = verifiedKeepAlways.copy(
            assetId = "content://media/external/images/media/2",
            localProxyUri = "content://media/external/images/media/902"
        )
        val unverifiedZeroByteProxy = verifiedKeepAlways.copy(
            assetId = "content://media/external/images/media/3",
            localProxyReadableBytes = 0L
        )

        val eligible = TrashBatchPlanner.filterEligibleForReview(
            inputs = listOf(
                verifiedKeepAlways,
                verifiedEligible,
                unverifiedZeroByteProxy
            ),
            excludedIds = setOf("content://media/external/images/media/1")
        ).map { it.assetId }
        assertEquals(listOf("content://media/external/images/media/2"), eligible)
    }

    @Test
    fun `batch api check chunks more than 100 hashes into 50 to 100 hash batches with dedup`() {
        val rawHashes = (0 until 235).map { i -> String.format("%064x", i) } +
            listOf(String.format("%064X", 0), "   ", String.format("%064X", 5))
        val chunks100 = PhotoHubApiClient.chunkHashesForBatchCheck(rawHashes, batchSize = 100)
        assertEquals(3, chunks100.size)
        assertEquals(listOf(100, 100, 35), chunks100.map { it.size })
        assertEquals(235, chunks100.flatten().distinct().size)

        val chunks50 = PhotoHubApiClient.chunkHashesForBatchCheck(rawHashes.take(120), batchSize = 50)
        assertEquals(listOf(50, 50, 20), chunks50.map { it.size })
    }

    @Test
    fun `upload lane coordinator enforces small photo vs large video semaphore concurrency limits`() = runBlocking {
        val coordinator = PhotoBackupPipeline.UploadLaneCoordinator(
            smallPhotoPermits = 4,
            largeFilePermits = 2,
            largeThresholdBytes = 50L * 1024L * 1024L
        )

        val activeSmall = AtomicInteger(0)
        val peakSmall = AtomicInteger(0)
        val smallJobs = (1..10).map {
            launch {
                coordinator.withOriginalLane(fileSizeBytes = 4L * 1024L * 1024L) {
                    val cur = activeSmall.incrementAndGet()
                    peakSmall.updateAndGet { maxOf(it, cur) }
                    delay(20)
                    activeSmall.decrementAndGet()
                }
            }
        }
        smallJobs.joinAll()
        assertTrue("Small photo lane must stay <= 4 (peak=${peakSmall.get()})", peakSmall.get() <= 4)
        assertTrue("Small photo lane should run concurrently (peak=${peakSmall.get()})", peakSmall.get() >= 2)

        val activeLarge = AtomicInteger(0)
        val peakLarge = AtomicInteger(0)
        val largeJobs = (1..6).map {
            launch {
                coordinator.withOriginalLane(fileSizeBytes = 80L * 1024L * 1024L) {
                    val cur = activeLarge.incrementAndGet()
                    peakLarge.updateAndGet { maxOf(it, cur) }
                    delay(20)
                    activeLarge.decrementAndGet()
                }
            }
        }
        largeJobs.joinAll()
        assertTrue("Large file lane must stay <= 2 (peak=${peakLarge.get()})", peakLarge.get() <= 2)
    }

    @Test
    fun `503 home node offline and 507 staging buffer full pause with backoff without deleting local files`() {
        val d503a0 = PhotoBackupPipeline.classifyUploadError(503, "HOME_NODE_OFFLINE", attempt = 0)
        val d503a2 = PhotoBackupPipeline.classifyUploadError(503, "HOME_NODE_OFFLINE", attempt = 2)
        assertEquals(PhotoBackupPipeline.UploadErrorAction.PAUSE_AND_BACKOFF, d503a0.action)
        assertTrue(d503a0.keepLocalOriginalUntouched)
        assertTrue(d503a2.backoffDelayMs > d503a0.backoffDelayMs)

        val d507Buffer = PhotoBackupPipeline.classifyUploadError(507, "STAGING_BUFFER_FULL", attempt = 1)
        assertEquals(PhotoBackupPipeline.UploadErrorAction.PAUSE_AND_BACKOFF, d507Buffer.action)
        assertTrue(d507Buffer.keepLocalOriginalUntouched)
        assertTrue(d507Buffer.backoffDelayMs >= 15_000L)

        val d400 = PhotoBackupPipeline.classifyUploadError(400, null, attempt = 0)
        assertEquals(PhotoBackupPipeline.UploadErrorAction.PERMANENT_FAILURE, d400.action)
        assertTrue(d400.keepLocalOriginalUntouched)
    }

    @Test
    fun `shared storage static link copy helper builds expected reusable URL`() {
        val url = StoragePoolInvite.buildStaticShareUrl(
            baseUrl = "https://page.mingchun.us.ci/",
            token = "staticToken_abc-123"
        )
        assertEquals("https://page.mingchun.us.ci/join-storage?token=staticToken_abc-123", url)
    }

    @Test
    fun `scanner policies skip restored originals on auto flows but allow manual compress when opted in`() {
        // Auto-backup skips backedUpOriginal, restoredOriginal, and generatedProxy
        assertTrue(evaluateScannerSkip(TrackedAssetOrigin.BACKED_UP_ORIGINAL, false, ScannerPolicy.AutoBackup))
        assertTrue(evaluateScannerSkip(TrackedAssetOrigin.RESTORED_ORIGINAL, false, ScannerPolicy.AutoBackup))
        assertTrue(evaluateScannerSkip(TrackedAssetOrigin.GENERATED_PROXY, false, ScannerPolicy.AutoBackup))
        assertFalse(evaluateScannerSkip(null, false, ScannerPolicy.AutoBackup))

        // Auto-compress skips restoredOriginal and generatedProxy (prevents silent downgrades)
        assertTrue(evaluateScannerSkip(TrackedAssetOrigin.RESTORED_ORIGINAL, false, ScannerPolicy.AutoCompress))
        assertTrue(evaluateScannerSkip(TrackedAssetOrigin.GENERATED_PROXY, false, ScannerPolicy.AutoCompress))
        assertFalse(evaluateScannerSkip(null, false, ScannerPolicy.AutoCompress))

        // Manual Compress / Proxy All: default OFF skips restoredOriginal; toggled ON allows restoredOriginal, still skips generatedProxy
        assertTrue(evaluateScannerSkip(TrackedAssetOrigin.RESTORED_ORIGINAL, false, ScannerPolicy.ManualCompress(includeRestoredOriginals = false)))
        assertFalse(evaluateScannerSkip(TrackedAssetOrigin.RESTORED_ORIGINAL, false, ScannerPolicy.ManualCompress(includeRestoredOriginals = true)))
        assertTrue(evaluateScannerSkip(TrackedAssetOrigin.GENERATED_PROXY, false, ScannerPolicy.ManualCompress(includeRestoredOriginals = true)))
        assertTrue(evaluateScannerSkip(TrackedAssetOrigin.RESTORED_ORIGINAL, true, ScannerPolicy.ManualCompress(includeRestoredOriginals = true)))
    }

    @Test
    fun `coexisting asset tracker keys by mediaStoreId so restored original and new proxy share serverHash cleanly`() {
        val index = CoexistingAssetTrackerIndex()
        val hash = "a".repeat(64)

        index.upsert(TrackedLocalAssetRow("content://media/external/images/media/101", hash, TrackedAssetOrigin.RESTORED_ORIGINAL))
        index.upsert(TrackedLocalAssetRow("content://media/external/images/media/202", hash, TrackedAssetOrigin.GENERATED_PROXY))

        val rows = index.rowsForServerHash(hash)
        assertEquals(2, rows.size)
        assertEquals(
            TrackedAssetOrigin.RESTORED_ORIGINAL,
            index.getByMediaStoreId("content://media/external/images/media/101")?.origin
        )
        assertEquals(
            TrackedAssetOrigin.GENERATED_PROXY,
            index.getByMediaStoreId("content://media/external/images/media/202")?.origin
        )

        // Removing the restored original after user confirmation preserves the new proxy row
        index.remove("content://media/external/images/media/101")
        val remaining = index.rowsForServerHash(hash)
        assertEquals(1, remaining.size)
        assertEquals(TrackedAssetOrigin.GENERATED_PROXY, remaining.first().origin)
    }

    @Test
    fun `restored original pre-compress check reuses stored serverHash and blocks on offline or unsynced state`() {
        val storedHash = "b".repeat(64)
        val syncedCheck = CheckResponse(
            success = true,
            exists = true,
            isMaster = true,
            isProxy = false,
            hasProxy = true,
            proxySize = 150_000L,
            isProtectedOriginal = true,
            keepOriginalOnDevice = true,
            canReplaceWithProxy = true,
            masterHash = storedHash,
            savedPath = "mingchun/2026/2026-12-31/PXL_MP.jpg",
            storageState = "synced",
            safeToDeleteLocal = true
        )
        val ready = PhotoBackupPipeline.verifyRestoredOriginalBeforeCompression(storedHash, syncedCheck)
        assertTrue(ready is PhotoBackupPipeline.RestoredVerifyResult.Ready)
        assertEquals(storedHash, (ready as PhotoBackupPipeline.RestoredVerifyResult.Ready).serverHash)
        assertTrue(ready.skipDeviceProxyUpload)

        // safeToDeleteLocal == false (staged on VPS SSD, not yet synced to Garage) must block safely
        val stagedCheck = syncedCheck.copy(storageState = "staged", safeToDeleteLocal = false)
        val blockedStaged = PhotoBackupPipeline.verifyRestoredOriginalBeforeCompression(storedHash, stagedCheck)
        assertTrue(blockedStaged is PhotoBackupPipeline.RestoredVerifyResult.Blocked)

        // Missing on server must block safely without staging deletion
        val missingCheck = syncedCheck.copy(exists = false)
        val blockedMissing = PhotoBackupPipeline.verifyRestoredOriginalBeforeCompression(storedHash, missingCheck)
        assertTrue(blockedMissing is PhotoBackupPipeline.RestoredVerifyResult.Blocked)

        // 503 HOME_NODE_OFFLINE produces clear user-facing error message
        val offlineMsg = PhotoBackupPipeline.userFriendlyCompressionError(
            com.photohub.compressor.network.ApiHttpException(503, "Node down", "HOME_NODE_OFFLINE")
        )
        assertTrue(offlineMsg.contains("Home Server offline", ignoreCase = true))
    }

    @Test
    fun `reconciliation breakdown accounts cleanly for backed up, duplicates, finishing, skipped, and failed items`() {
        val hashA = "a".repeat(64)
        val hashB = "b".repeat(64)
        val hashStaged = "c".repeat(64)

        val scanned = listOf(
            // Unique backed up original
            ScannedLibraryItemDescriptor("uri/1", isTrackedBackedUp = true, trackedServerHash = hashA),
            // Local duplicate sharing hashA -> counted under matchedDuplicates, not double-counted as backedUp
            ScannedLibraryItemDescriptor("uri/2", isTrackedBackedUp = true, trackedServerHash = hashA),
            // Another unique backed up item via filename proxy match
            ScannedLibraryItemDescriptor("uri/3", isTrackedBackedUp = false, isProxyFilenameMatch = true, proxyPrefixKey = "deadbeef12345678"),
            // Item tracked locally but still staged on server -> counted under finishingOrWaiting
            ScannedLibraryItemDescriptor("uri/4", isTrackedBackedUp = true, trackedServerHash = hashStaged),
            // New unbacked item waiting for upload
            ScannedLibraryItemDescriptor("uri/5", isTrackedBackedUp = false),
            // Zero-byte / IS_PENDING skipped file
            ScannedLibraryItemDescriptor("uri/6", isTrackedBackedUp = false, isZeroByteOrPending = true),
            // Failed upload needing retry
            ScannedLibraryItemDescriptor("uri/7", isTrackedBackedUp = false, isFailed = true),
            // Unique backed up item hashB
            ScannedLibraryItemDescriptor("uri/8", isTrackedBackedUp = true, trackedServerHash = hashB)
        )

        val bd = BackupReconciliationCalculator.compute(
            items = scanned,
            serverFinishingHashes = setOf(hashStaged),
            isLimitedAccess = true
        )

        assertEquals(8, bd.foundOnPhone)
        assertEquals(3, bd.safelyBackedUp) // hashA + proxy + hashB
        assertEquals(2, bd.finishingOrWaiting) // hashStaged + uri/5
        assertEquals(1, bd.matchedDuplicates) // duplicate uri/2
        assertEquals(1, bd.skippedCount) // uri/6
        assertEquals(1, bd.failedCount) // uri/7
        assertEquals(bd.foundOnPhone, bd.accountedTotal)
        assertTrue(bd.isLimitedAccess)
        assertTrue(bd.skippedSummary.orEmpty().contains("Limited"))
    }

    @Test
    fun `re-verify against cloud re-queues missing or trashed items while keeping confirmed items skipped`() {
        val hashPresent = "1".repeat(64)
        val hashMissing = "2".repeat(64)
        val hashTrashed = "3".repeat(64)
        val hashProxy = "4".repeat(64)

        val mappings = listOf(
            TrackedBackupMapping("uri/present", hashPresent, TrackedAssetOrigin.BACKED_UP_ORIGINAL),
            TrackedBackupMapping("uri/missing", hashMissing, TrackedAssetOrigin.BACKED_UP_ORIGINAL),
            TrackedBackupMapping("uri/missing-restored", hashMissing, TrackedAssetOrigin.RESTORED_ORIGINAL),
            TrackedBackupMapping("uri/trashed", hashTrashed, TrackedAssetOrigin.BACKED_UP_ORIGINAL),
            // Generated proxies must NEVER be unmarked for re-upload
            TrackedBackupMapping("uri/proxy", hashProxy, TrackedAssetOrigin.GENERATED_PROXY)
        )

        val hashesToCheck = CloudReverificationPlanner.uniqueHashesToCheck(mappings)
        assertEquals(listOf(hashPresent, hashMissing, hashTrashed), hashesToCheck)

        val missingIds = CloudReverificationPlanner.findMissingAssetIds(
            mappings = mappings,
            serverExistsByHash = mapOf(
                hashPresent to true,
                hashMissing to false,
                hashTrashed to true,
                hashProxy to false
            ),
            serverInTrashByHash = mapOf(
                hashPresent to false,
                hashTrashed to true
            )
        )

        assertEquals(listOf("uri/missing", "uri/missing-restored", "uri/trashed"), missingIds)
        assertFalse("Confirmed item must stay skipped", "uri/present" in missingIds)
        assertFalse("Generated proxy must never be unmarked", "uri/proxy" in missingIds)
    }
}
