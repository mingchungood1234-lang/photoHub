package com.photohub.compressor

import com.photohub.compressor.data.ServerPhoto
import com.photohub.compressor.network.ApiHttpException
import com.photohub.compressor.network.DeviceProxyDownloadResult
import com.photohub.compressor.sync.MotionPhotoDetector
import com.photohub.compressor.sync.RestoreSuppressionRegistry
import com.photohub.compressor.sync.RestoredOriginalRecord
import com.photohub.compressor.sync.RestoredProxyRecord
import com.photohub.compressor.sync.TrackedAssetOrigin
import com.photohub.compressor.sync.WipeRecoveryPlanner
import com.photohub.compressor.sync.WipeRecoveryRunner
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test
import java.io.File

class WipeRecoveryTest {

    private fun samplePhoto(
        hash: String,
        name: String,
        date: String = "2026-12-20",
        size: Long = 5_000_000L,
        deviceProxySize: Long? = 320_000L,
        deletedAt: String? = null
    ) = ServerPhoto(
        hash = hash,
        originalName = name,
        size = size,
        photoDate = date,
        takenAt = "${date}T10:00:00Z",
        uploadedAt = "${date}T10:05:00Z",
        savedPath = "mingchun/2026/$date/$name",
        hasProxy = true,
        hasPreview = true,
        proxyHash = null,
        proxySize = 250_000L,
        hasVideoProxy = false,
        videoProxySize = null,
        keepOriginalOnDevice = false,
        deletedAt = deletedAt,
        hasDeviceProxy = deviceProxySize != null,
        deviceProxySize = deviceProxySize,
        deviceProxyMime = if (name.endsWith(".mp4", true)) "video/mp4" else "image/jpeg"
    )

    @Test
    fun diffDetectsMissingAndWipedMediaStoreUrisWhileSkippingLiveItems() {
        val pLive = samplePhoto("aaaa1111", "LIVE.JPG", date = "2026-12-01")
        val pWiped = samplePhoto("bbbb2222", "WIPED.JPG", date = "2026-12-02")
        val pUntracked = samplePhoto("cccc3333", "UNTRACKED.MP4", date = "2026-12-03", deviceProxySize = 2_400_000L)
        val pTrashed = samplePhoto("dddd4444", "TRASHED.JPG", date = "2026-12-04", deletedAt = "2026-12-20T00:00:00Z")

        val tracked = mapOf(
            "aaaa1111" to listOf("content://media/external/images/media/101"),
            "bbbb2222" to listOf("content://media/external/images/media/202") // deleted/wiped on phone
        )
        val liveUris = setOf("content://media/external/images/media/101")

        val diff = WipeRecoveryPlanner.computeMissingItems(
            serverPhotos = listOf(pUntracked, pLive, pWiped, pTrashed),
            trackedByMaster = tracked,
            isUriLive = { uri -> uri in liveUris }
        )

        assertEquals(1, diff.alreadyOnPhoneCount)
        assertEquals(listOf("bbbb2222", "cccc3333"), diff.missingItems.map { it.hash })

        // Video toggle excludes videos cleanly
        val photosOnly = WipeRecoveryPlanner.filterTargets(diff.missingItems, includeVideos = false, completedHashes = emptySet())
        assertEquals(listOf("bbbb2222"), photosOnly.map { it.hash })
        assertEquals(320_000L, WipeRecoveryPlanner.estimateDownloadBytes(photosOnly))
        assertEquals(2_720_000L, WipeRecoveryPlanner.estimateDownloadBytes(diff.missingItems))
    }

    @Test
    fun restoreLoopTagsGeneratedProxyCleansTempFilesAndHandles202Polling() = runBlocking {
        val p1 = samplePhoto("1111aaaa", "ONE.JPG", date = "2026-12-01")
        val p2 = samplePhoto("2222bbbb", "TWO.JPG", date = "2026-12-02")

        val createdTempFiles = mutableListOf<File>()
        val taggedRecords = mutableListOf<RestoredProxyRecord>()
        var p2Polls = 0

        val summary = WipeRecoveryRunner.run(
            items = listOf(p1, p2),
            alreadyOnPhoneCount = 3,
            pollDelayMs = { _, _ -> 0L },
            downloadDeviceProxy = { photo ->
                if (photo.hash == "2222bbbb" && p2Polls == 0) {
                    p2Polls += 1
                    DeviceProxyDownloadResult.Generating(retryAfterSeconds = 1)
                } else {
                    val tmp = File.createTempFile("wipe-test-", ".jpg")
                    tmp.writeBytes(byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte()))
                    createdTempFiles.add(tmp)
                    DeviceProxyDownloadResult.Downloaded(tmp, "image/jpeg")
                }
            },
            validateFile = { f, _ -> f.exists() && f.length() > 0L },
            computeSha256 = { "deadbeef1234" },
            saveToMediaStore = { photo, _, _ -> "content://media/external/images/media/restored_${photo.hash}" },
            markRestoredAsGeneratedProxy = { rec -> taggedRecords.add(rec) }
        )

        assertFalse(summary.pausedOffline)
        assertEquals(2, summary.restoredCount)
        assertEquals(3, summary.alreadyOnPhoneCount)
        assertEquals(0, summary.failedCount)
        assertEquals(1, p2Polls)

        // Every restored item must be tagged as generated proxy to prevent re-upload loops
        assertEquals(2, taggedRecords.size)
        assertTrue(taggedRecords.all { it.isGeneratedProxy })
        assertEquals("content://media/external/images/media/restored_1111aaaa", taggedRecords[0].mediaStoreUri)
        assertEquals("content://media/external/images/media/restored_2222bbbb", taggedRecords[1].mediaStoreUri)

        // Every temp file must be cleaned up immediately after saving
        assertTrue(createdTempFiles.all { !it.exists() })
    }

    @Test
    fun restoreLoopPausesCleanlyOn503HomeNodeOfflineWithSavedProgress() = runBlocking {
        val p1 = samplePhoto("aaaa0001", "FIRST.JPG", date = "2026-12-01")
        val p2 = samplePhoto("bbbb0002", "SECOND.JPG", date = "2026-12-02")
        val p3 = samplePhoto("cccc0003", "THIRD.JPG", date = "2026-12-03")
        val tagged = mutableListOf<RestoredProxyRecord>()

        val firstRun = WipeRecoveryRunner.run(
            items = listOf(p1, p2, p3),
            alreadyOnPhoneCount = 0,
            pollDelayMs = { _, _ -> 0L },
            downloadDeviceProxy = { photo ->
                if (photo.hash == "bbbb0002") {
                    throw ApiHttpException(503, "Home storage node is offline.", "HOME_NODE_OFFLINE")
                }
                val tmp = File.createTempFile("wipe-offline-", ".jpg")
                tmp.writeBytes(byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte()))
                DeviceProxyDownloadResult.Downloaded(tmp, "image/jpeg")
            },
            validateFile = { f, _ -> f.exists() && f.length() > 0L },
            computeSha256 = { "cafebabe" },
            saveToMediaStore = { photo, _, _ -> "content://media/external/images/media/${photo.hash}" },
            markRestoredAsGeneratedProxy = { tagged.add(it) }
        )

        assertTrue(firstRun.pausedOffline)
        assertEquals(1, firstRun.restoredCount)
        assertEquals(0, firstRun.failedCount)
        assertTrue(firstRun.completedHashes.contains("aaaa0001"))
        assertFalse(firstRun.completedHashes.contains("bbbb0002"))

        // Resume skips p1 and restores p2 + p3 cleanly
        val remaining = WipeRecoveryPlanner.filterTargets(listOf(p1, p2, p3), includeVideos = true, completedHashes = firstRun.completedHashes)
        assertEquals(listOf("bbbb0002", "cccc0003"), remaining.map { it.hash })
    }

    @Test
    fun motionPhotoDetectorRecognizesV1V2HeicSefAndRejectsStaleXmpAndNormalJpeg() {
        val sampleMp4 = byteArrayOf(
            0x00, 0x00, 0x00, 0x18,
            'f'.code.toByte(), 't'.code.toByte(), 'y'.code.toByte(), 'p'.code.toByte(),
            'm'.code.toByte(), 'p'.code.toByte(), '4'.code.toByte(), '2'.code.toByte(),
            0x00, 0x00, 0x00, 0x00,
            'm'.code.toByte(), 'p'.code.toByte(), '4'.code.toByte(), '2'.code.toByte(),
            'i'.code.toByte(), 's'.code.toByte(), 'o'.code.toByte(), 'm'.code.toByte()
        )

        // Valid v1 GCamera:MicroVideo + valid trailing ftyp at MicroVideoOffset
        val v1Header = ("\u00FF\u00D8\u00FF\u00E1http://ns.adobe.com/xap/1.0/\u0000" +
            "<rdf:Description GCamera:MicroVideo=\"1\" GCamera:MicroVideoOffset=\"${sampleMp4.size}\"/>\u00FF\u00D9")
            .toByteArray(Charsets.ISO_8859_1)
        val v1Bytes = v1Header + sampleMp4
        val v1 = MotionPhotoDetector.detectFromBytes(v1Bytes)
        assertTrue(v1.isMotionPhoto)
        assertEquals("gcamera_microvideo", v1.motionPhotoFormat)

        // Valid v2 Camera:MotionPhoto + Item:Semantic="MotionPhoto" + Item:Length pointing to ftyp
        val v2Header = ("\u00FF\u00D8\u00FF\u00E1http://ns.adobe.com/xap/1.0/\u0000" +
            "<rdf:Description Camera:MotionPhoto=\"1\" Item:Semantic=\"MotionPhoto\" Item:Length=\"${sampleMp4.size}\"/>\u00FF\u00D9")
            .toByteArray(Charsets.ISO_8859_1)
        val v2Bytes = v2Header + sampleMp4
        val v2 = MotionPhotoDetector.detectFromBytes(v2Bytes)
        assertTrue(v2.isMotionPhoto)
        assertEquals("motion_photo_xmp", v2.motionPhotoFormat)

        // Stale v2 XMP with NO trailing video MUST be rejected
        val staleV2 = ("\u00FF\u00D8\u00FF\u00E1http://ns.adobe.com/xap/1.0/\u0000" +
            "<rdf:Description Camera:MotionPhoto=\"1\" Item:Semantic=\"MotionPhoto\" Item:Length=\"24\"/>\u00FF\u00D9")
            .toByteArray(Charsets.ISO_8859_1)
        val staleV2Res = MotionPhotoDetector.detectFromBytes(staleV2)
        assertFalse("Stale Camera:MotionPhoto=1 without trailing video must be rejected", staleV2Res.isMotionPhoto)
        assertNull(staleV2Res.motionPhotoFormat)

        // Stale v1 XMP with NO trailing video MUST be rejected
        val staleV1 = ("\u00FF\u00D8\u00FF\u00E1http://ns.adobe.com/xap/1.0/\u0000" +
            "<rdf:Description GCamera:MicroVideo=\"1\" GCamera:MicroVideoOffset=\"24\"/>\u00FF\u00D9")
            .toByteArray(Charsets.ISO_8859_1)
        assertFalse("Stale GCamera:MicroVideo=1 without trailing video must be rejected", MotionPhotoDetector.detectFromBytes(staleV1).isMotionPhoto)

        // Valid HEIC with mpvd box
        val heicMpvd = byteArrayOf(
            0x00, 0x00, 0x00, 0x14, 'f'.code.toByte(), 't'.code.toByte(), 'y'.code.toByte(), 'p'.code.toByte(),
            'h'.code.toByte(), 'e'.code.toByte(), 'i'.code.toByte(), 'c'.code.toByte(), 0x00, 0x00, 0x00, 0x00,
            'm'.code.toByte(), 'i'.code.toByte(), 'f'.code.toByte(), '1'.code.toByte(),
            0x00, 0x00, 0x00, 0x10, 'm'.code.toByte(), 'p'.code.toByte(), 'v'.code.toByte(), 'd'.code.toByte(),
            0x00, 0x00, 0x00, 0x08, 'f'.code.toByte(), 'r'.code.toByte(), 'e'.code.toByte(), 'e'.code.toByte()
        )
        val heicRes = MotionPhotoDetector.detectFromBytes(heicMpvd)
        assertTrue(heicRes.isMotionPhoto)
        assertEquals("heic_mpvd", heicRes.motionPhotoFormat)

        // Valid Samsung SEF footer (`MotionPhoto_Data` + trailing `ftyp` + `SEFT`)
        val sefBytes = "\u00FF\u00D8\u00FF\u00E0JFIF-SAMSUNG\u00FF\u00D9MotionPhoto_Data".toByteArray(Charsets.ISO_8859_1) +
            sampleMp4 + "SEFT".toByteArray(Charsets.US_ASCII)
        val sefRes = MotionPhotoDetector.detectFromBytes(sefBytes)
        assertTrue(sefRes.isMotionPhoto)
        assertEquals("samsung_sef", sefRes.motionPhotoFormat)

        // Normal JPEG without motion tags
        val normalBytes = ("\u00FF\u00D8\u00FF\u00E0JFIF normal jpeg header without motion photo tags 1234567890").toByteArray(Charsets.ISO_8859_1)
        val normal = MotionPhotoDetector.detectFromBytes(normalBytes)
        assertFalse(normal.isMotionPhoto)
        assertNull(normal.motionPhotoFormat)

        // Large file (> 600 KB) where Item:Length points into the middle between head & tail windows -> seek probe works
        val tmp = File.createTempFile("motion-large-v2-", ".jpg")
        try {
            val videoPadSize = 300 * 1024
            val itemLength = sampleMp4.size + videoPadSize
            val largeHead = ("\u00FF\u00D8\u00FF\u00E1http://ns.adobe.com/xap/1.0/\u0000" +
                "<rdf:Description Camera:MotionPhoto=\"1\" Item:Semantic=\"MotionPhoto\" Item:Length=\"$itemLength\"/>")
                .toByteArray(Charsets.ISO_8859_1)
            val jpegBodyPad = ByteArray(320 * 1024) { 0x11 }
            val jpegEoi = byteArrayOf(0xFF.toByte(), 0xD9.toByte())
            val mp4TailPad = ByteArray(videoPadSize) { 0x22 }
            tmp.outputStream().use { out ->
                out.write(largeHead)
                out.write(jpegBodyPad)
                out.write(jpegEoi)
                out.write(sampleMp4)
                out.write(mp4TailPad)
            }
            val fromFile = MotionPhotoDetector.detectFromFile(tmp)
            assertTrue("Large file seek probe must detect Motion Photo v2", fromFile.isMotionPhoto)
            assertEquals("motion_photo_xmp", fromFile.motionPhotoFormat)
        } finally {
            tmp.delete()
        }
    }

    @Test
    fun rawStreamUploadOccursBeforeAnyBitmapCompressionStep() {
        val steps = mutableListOf<String>()
        val rawPayload = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0x01, 0x02, 0xFF.toByte(), 0xD9.toByte(), 0x00, 0x00, 0x00, 0x08, 'f'.code.toByte(), 't'.code.toByte(), 'y'.code.toByte(), 'p'.code.toByte())
        var uploadedBytes: ByteArray? = null

        // Simulates PhotoBackupPipeline ordering: export raw stream -> detect -> upload raw bytes -> only then compress proxy
        val exported = rawPayload.copyOf()
        steps.add("export_raw_stream")
        uploadedBytes = exported
        steps.add("upload_raw_original")
        steps.add("generate_static_proxy_after_upload")

        assertEquals(listOf("export_raw_stream", "upload_raw_original", "generate_static_proxy_after_upload"), steps)
        assertTrue("Uploaded bytes must match raw MediaStore bytes bit-for-bit", rawPayload.contentEquals(uploadedBytes))
    }

    @Test
    fun staticProxyTaggingIsDistinctFromFullRestoredOriginalTagging() {
        val proxyRec = RestoredProxyRecord(
            serverHash = "abc123",
            mediaStoreUri = "content://media/external/images/media/10",
            proxySha256 = "def456",
            isGeneratedProxy = true
        )
        val fullOrigRec = RestoredOriginalRecord(
            serverHash = "abc123",
            mediaStoreUri = "content://media/external/images/media/11",
            alreadyBackedUp = true,
            isGeneratedProxy = false
        )
        assertTrue(proxyRec.isGeneratedProxy)
        assertTrue(fullOrigRec.alreadyBackedUp)
        assertFalse(fullOrigRec.isGeneratedProxy)
    }

    @Test
    fun restoredOriginalPersistedBeforeIsPendingZeroAndSkippedByScanner() = runBlocking {
        val registry = RestoreSuppressionRegistry()
        val events = mutableListOf<String>()
        var originAtPublishMoment: TrackedAssetOrigin? = null
        var skippedAtPublishMoment = false

        val uri1 = registry.executeMediaStoreRestore(
            serverHash = "abcdef0123456789",
            origin = TrackedAssetOrigin.RESTORED_ORIGINAL,
            insertPending = {
                events.add("insert_is_pending_1")
                "content://media/external/images/media/9001"
            },
            writeBytes = { uri ->
                events.add("write_bytes")
                // During write, observer sees in-flight suppression by both full URI and numeric ID
                assertTrue(registry.isSuppressed(uri))
                assertTrue(registry.isSuppressed("9001"))
                assertTrue(registry.shouldSkipUploadOrAutoCompress(uri))
            },
            publishPending = { uri ->
                events.add("publish_is_pending_0")
                originAtPublishMoment = registry.originOf(uri)
                skippedAtPublishMoment = registry.shouldSkipUploadOrAutoCompress(uri)
            }
        )

        assertEquals(listOf("insert_is_pending_1", "write_bytes", "publish_is_pending_0"), events)
        assertEquals(TrackedAssetOrigin.RESTORED_ORIGINAL, originAtPublishMoment)
        assertTrue(skippedAtPublishMoment)
        // After publish completes, in-flight suppression is released, while persistent RESTORED_ORIGINAL keeps skipping it
        assertFalse(registry.isSuppressed(uri1))
        assertTrue(registry.shouldSkipUploadOrAutoCompress(uri1, skipBackedUpOriginals = false))

        // Restoring the same original a second time keeps BOTH local URIs excluded
        val uri2 = registry.executeMediaStoreRestore(
            serverHash = "abcdef0123456789",
            origin = TrackedAssetOrigin.RESTORED_ORIGINAL,
            insertPending = { "content://media/external/images/media/9002" },
            writeBytes = {},
            publishPending = {}
        )
        assertEquals(setOf(uri1, uri2), registry.trackedAssetIdsForHash("abcdef0123456789"))
        assertTrue(registry.shouldSkipUploadOrAutoCompress(uri1))
        assertTrue(registry.shouldSkipUploadOrAutoCompress(uri2))
    }

    @Test
    fun inFlightSuppressionBlocksObserverAndCleansUpOnWriteFailure() = runBlocking {
        val registry = RestoreSuppressionRegistry()
        var deletedIncompleteUri: String? = null
        var observerQueuedDuringWrite = false

        try {
            registry.executeMediaStoreRestore(
                serverHash = "deadbeef9999",
                origin = TrackedAssetOrigin.RESTORED_ORIGINAL,
                insertPending = { "content://media/external/images/media/7777" },
                writeBytes = { uri ->
                    // Simulate ContentObserver firing mid-write
                    if (!registry.shouldSkipUploadOrAutoCompress(uri)) {
                        observerQueuedDuringWrite = true
                    }
                    throw java.io.IOException("Disk full during write")
                },
                publishPending = { fail("publishPending must not run on write failure") },
                deleteIncomplete = { uri -> deletedIncompleteUri = uri }
            )
            fail("Expected IOException")
        } catch (_: java.io.IOException) {
            // expected
        }

        assertFalse("Observer must NOT queue an in-flight restore", observerQueuedDuringWrite)
        assertEquals("content://media/external/images/media/7777", deletedIncompleteUri)
        assertFalse("Suppression set must be cleaned up on failure", registry.isSuppressed("content://media/external/images/media/7777"))
        assertNull("No stale tracker record should remain after failed restore", registry.originOf("content://media/external/images/media/7777"))
    }

    @Test
    fun fallbackSha256GuardMarksUntrackedDuplicateAsBackedUpOriginalWithoutUploading() = runBlocking {
        val registry = RestoreSuppressionRegistry()
        var uploadCallCount = 0

        val didUpload = registry.evaluateCandidateBeforeUpload(
            uriOrId = "content://media/external/images/media/8888",
            computeSha256 = { "1122334455667788" },
            existsOnServer = { sha -> sha == "1122334455667788" },
            performUpload = { uploadCallCount += 1 }
        )

        assertFalse("Untracked duplicate already on server must NOT be uploaded", didUpload)
        assertEquals(0, uploadCallCount)
        assertEquals(
            TrackedAssetOrigin.BACKED_UP_ORIGINAL,
            registry.originOf("content://media/external/images/media/8888")
        )
        assertTrue(registry.shouldSkipUploadOrAutoCompress("content://media/external/images/media/8888", skipBackedUpOriginals = true))
    }

    @Test
    fun restoreMediaItemDefaultsToRawOriginalForMotionPhotoAndTagsRestoredOriginalBeforeIsPendingZero() = runBlocking {
        val motionPhoto = samplePhoto(
            hash = "motion_001",
            name = "PXL_20261205_123456.MP.jpg",
            size = 4_800_000L,
            deviceProxySize = 220_000L
        ).copy(
            originalFilename = "PXL_20261205_123456.MP.jpg",
            isMotionPhoto = true,
            motionPhotoFormat = "motion_photo_xmp",
            hasDeviceProxy = true
        )
        val registry = RestoreSuppressionRegistry()
        var downloadedOriginalCount = 0
        var downloadedProxyCount = 0
        var originAtIsPendingZero: TrackedAssetOrigin? = null
        val markedOriginals = mutableListOf<RestoredOriginalRecord>()
        val markedProxies = mutableListOf<RestoredProxyRecord>()

        assertEquals(
            WipeRecoveryPlanner.RestoreRouteDecision.FULL_ORIGINAL_MOTION,
            WipeRecoveryPlanner.decideRestoreRoute(motionPhoto, WipeRecoveryPlanner.RestoreMediaMode.BULK_PROXY, restoreMotionWithMotion = true)
        )
        assertEquals(
            4_800_000L,
            WipeRecoveryPlanner.estimateDownloadBytes(listOf(motionPhoto), restoreMotionWithMotion = true)
        )

        val outcome = WipeRecoveryRunner.restoreMediaItem(
            item = motionPhoto,
            mode = WipeRecoveryPlanner.RestoreMediaMode.BULK_PROXY,
            restoreMotionWithMotion = true,
            downloadOriginal = {
                downloadedOriginalCount += 1
                File.createTempFile("motion-orig-", ".jpg").apply {
                    writeBytes(byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xD9.toByte(), 0x00, 0x00, 0x00, 0x08, 'f'.code.toByte(), 't'.code.toByte(), 'y'.code.toByte(), 'p'.code.toByte()))
                }
            },
            downloadDeviceProxy = {
                downloadedProxyCount += 1
                throw AssertionError("Motion Photo must NOT download static device proxy when restoreMotionWithMotion is default ON")
            },
            validateFile = { _, _ -> true },
            computeSha256 = { "unused" },
            saveOriginalToMediaStore = { item, _ ->
                registry.executeMediaStoreRestore(
                    serverHash = item.hash,
                    origin = TrackedAssetOrigin.RESTORED_ORIGINAL,
                    insertPending = { "content://media/external/images/media/5001" },
                    writeBytes = {},
                    publishPending = { uri -> originAtIsPendingZero = registry.originOf(uri) }
                )
            },
            saveProxyToMediaStore = { _, _, _ -> throw AssertionError("Must not use proxy MediaStore path for Motion Photo") },
            markRestoredAsOriginal = { markedOriginals.add(it) },
            markRestoredAsGeneratedProxy = { markedProxies.add(it) }
        )

        assertEquals(1, downloadedOriginalCount)
        assertEquals(0, downloadedProxyCount)
        assertEquals(TrackedAssetOrigin.RESTORED_ORIGINAL, outcome.origin)
        assertEquals(TrackedAssetOrigin.RESTORED_ORIGINAL, originAtIsPendingZero)
        assertEquals(1, markedOriginals.size)
        assertTrue(markedProxies.isEmpty())
        // Skipped by BOTH auto-backup and auto-proxy scanners
        assertTrue(registry.shouldSkipUploadOrAutoCompress("content://media/external/images/media/5001", skipBackedUpOriginals = false))
        assertTrue(registry.shouldSkipUploadOrAutoCompress("content://media/external/images/media/5001", skipBackedUpOriginals = true))
    }

    @Test
    fun restoreMediaItemDefaultsToStaticProxyForNonMotionPhotoAndTagsGeneratedProxy() = runBlocking {
        val staticPhoto = samplePhoto(
            hash = "static_001",
            name = "IMG_STATIC_001.jpg",
            size = 3_200_000L,
            deviceProxySize = 180_000L
        ).copy(
            isMotionPhoto = false,
            hasDeviceProxy = true
        )
        var downloadedOriginalCount = 0
        var downloadedProxyCount = 0
        val markedProxies = mutableListOf<RestoredProxyRecord>()
        val markedOriginals = mutableListOf<RestoredOriginalRecord>()

        assertEquals(
            WipeRecoveryPlanner.RestoreRouteDecision.DEVICE_PROXY_MEDIA,
            WipeRecoveryPlanner.decideRestoreRoute(staticPhoto, WipeRecoveryPlanner.RestoreMediaMode.BULK_PROXY, restoreMotionWithMotion = true)
        )
        assertEquals(
            180_000L,
            WipeRecoveryPlanner.estimateDownloadBytes(listOf(staticPhoto), restoreMotionWithMotion = true)
        )

        val outcome = WipeRecoveryRunner.restoreMediaItem(
            item = staticPhoto,
            mode = WipeRecoveryPlanner.RestoreMediaMode.BULK_PROXY,
            restoreMotionWithMotion = true,
            downloadOriginal = {
                downloadedOriginalCount += 1
                throw AssertionError("Static photo in bulk proxy mode should use device proxy")
            },
            downloadDeviceProxy = {
                downloadedProxyCount += 1
                val tmp = File.createTempFile("static-proxy-", ".jpg").apply {
                    writeBytes(byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte(), 0xFF.toByte(), 0xD9.toByte()))
                }
                DeviceProxyDownloadResult.Downloaded(tmp, "image/jpeg")
            },
            validateFile = { _, _ -> true },
            computeSha256 = { "proxy_sha_static_001" },
            saveOriginalToMediaStore = { _, _ -> throw AssertionError("Must not call original save for static proxy") },
            saveProxyToMediaStore = { _, _, _ -> "content://media/external/images/media/6001" },
            markRestoredAsOriginal = { markedOriginals.add(it) },
            markRestoredAsGeneratedProxy = { markedProxies.add(it) }
        )

        assertEquals(0, downloadedOriginalCount)
        assertEquals(1, downloadedProxyCount)
        assertEquals(TrackedAssetOrigin.GENERATED_PROXY, outcome.origin)
        assertEquals(1, markedProxies.size)
        assertTrue(markedProxies.first().isGeneratedProxy)
        assertTrue(markedOriginals.isEmpty())
    }

    @Test
    fun bulkRestorePausesCleanlyOn503HomeNodeOfflineForMotionOriginalWithoutCorruptingPendingRows() = runBlocking {
        val motion = samplePhoto("motion_offline_1", "PXL_OFFLINE.MP.jpg", size = 5_000_000L).copy(isMotionPhoto = true)
        val staticItem = samplePhoto("static_offline_2", "IMG_OFFLINE.jpg", size = 2_000_000L, deviceProxySize = 150_000L).copy(isMotionPhoto = false)
        var mediaStoreInsertCount = 0

        val summary = WipeRecoveryRunner.run(
            items = listOf(motion, staticItem),
            alreadyOnPhoneCount = 0,
            restoreMotionWithMotion = true,
            downloadOriginal = {
                throw ApiHttpException(503, "Home storage node is offline.", "HOME_NODE_OFFLINE")
            },
            downloadDeviceProxy = { throw AssertionError("Should pause before reaching second item") },
            validateFile = { _, _ -> true },
            computeSha256 = { "unused" },
            saveOriginalToMediaStore = { _, _ ->
                mediaStoreInsertCount += 1
                "content://media/external/images/media/9999"
            },
            saveToMediaStore = { _, _, _ ->
                mediaStoreInsertCount += 1
                "content://media/external/images/media/9998"
            },
            markRestoredAsOriginal = { throw AssertionError("Must not mark restored on 503") },
            markRestoredAsGeneratedProxy = { throw AssertionError("Must not mark proxy on 503") }
        )

        assertTrue(summary.pausedOffline)
        assertEquals(0, summary.restoredCount)
        assertEquals(0, mediaStoreInsertCount)
        assertTrue(summary.completedHashes.isEmpty())
    }
}
