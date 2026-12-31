import CryptoKit
import Foundation
import Photos

struct BackupPipelineOutcome: Sendable {
    let masterSha256: String
    let masterBytes: Int64
    let proxyBytes: Int64
    let savedBytes: Int64
    let filename: String
}

enum BackupPipelineResult: Sendable {
    case backedUp(BackupPipelineOutcome)
    case skippedExistingProxy(masterHash: String?)
    case skippedProtectedOriginal(masterHash: String?)
    case skippedInFlight
}

/// Pipelines PhotoKit export + SHA-256 hashing of asset N+1 while asset N is uploading,
/// keeping uplink sockets busy without buffering more than 1–2 prefetched files on disk.
actor PhotoPrefetchPipeline {
    private let candidatesById: [String: PhotoCandidate]
    private let orderedIds: [String]
    private let photoService: PhotoLibraryService
    private var inFlightTasks: [String: Task<ExportedMaster?, Never>] = [:]
    private let maxPrefetchBytes: Int64 = 35 * 1024 * 1024

    init(candidatesById: [String: PhotoCandidate], orderedIds: [String], photoService: PhotoLibraryService) {
        self.candidatesById = candidatesById
        self.orderedIds = orderedIds
        self.photoService = photoService
    }

    func prefetchNext(afterIndex index: Int, fallbackFirstId: String? = nil) {
        let targetId: String?
        let nextIndex = index + 1
        if nextIndex >= 0 && nextIndex < orderedIds.count {
            targetId = orderedIds[nextIndex]
        } else {
            targetId = fallbackFirstId
        }
        guard let id = targetId,
              inFlightTasks[id] == nil,
              inFlightTasks.count < 2,
              let cand = candidatesById[id],
              !cand.isVideo,
              cand.estimatedBytes <= maxPrefetchBytes else {
            return
        }
        let service = photoService
        let asset = cand.asset
        inFlightTasks[id] = Task.detached(priority: .userInitiated) {
            try? await service.exportOriginalMasterAsync(for: asset)
        }
    }

    func takePrefetched(id: String) async -> ExportedMaster? {
        guard let task = inFlightTasks.removeValue(forKey: id) else { return nil }
        return await task.value
    }

    func cleanupAll() async {
        let pending = inFlightTasks
        inFlightTasks.removeAll()
        for (_, task) in pending {
            task.cancel()
            if let exported = await task.value {
                try? FileManager.default.removeItem(at: exported.fileURL)
            }
        }
    }
}

/// Serializes deferred `.device-proxies/` mirror uploads at `.utility` priority (`URLSessionTask.priority = 0.3`)
/// so high-priority original media uploads always clear the uplink first.
///
/// Storage hygiene:
/// - Caps in-flight sandbox temp copies (`maxInFlightTempCopies`) inside `tmp/PhotoHubWork/`.
/// - When a compressed proxy already lives in Apple Photos (`proxyLocalIdentifier != nil`), retryable
///   failures (`503`/offline/queue pressure) NEVER hoard multi-GB sandbox copies — only lightweight
///   `(masterHash, proxyLocalIdentifier)` metadata is persisted and re-exported on demand on retry.
final class DeferredDeviceProxyQueue: @unchecked Sendable {
    static let shared = DeferredDeviceProxyQueue()

    private struct PendingRetryRecord: Codable, Sendable {
        let masterHash: String
        let proxyLocalIdentifier: String
        let mimeType: String
        let filename: String
        let enqueuedAt: Date
    }

    private static let pendingRetriesDefaultsKey = "photohub.deferredDeviceProxyRetries.v1"
    private static let maxInFlightTempCopies = 4

    private let semaphore = AsyncSemaphore(value: 1)
    private let lock = NSLock()
    private var activeTempPaths = Set<String>()
    private var isDrainingRetries = false

    func activeWorkFilePaths() -> Set<String> {
        lock.lock()
        defer { lock.unlock() }
        return activeTempPaths
    }

    func enqueue(
        masterHash: String,
        sourceFileURL: URL,
        mimeType: String,
        filename: String,
        proxyLocalIdentifier: String? = nil,
        apiClient: PhotoHubAPIClient
    ) {
        let normHash = masterHash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !normHash.isEmpty else { return }

        // If the proxy is already stored in Apple Photos and we already have several temp copies
        // queued in sandbox, defer via lightweight metadata (0 media bytes on disk!) instead of
        // duplicating gigabytes into `tmp/`.
        let shouldDeferViaPhotos: Bool = {
            lock.lock()
            defer { lock.unlock() }
            if let lid = proxyLocalIdentifier, !lid.isEmpty,
               activeTempPaths.count >= Self.maxInFlightTempCopies {
                return true
            }
            return false
        }()

        if shouldDeferViaPhotos, let lid = proxyLocalIdentifier, !lid.isEmpty {
            persistPendingRetry(
                PendingRetryRecord(
                    masterHash: normHash,
                    proxyLocalIdentifier: lid,
                    mimeType: mimeType,
                    filename: filename,
                    enqueuedAt: Date()
                )
            )
            return
        }

        let fm = FileManager.default
        let ext = sourceFileURL.pathExtension.isEmpty ? "jpg" : sourceFileURL.pathExtension
        let copyURL = StorageCleanupService.makeScopedTempFileURL(
            prefix: "deferred_dp_\(normHash.prefix(12))",
            ext: ext
        )
        do {
            try? fm.removeItem(at: copyURL)
            try fm.copyItem(at: sourceFileURL, to: copyURL)
        } catch {
            if let lid = proxyLocalIdentifier, !lid.isEmpty {
                persistPendingRetry(
                    PendingRetryRecord(
                        masterHash: normHash,
                        proxyLocalIdentifier: lid,
                        mimeType: mimeType,
                        filename: filename,
                        enqueuedAt: Date()
                    )
                )
            }
            return
        }

        let stdPath = copyURL.standardizedFileURL.path
        lock.lock()
        activeTempPaths.insert(stdPath)
        lock.unlock()

        let sem = semaphore
        Task.detached(priority: .utility) { [weak self] in
            await sem.acquire()
            defer {
                try? FileManager.default.removeItem(at: copyURL)
                self?.lock.lock()
                self?.activeTempPaths.remove(stdPath)
                self?.lock.unlock()
                Task { await sem.release() }
            }
            do {
                try await apiClient.uploadDeviceProxy(
                    masterHash: normHash,
                    fileURL: copyURL,
                    mimeType: mimeType,
                    filename: filename
                )
                self?.removePendingRetry(masterHash: normHash)
            } catch {
                if Self.isRetryableDeviceProxyError(error),
                   let lid = proxyLocalIdentifier, !lid.isEmpty {
                    self?.persistPendingRetry(
                        PendingRetryRecord(
                            masterHash: normHash,
                            proxyLocalIdentifier: lid,
                            mimeType: mimeType,
                            filename: filename,
                            enqueuedAt: Date()
                        )
                    )
                }
            }
        }
    }

    /// Re-exports any deferred proxy records from Apple Photos one at a time, uploads to
    /// `PUT /api/photo/:hash/device-proxy`, and immediately deletes the temp export in `defer`.
    func drainPendingRetriesIfNeeded(settings: AppSettings) {
        let records = loadPendingRetries()
        guard !records.isEmpty else { return }
        lock.lock()
        if isDrainingRetries {
            lock.unlock()
            return
        }
        isDrainingRetries = true
        lock.unlock()

        let apiClient = PhotoHubAPIClient(settings: settings)
        let sem = semaphore

        Task.detached(priority: .utility) { [weak self] in
            let photoService = PhotoLibraryService()
            defer {
                self?.lock.lock()
                self?.isDrainingRetries = false
                self?.lock.unlock()
            }
            for record in records {
                if Task.isCancelled { break }
                guard let asset = PHAsset.fetchAssets(
                    withLocalIdentifiers: [record.proxyLocalIdentifier],
                    options: nil
                ).firstObject else {
                    self?.removePendingRetry(masterHash: record.masterHash)
                    continue
                }
                await sem.acquire()
                var exportedURL: URL?
                var exportedStdPath: String?
                var hitTransientPause = false
                do {
                    let exported = try await photoService.exportOriginalMasterAsync(for: asset)
                    exportedURL = exported.fileURL
                    let std = exported.fileURL.standardizedFileURL.path
                    exportedStdPath = std
                    self?.lock.lock()
                    self?.activeTempPaths.insert(std)
                    self?.lock.unlock()

                    try await apiClient.uploadDeviceProxy(
                        masterHash: record.masterHash,
                        fileURL: exported.fileURL,
                        mimeType: record.mimeType,
                        filename: record.filename
                    )
                    self?.removePendingRetry(masterHash: record.masterHash)
                } catch {
                    if Self.isRetryableDeviceProxyError(error) {
                        hitTransientPause = true
                    } else {
                        // Non-retryable 4xx (e.g. 400 PAIRED_VIDEO_PROXY_NOT_ALLOWED / 404) — stop retrying
                        self?.removePendingRetry(masterHash: record.masterHash)
                    }
                }
                if let url = exportedURL {
                    try? FileManager.default.removeItem(at: url)
                }
                if let std = exportedStdPath {
                    self?.lock.lock()
                    self?.activeTempPaths.remove(std)
                    self?.lock.unlock()
                }
                await sem.release()
                if hitTransientPause {
                    break
                }
            }
        }
    }

    private static func isRetryableDeviceProxyError(_ error: Error) -> Bool {
        if let apiErr = error as? APIClientError {
            if apiErr.isTransientPauseableStorageError { return true }
            if case .httpError(let code, _) = apiErr {
                return code == 408 || code == 429 || code >= 500
            }
            return false
        }
        if error is URLError { return true }
        return false
    }

    private func loadPendingRetries() -> [PendingRetryRecord] {
        lock.lock()
        defer { lock.unlock() }
        guard let data = UserDefaults.standard.data(forKey: Self.pendingRetriesDefaultsKey),
              let decoded = try? JSONDecoder().decode([String: PendingRetryRecord].self, from: data) else {
            return []
        }
        return decoded.values.sorted { $0.enqueuedAt < $1.enqueuedAt }
    }

    private func persistPendingRetry(_ record: PendingRetryRecord) {
        lock.lock()
        defer { lock.unlock() }
        var map: [String: PendingRetryRecord] = [:]
        if let data = UserDefaults.standard.data(forKey: Self.pendingRetriesDefaultsKey),
           let decoded = try? JSONDecoder().decode([String: PendingRetryRecord].self, from: data) {
            map = decoded
        }
        map[record.masterHash] = record
        if let encoded = try? JSONEncoder().encode(map) {
            UserDefaults.standard.set(encoded, forKey: Self.pendingRetriesDefaultsKey)
        }
    }

    private func removePendingRetry(masterHash: String) {
        lock.lock()
        defer { lock.unlock() }
        guard let data = UserDefaults.standard.data(forKey: Self.pendingRetriesDefaultsKey),
              var map = try? JSONDecoder().decode([String: PendingRetryRecord].self, from: data),
              map.removeValue(forKey: masterHash) != nil else {
            return
        }
        if map.isEmpty {
            UserDefaults.standard.removeObject(forKey: Self.pendingRetriesDefaultsKey)
        } else if let encoded = try? JSONEncoder().encode(map) {
            UserDefaults.standard.set(encoded, forKey: Self.pendingRetriesDefaultsKey)
        }
    }
}

enum PhotoBackupPipeline {
    static let maxPhotoConcurrency: Int = 4
    static let maxLargeVideoConcurrency: Int = 2
    static let largeFileThresholdBytes: Int64 = PhotoHubAPIClient.s3MultipartThresholdBytes
    private static let precheckMaxImageBytes: Int64 = 16 * 1024 * 1024

    /// Computes a safe bounded worker pool size:
    /// 3–4 concurrent uploads for small photos, automatically throttling to 1–2 for large videos/RAW (>= 50 MB).
    static func recommendedConcurrency(for candidates: [PhotoCandidate]) -> Int {
        guard !candidates.isEmpty else { return 0 }
        let largeItems = candidates.filter { $0.estimatedBytes >= largeFileThresholdBytes }
        if !largeItems.isEmpty && largeItems.count == candidates.count {
            let hasVeryLargeVideo = largeItems.contains { $0.estimatedBytes > 250 * 1024 * 1024 }
            return hasVeryLargeVideo ? 1 : min(maxLargeVideoConcurrency, candidates.count)
        }
        return min(maxPhotoConcurrency, candidates.count)
    }

    /// Batch pre-checks queued items against `POST /api/check` in chunks of 100 hashes,
    /// returning rich per-hash `CheckResponse` records (`exists`, `isLivePhoto`, `pairedVideoHash`,
    /// `isMotionPhoto`, `assetRole`, `storageState`, `safeToDeleteLocal`, `inTrash`).
    static func precheckBatchResponses(
        for candidates: [PhotoCandidate],
        apiClient: PhotoHubAPIClient
    ) async -> [String: CheckResponse] {
        guard !candidates.isEmpty else { return [:] }
        var hashes: [String] = []
        hashes.reserveCapacity(candidates.count)
        var seen = Set<String>()

        for cand in candidates {
            if Task.isCancelled { break }
            if let known = cand.masterHash?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
               known.count >= 16,
               seen.insert(known).inserted {
                hashes.append(known)
                continue
            }
            guard !cand.isVideo, cand.estimatedBytes > 0, cand.estimatedBytes <= precheckMaxImageBytes else {
                continue
            }
            let sha: String? = autoreleasepool {
                guard let data = PhotoLibraryService.readLocalImageDataIfCached(
                    for: cand.asset,
                    maxBytes: precheckMaxImageBytes
                ) else {
                    return nil
                }
                let digest = SHA256.hash(data: data)
                return digest.map { String(format: "%02x", $0) }.joined()
            }
            if let sha, seen.insert(sha).inserted {
                hashes.append(sha)
            }
        }

        guard !hashes.isEmpty, !Task.isCancelled else { return [:] }
        return (try? await apiClient.checkHashesBatch(hashes)) ?? [:]
    }

    /// Backward-compatible set helper built on top of `precheckBatchResponses` (`POST /api/check`).
    static func precheckExistingHashes(
        for candidates: [PhotoCandidate],
        apiClient: PhotoHubAPIClient
    ) async -> Set<String> {
        let batch = await precheckBatchResponses(for: candidates, apiClient: apiClient)
        var existing = Set<String>()
        for (hash, item) in batch where item.exists && item.safeToDeleteLocal != false {
            existing.insert(hash.lowercased())
        }
        return existing
    }

    static func sortCandidates(_ items: [PhotoCandidate], by mode: CandidateSortMode) -> [PhotoCandidate] {
        items.sorted { lhs, rhs in
            switch mode {
            case .largestVideosFirst:
                if lhs.isVideo != rhs.isVideo {
                    return lhs.isVideo && !rhs.isVideo
                }
                if lhs.estimatedBytes != rhs.estimatedBytes {
                    return lhs.estimatedBytes > rhs.estimatedBytes
                }
                return compareDatesDesc(lhs.creationDate, rhs.creationDate, lhsId: lhs.id, rhsId: rhs.id)

            case .largestFirst:
                if lhs.estimatedBytes != rhs.estimatedBytes {
                    return lhs.estimatedBytes > rhs.estimatedBytes
                }
                return compareDatesDesc(lhs.creationDate, rhs.creationDate, lhsId: lhs.id, rhsId: rhs.id)

            case .newestFirst:
                return compareDatesDesc(lhs.creationDate, rhs.creationDate, lhsId: lhs.id, rhsId: rhs.id)
            }
        }
    }

    private static func compareDatesDesc(
        _ lhs: Date?,
        _ rhs: Date?,
        lhsId: String,
        rhsId: String
    ) -> Bool {
        switch (lhs, rhs) {
        case let (ld?, rd?) where ld != rd:
            return ld > rd
        case (.some, .none):
            return true
        case (.none, .some):
            return false
        default:
            return lhsId > rhsId
        }
    }

    /// Maps raw compression / network / PhotoKit errors into clear, actionable user-facing reasons.
    static func userFriendlyCompressionError(_ error: Error) -> String {
        if let apiErr = error as? APIClientError {
            switch apiErr {
            case .homeNodeOffline:
                return "Home Server offline — local original kept untouched."
            case .stagingBufferFull:
                return "Original not yet synced to server (staging buffer busy)."
            case .httpError(503, _):
                return "Home Server offline — local original kept untouched."
            case .httpError(401, _):
                return "Permission required — please sign in again."
            default:
                return apiErr.localizedDescription
            }
        }
        if let libErr = error as? PhotoLibraryError {
            switch libErr {
            case .permissionDenied:
                return "Permission required — allow Photos read/write access in Settings."
            case .noOriginalResourceFound:
                return "Waiting for iCloud/MediaStore — original resource unavailable."
            case .livePhotoPairedVideoMissing(let msg), .proxyReplacementFailed(let msg):
                return msg
            }
        }
        if let proxyErr = error as? ProxyGeneratorError {
            switch proxyErr {
            case .failedToOpenSource, .failedToCreateThumbnail:
                return "Format unsupported — could not decode original image."
            case .failedToCreateDestination, .failedToFinalize:
                return "Format unsupported — could not encode compressed proxy."
            }
        }
        let msg = error.localizedDescription
        if msg.localizedCaseInsensitiveContains("icloud") || msg.localizedCaseInsensitiveContains("cloud") || msg.localizedCaseInsensitiveContains("3164") {
            return "Waiting for iCloud/Photos — try again once downloaded."
        }
        if msg.localizedCaseInsensitiveContains("permission") || msg.localizedCaseInsensitiveContains("denied") {
            return "Permission required — allow Photos access in iOS Settings."
        }
        return msg.isEmpty ? "Format unsupported or file unreadable." : msg
    }

    static func backupAndProxyAsset(
        candidate: PhotoCandidate,
        photoService: PhotoLibraryService,
        apiClient: PhotoHubAPIClient,
        tracker: LocalProxyTracker,
        format: ProxyFormat,
        maxPixelSize: Int,
        quality: Double,
        uploadMode: UploadMode,
        keepLocalProxy: Bool,
        normalizedBaseURL: URL?,
        cacheScopeKey: String,
        videoSemaphore: AsyncSemaphore,
        photosSaveSemaphore: AsyncSemaphore,
        largeUploadSemaphore: AsyncSemaphore? = nil,
        knownExistingHashes: Set<String> = [],
        knownCheckResponses: [String: CheckResponse] = [:],
        prefetchedMaster: ExportedMaster? = nil,
        allowRestoredOriginal: Bool = false,
        commitGate: OrderedCommitGate? = nil,
        commitIndex: Int? = nil,
        onStageChange: @Sendable @escaping (PhotoCompressionState) -> Void
    ) async throws -> BackupPipelineResult {
        func releaseCommitTurnIfNeeded() async {
            if let commitGate, let commitIndex {
                await commitGate.completeTurn(commitIndex)
            }
        }

        // Fast local metadata guard before any export/iCloud download
        if let proxyMatch = PhotoLibraryService.proxyHashPrefixFromAssetResources(candidate.asset) {
            tracker.markAsProxy(
                assetId: candidate.id,
                proxySha256: "",
                masterHash: nil,
                originalName: proxyMatch.filename
            )
            await releaseCommitTurnIfNeeded()
            return .skippedExistingProxy(masterHash: nil)
        }
        if tracker.isInFlightRestored(assetId: candidate.id) {
            await releaseCommitTurnIfNeeded()
            return .skippedProtectedOriginal(masterHash: nil)
        }
        let isTrackedRestoredOriginal = candidate.isRestoredOriginal || tracker.isRestoredOriginal(assetId: candidate.id)
        if isTrackedRestoredOriginal && !allowRestoredOriginal {
            await releaseCommitTurnIfNeeded()
            return .skippedProtectedOriginal(masterHash: tracker.restoredMasterHash(forAssetId: candidate.id))
        }

        let isLivePhotoAsset = candidate.asset.mediaSubtypes.contains(.photoLive)
        let savedRestoredServerHash: String? = isTrackedRestoredOriginal
            ? (candidate.masterHash ?? tracker.restoredMasterHash(forAssetId: candidate.id))?
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .lowercased()
            : nil

        // Step 1: Export full-resolution original & compute SHA-256 (reusing prefetched export when available)
        let master: ExportedMaster
        if let prefetchedMaster {
            master = prefetchedMaster
        } else {
            do {
                master = try await photoService.exportOriginalMasterAsync(for: candidate.asset)
            } catch {
                await releaseCommitTurnIfNeeded()
                throw error
            }
        }
        defer { try? FileManager.default.removeItem(at: master.fileURL) }

        // Step 1b: Inspect embedded EXIF/QuickTime proxy marker (catches iCloud-synced proxies even if renamed/re-encoded)
        if let embeddedMasterHash = await ProxyGenerator.extractEmbeddedProxyMasterHash(
            fromFileURL: master.fileURL,
            isVideo: candidate.mediaType == .video
        ) {
            tracker.markAsProxy(
                assetId: candidate.id,
                proxySha256: master.sha256,
                masterHash: embeddedMasterHash,
                originalName: master.filename
            )
            await releaseCommitTurnIfNeeded()
            return .skippedExistingProxy(masterHash: embeddedMasterHash)
        }

        // Fast path: if batch pre-check or local synced-hash store already confirms this hash exists on server
        // and no local proxy is required, silently record as `.backedUpOriginal` and skip uploading immediately.
        // Live Photos skip this blind fast path so `/api/check` can verify `pairedVideoHash != nil` and heal missing `.mov` pairs.
        let normalizedMasterSha = (savedRestoredServerHash?.isEmpty == false ? savedRestoredServerHash! : master.sha256.lowercased())
        if !isLivePhotoAsset && !keepLocalProxy && !isTrackedRestoredOriginal && (knownExistingHashes.contains(normalizedMasterSha) || tracker.isKnownSyncedServerHash(normalizedMasterSha)) {
            tracker.markUploadedOriginal(assetId: candidate.id, masterHash: master.sha256)
            tracker.markMasterHandledForPhotos(master.sha256)
            await releaseCommitTurnIfNeeded()
            return .backedUp(
                BackupPipelineOutcome(
                    masterSha256: master.sha256,
                    masterBytes: master.sizeBytes,
                    proxyBytes: 0,
                    savedBytes: master.sizeBytes,
                    filename: master.filename
                )
            )
        }

        // Step 2: Check server using saved `serverHash` (for restored originals) or computed SHA-256
        let checkResult: CheckResponse
        if let cachedBatchCheck = knownCheckResponses[normalizedMasterSha] {
            checkResult = cachedBatchCheck
        } else {
            do {
                checkResult = try await apiClient.checkHash(normalizedMasterSha)
            } catch {
                await releaseCommitTurnIfNeeded()
                throw error
            }
        }
        if checkResult.isProxy == true {
            tracker.markAsProxy(
                assetId: candidate.id,
                proxySha256: master.sha256,
                masterHash: checkResult.masterHash,
                originalName: master.filename
            )
            await releaseCommitTurnIfNeeded()
            return .skippedExistingProxy(masterHash: checkResult.masterHash)
        }

        let resolvedMasterHash = (savedRestoredServerHash?.isEmpty == false ? savedRestoredServerHash! : (checkResult.masterHash ?? master.sha256))
        if !isTrackedRestoredOriginal {
            tracker.markUploadedOriginal(assetId: candidate.id, masterHash: resolvedMasterHash)
        }
        guard AssetUploadCoordinator.shared.tryClaimMasterHash(resolvedMasterHash) else {
            await releaseCommitTurnIfNeeded()
            return .skippedInFlight
        }
        defer { AssetUploadCoordinator.shared.releaseMasterHash(resolvedMasterHash) }

        if checkResult.exists && checkResult.keepOriginalOnDevice != true && checkResult.isProtectedOriginal != true {
            if !tracker.isPendingProtectionSync(masterHash: resolvedMasterHash) {
                tracker.clearRestoredProtection(masterHash: resolvedMasterHash)
            }
        }

        let isProtectedOriginal = (checkResult.keepOriginalOnDevice == true)
            || (checkResult.isProtectedOriginal == true)
            || tracker.isRestoredMasterHash(master.sha256)
            || tracker.isRestoredMasterHash(resolvedMasterHash)
        if isProtectedOriginal && !allowRestoredOriginal {
            tracker.markRestoredOriginal(assetId: candidate.id, masterHash: resolvedMasterHash)
            await releaseCommitTurnIfNeeded()
            return .skippedProtectedOriginal(masterHash: resolvedMasterHash)
        }

        // Strict verification gate when intentionally re-compressing a restored original:
        // Reuse stored `serverHash`, skip redundant re-upload, and verify server durability
        // (`exists == true`, `safeToDeleteLocal != false`, and `pairedVideoHash != nil` for Live Photos).
        if isTrackedRestoredOriginal && allowRestoredOriginal {
            guard checkResult.exists else {
                await releaseCommitTurnIfNeeded()
                throw PhotoLibraryError.proxyReplacementFailed("Original not yet synced to server — local original kept untouched.")
            }
            if checkResult.safeToDeleteLocal == false {
                await releaseCommitTurnIfNeeded()
                throw PhotoLibraryError.proxyReplacementFailed("Original not yet synced to server (still draining from VPS buffer) — local original kept untouched.")
            }
            if isLivePhotoAsset && (checkResult.pairedVideoHash ?? "").isEmpty {
                await releaseCommitTurnIfNeeded()
                throw PhotoLibraryError.livePhotoPairedVideoMissing("Original not yet synced to server (Live Photo motion clip missing) — local original kept untouched.")
            }
        }

        let precheckedExists = knownExistingHashes.contains(normalizedMasterSha)
        let needsUpload = !isTrackedRestoredOriginal
            && !precheckedExists
            && !(checkResult.exists && checkResult.isMaster == true && checkResult.canReplaceWithProxy == true)
        let serverAlreadyHasPairedVideo = !(checkResult.pairedVideoHash ?? "").isEmpty
        let needsLivePairHeal = !isTrackedRestoredOriginal && isLivePhotoAsset && !needsUpload && checkResult.exists && !serverAlreadyHasPairedVideo
        let serverHasProxy = (checkResult.hasProxy == true)
        let localProxyAlreadyExists = tracker.liveProxyAssetId(forMasterHash: resolvedMasterHash) != nil

        // If original + server proxy (and local proxy if needed) are already completed — and for Live Photos,
        // the paired `.mov` is already linked on the server — skip uploading and re-compressing.
        if !needsUpload && !needsLivePairHeal && serverHasProxy && (!keepLocalProxy || localProxyAlreadyExists) {
            await releaseCommitTurnIfNeeded()
            let knownProxyBytes = checkResult.proxySize ?? 0
            let savedBytes = keepLocalProxy ? max(0, master.sizeBytes - knownProxyBytes) : master.sizeBytes
            return .backedUp(
                BackupPipelineOutcome(
                    masterSha256: master.sha256,
                    masterBytes: master.sizeBytes,
                    proxyBytes: knownProxyBytes,
                    savedBytes: savedBytes,
                    filename: master.filename
                )
            )
        }

        // For Apple Live Photos, export the untouched paired `.mov` BEFORE any local compression happens
        let livePairedVideo: ExportedLivePairedVideo? = (isLivePhotoAsset && (needsUpload || needsLivePairHeal))
            ? await photoService.exportLivePhotoPairedVideoAsync(for: candidate.asset, primaryImageURL: master.fileURL)
            : nil
        defer {
            if let pairedURL = livePairedVideo?.fileURL {
                try? FileManager.default.removeItem(at: pairedURL)
            }
        }
        // Critical safety gate: never replace/delete a local Live Photo unless both still & paired `.mov`
        // are guaranteed backed up on the server.
        if isLivePhotoAsset && !serverAlreadyHasPairedVideo && livePairedVideo == nil {
            await releaseCommitTurnIfNeeded()
            throw PhotoLibraryError.proxyReplacementFailed(
                "Live Photo paired motion video could not be exported or verified; keeping local Live Photo intact."
            )
        }
        let primaryLiveGroupId = checkResult.liveGroupId ?? livePairedVideo?.liveGroupId
        let primaryContentId = checkResult.contentIdentifier ?? livePairedVideo?.contentIdentifier
        let primaryAssetRole: String? = primaryLiveGroupId != nil ? "primary" : nil

        if needsUpload || needsLivePairHeal {
            let isLargeUpload = needsUpload && master.sizeBytes > Self.largeFileThresholdBytes
            if isLargeUpload, let largeUploadSemaphore {
                await largeUploadSemaphore.acquire()
            }

            onStageChange(.uploading(0))
            let progressHandler: @Sendable (Double) -> Void = { progress in
                onStageChange(.uploading(progress))
            }

            do {
                if needsUpload {
                switch uploadMode {
                case .directVPS:
                    _ = try await apiClient.uploadMasterDirect(
                        fileURL: master.fileURL,
                        filename: master.filename,
                        mimeType: master.mimeType,
                        createdAt: candidate.creationDate,
                        expectedSha256: master.sha256,
                        isFavorite: candidate.isFavorite,
                        gpsLat: candidate.gpsLat,
                        gpsLng: candidate.gpsLng,
                        liveGroupId: primaryLiveGroupId,
                        assetRole: primaryAssetRole,
                        contentIdentifier: primaryContentId,
                        onProgress: progressHandler
                    )
                case .s3Presigned:
                    if isLargeUpload {
                        do {
                            _ = try await apiClient.uploadMasterMultipartS3(
                                fileURL: master.fileURL,
                                filename: master.filename,
                                mimeType: master.mimeType,
                                createdAt: candidate.creationDate,
                                expectedSha256: master.sha256,
                                isFavorite: candidate.isFavorite,
                                gpsLat: candidate.gpsLat,
                                gpsLng: candidate.gpsLng,
                                liveGroupId: primaryLiveGroupId,
                                assetRole: primaryAssetRole,
                                contentIdentifier: primaryContentId,
                                onProgress: progressHandler
                            )
                        } catch let apiErr as APIClientError {
                            if case .httpError(let code, _) = apiErr, code == 404 || code == 501 {
                                if code == 404 {
                                    // Older server without multipart endpoints: fall back to single presigned PUT
                                    _ = try await apiClient.uploadMasterPresigned(
                                        fileURL: master.fileURL,
                                        filename: master.filename,
                                        mimeType: master.mimeType,
                                        createdAt: candidate.creationDate,
                                        expectedSha256: master.sha256,
                                        isFavorite: candidate.isFavorite,
                                        gpsLat: candidate.gpsLat,
                                        gpsLng: candidate.gpsLng,
                                        liveGroupId: primaryLiveGroupId,
                                        assetRole: primaryAssetRole,
                                        contentIdentifier: primaryContentId,
                                        onProgress: progressHandler
                                    )
                                } else {
                                    // Server switched back to direct storage; fall back transparently.
                                    _ = try await apiClient.uploadMasterDirect(
                                        fileURL: master.fileURL,
                                        filename: master.filename,
                                        mimeType: master.mimeType,
                                        createdAt: candidate.creationDate,
                                        expectedSha256: master.sha256,
                                        isFavorite: candidate.isFavorite,
                                        gpsLat: candidate.gpsLat,
                                        gpsLng: candidate.gpsLng,
                                        liveGroupId: primaryLiveGroupId,
                                        assetRole: primaryAssetRole,
                                        contentIdentifier: primaryContentId,
                                        onProgress: progressHandler
                                    )
                                }
                            } else {
                                throw apiErr
                            }
                        }
                    } else {
                        do {
                            _ = try await apiClient.uploadMasterPresigned(
                                fileURL: master.fileURL,
                                filename: master.filename,
                                mimeType: master.mimeType,
                                createdAt: candidate.creationDate,
                                expectedSha256: master.sha256,
                                isFavorite: candidate.isFavorite,
                                gpsLat: candidate.gpsLat,
                                gpsLng: candidate.gpsLng,
                                liveGroupId: primaryLiveGroupId,
                                assetRole: primaryAssetRole,
                                contentIdentifier: primaryContentId,
                                onProgress: progressHandler
                            )
                        } catch APIClientError.httpError(501, _) {
                            // Server switched back to direct storage; fall back transparently.
                            _ = try await apiClient.uploadMasterDirect(
                                fileURL: master.fileURL,
                                filename: master.filename,
                                mimeType: master.mimeType,
                                createdAt: candidate.creationDate,
                                expectedSha256: master.sha256,
                                isFavorite: candidate.isFavorite,
                                gpsLat: candidate.gpsLat,
                                gpsLng: candidate.gpsLng,
                                liveGroupId: primaryLiveGroupId,
                                assetRole: primaryAssetRole,
                                contentIdentifier: primaryContentId,
                                onProgress: progressHandler
                            )
                        }
                    }
                }
                }
                if let paired = livePairedVideo {
                    // Upload untouched Live Photo companion `.mov` before any local compression
                    let effectiveGroupId = primaryLiveGroupId ?? paired.liveGroupId
                    let effectiveContentId = primaryContentId ?? paired.contentIdentifier
                    let uploadPairedDirect = {
                        _ = try await apiClient.uploadMasterDirect(
                            fileURL: paired.fileURL,
                            filename: paired.filename,
                            mimeType: paired.mimeType,
                            createdAt: candidate.creationDate,
                            expectedSha256: paired.sha256,
                            isFavorite: candidate.isFavorite,
                            gpsLat: candidate.gpsLat,
                            gpsLng: candidate.gpsLng,
                            liveGroupId: effectiveGroupId,
                            assetRole: "paired_video",
                            contentIdentifier: effectiveContentId,
                            onProgress: { _ in }
                        )
                    }
                    if uploadMode == .s3Presigned {
                        do {
                            _ = try await apiClient.uploadMasterPresigned(
                                fileURL: paired.fileURL,
                                filename: paired.filename,
                                mimeType: paired.mimeType,
                                createdAt: candidate.creationDate,
                                expectedSha256: paired.sha256,
                                isFavorite: candidate.isFavorite,
                                gpsLat: candidate.gpsLat,
                                gpsLng: candidate.gpsLng,
                                liveGroupId: effectiveGroupId,
                                assetRole: "paired_video",
                                contentIdentifier: effectiveContentId,
                                onProgress: { _ in }
                            )
                        } catch APIClientError.httpError(501, _) {
                            try await uploadPairedDirect()
                        }
                    } else {
                        try await uploadPairedDirect()
                    }
                }
                if isLargeUpload, let largeUploadSemaphore {
                    await largeUploadSemaphore.release()
                }
                LocalProxyTracker.shared.recordSyncedAppleFavorite(masterHash: master.sha256, isFavorite: candidate.isFavorite)
            } catch {
                if isLargeUpload, let largeUploadSemaphore {
                    await largeUploadSemaphore.release()
                }
                await releaseCommitTurnIfNeeded()
                throw error
            }
        }

        // Step 3: Create lightweight proxy using `resolvedMasterHash` (preserves stored serverHash on restored originals)
        onStageChange(.creatingProxy)
        let effectiveMasterHash = resolvedMasterHash
        let proxy: GeneratedProxy
        let previewFileForServer: URL?
        let previewFormatForServer: String
        let videoProxyFileForServer: URL?

        if candidate.mediaType == .video {
            await videoSemaphore.acquire()
            do {
                proxy = try await ProxyGenerator.createVideoProxy(
                    from: master.fileURL,
                    maxPixelSize: maxPixelSize,
                    quality: quality,
                    masterHash: effectiveMasterHash
                )
                await videoSemaphore.release()
            } catch {
                await videoSemaphore.release()
                await releaseCommitTurnIfNeeded()
                throw error
            }
            previewFileForServer = proxy.posterFileURL
            previewFormatForServer = "jpeg"
            videoProxyFileForServer = proxy.fileURL
        } else {
            do {
                proxy = try ProxyGenerator.createProxy(
                    from: master.fileURL,
                    format: format,
                    maxPixelSize: maxPixelSize,
                    quality: quality,
                    masterHash: effectiveMasterHash
                )
            } catch {
                await releaseCommitTurnIfNeeded()
                throw error
            }
            previewFileForServer = proxy.fileURL
            previewFormatForServer = proxy.fileURL.pathExtension.lowercased() == "heic" ? "heic" : "jpeg"
            videoProxyFileForServer = nil
        }

        try? FileManager.default.removeItem(at: master.fileURL)
        defer {
            ProxyGenerator.cleanupTempFile(proxy.fileURL)
            ProxyGenerator.cleanupTempFile(proxy.posterFileURL)
        }

        // Step 4: Register proxy on server (include deviceProxySize for authoritative space-saved accounting)
        try? await apiClient.registerProxy(
            masterHash: effectiveMasterHash,
            proxyHash: proxy.sha256,
            assetId: candidate.id,
            proxyFileURL: previewFileForServer,
            proxyFormat: previewFormatForServer,
            videoProxyURL: videoProxyFileForServer,
            deviceProxySize: keepLocalProxy ? proxy.sizeBytes : nil
        )

        // Step 4b: Prepare `.device-proxies/` MIME type (actual deferred enqueue runs after Step 5
        // so `DeferredDeviceProxyQueue` receives the saved Apple Photos proxy `localIdentifier`
        // and never hoards multi-GB sandbox copies on offline/`503` retries).
        let deviceProxyMime: String = {
            if candidate.mediaType == .video { return "video/mp4" }
            let ext = proxy.fileURL.pathExtension.lowercased()
            if ext == "heic" { return "image/heic" }
            if ext == "heif" { return "image/heif" }
            if ext == "png" { return "image/png" }
            return "image/jpeg"
        }()
        let shouldEnqueueDeviceProxy = !(isTrackedRestoredOriginal && checkResult.hasProxy == true)
        let didUploadDeviceProxy = (checkResult.hasProxy == true)

        let tzIso = ISO8601DateFormatter()
        tzIso.timeZone = TimeZone.current
        tzIso.formatOptions = [.withInternetDateTime, .withTimeZone]
        let ymdFmt = DateFormatter()
        ymdFmt.locale = Locale(identifier: "en_US_POSIX")
        ymdFmt.timeZone = TimeZone.current
        ymdFmt.dateFormat = "yyyy-MM-dd"
        let nowISO = tzIso.string(from: Date())
        let photoDayStr = candidate.creationDate.map { ymdFmt.string(from: $0) } ?? ""
        let photoTakenISO = candidate.creationDate.map { tzIso.string(from: $0) }
        let posterSize: Int64? = {
            guard let previewURL = previewFileForServer,
                  let values = try? previewURL.resourceValues(forKeys: [.fileSizeKey]),
                  let size = values.fileSize else {
                return nil
            }
            return Int64(size)
        }()
        LocalProxySyncManager.shared.ingestConfirmedUpload(
            photo: ServerPhoto(
                hash: master.sha256,
                originalName: master.filename,
                size: master.sizeBytes,
                photoDate: photoDayStr,
                takenAt: photoTakenISO,
                uploadedAt: nowISO,
                savedPath: checkResult.savedPath ?? master.filename,
                hasProxy: true,
                hasPreview: previewFileForServer != nil,
                proxyHash: proxy.sha256,
                proxySize: candidate.mediaType == .video ? posterSize : proxy.sizeBytes,
                hasVideoProxy: candidate.mediaType == .video,
                videoProxySize: candidate.mediaType == .video ? proxy.sizeBytes : nil,
                keepOriginalOnDevice: false,
                isFavorite: candidate.isFavorite,
                gpsLat: candidate.gpsLat,
                gpsLng: candidate.gpsLng,
                hasDeviceProxy: didUploadDeviceProxy,
                deviceProxySize: didUploadDeviceProxy ? proxy.sizeBytes : nil,
                deviceProxyMime: didUploadDeviceProxy ? deviceProxyMime : nil,
                isLivePhoto: livePairedVideo != nil,
                pairedVideoHash: livePairedVideo?.sha256
            ),
            baseURL: normalizedBaseURL,
            apiKey: cacheScopeKey
        )

        // Step 5: Save compressed proxy to iPhone Photos FIRST (serialized for photolibraryd stability)
        // so we never duplicate the same proxy into the app's LocalProxyStore sandbox.
        let savedBytes = keepLocalProxy
            ? max(0, master.sizeBytes - proxy.sizeBytes)
            : master.sizeBytes

        var savedInApplePhotos = false
        var savedProxyAssetId: String? = nil
        if keepLocalProxy {
            onStageChange(.replacingInPhotos)
            let canCommit: Bool
            if let commitGate, let commitIndex {
                canCommit = await commitGate.waitForTurn(commitIndex)
            } else {
                canCommit = true
            }
            if !canCommit {
                await releaseCommitTurnIfNeeded()
                throw CancellationError()
            }
            await photosSaveSemaphore.acquire()
            if let existingProxyId = PhotoLibraryService.findExistingProxyAssetId(
                forMasterHash: effectiveMasterHash,
                nearCreationDate: candidate.creationDate
            ) {
                tracker.markAsProxy(
                    assetId: existingProxyId,
                    proxySha256: proxy.sha256,
                    masterHash: effectiveMasterHash,
                    originalName: master.filename,
                    masterSizeBytes: master.sizeBytes,
                    localProxySizeBytes: proxy.sizeBytes
                )
                savedProxyAssetId = existingProxyId
                savedInApplePhotos = true
                await photosSaveSemaphore.release()
                await releaseCommitTurnIfNeeded()
            } else {
                let newAssetId: String
                do {
                    newAssetId = try await photoService.saveCompressedProxyToPhotosAsync(
                        originalAsset: candidate.asset,
                        mediaType: candidate.mediaType,
                        proxyFileURL: proxy.fileURL,
                        masterHash: effectiveMasterHash,
                        beforeReleaseSuppression: { createdId in
                            if createdId != candidate.id {
                                tracker.markAsProxy(
                                    assetId: createdId,
                                    proxySha256: proxy.sha256,
                                    masterHash: effectiveMasterHash,
                                    originalName: master.filename,
                                    masterSizeBytes: master.sizeBytes,
                                    localProxySizeBytes: proxy.sizeBytes
                                )
                            }
                        }
                    )
                    await photosSaveSemaphore.release()
                    await releaseCommitTurnIfNeeded()
                } catch {
                    await photosSaveSemaphore.release()
                    await releaseCommitTurnIfNeeded()
                    throw error
                }

                if newAssetId != candidate.id {
                    tracker.markAsProxy(
                        assetId: newAssetId,
                        proxySha256: proxy.sha256,
                        masterHash: effectiveMasterHash,
                        originalName: master.filename,
                        masterSizeBytes: master.sizeBytes,
                        localProxySizeBytes: proxy.sizeBytes
                    )
                    savedProxyAssetId = newAssetId
                    savedInApplePhotos = true
                }
            }
        } else {
            await releaseCommitTurnIfNeeded()
            tracker.markMasterHandledForPhotos(master.sha256)
        }

        // Enqueue `.device-proxies/` upload now that we know `savedProxyAssetId` in Apple Photos.
        if shouldEnqueueDeviceProxy {
            DeferredDeviceProxyQueue.shared.enqueue(
                masterHash: effectiveMasterHash,
                sourceFileURL: proxy.fileURL,
                mimeType: deviceProxyMime,
                filename: proxy.fileURL.lastPathComponent,
                proxyLocalIdentifier: savedProxyAssetId,
                apiClient: apiClient
            )
        }

        // Only write a lightweight preview to LocalProxyStore if keepLocalProxy is OFF (or Photos save failed)
        // AND no live original/proxy PHAsset exists in Apple Photos (e.g. Backup-Only keeps original in Photos).
        if !savedInApplePhotos && !tracker.hasAnyLiveGalleryAsset(forMasterHash: master.sha256) {
            if let previewURL = previewFileForServer {
                LocalProxyStore.shared.copyPreviewFile(from: previewURL, forHash: master.sha256)
            }
        }

        return .backedUp(
            BackupPipelineOutcome(
                masterSha256: master.sha256,
                masterBytes: master.sizeBytes,
                proxyBytes: proxy.sizeBytes,
                savedBytes: savedBytes,
                filename: master.filename
            )
        )
    }
}

enum GalleryMediaKind: Sendable {
    case proxy
    case originalBackedUp
    case originalUnbacked
    case unknown
}

struct GalleryProxyInspectionItem: Identifiable, Sendable {
    let id: String
    let assetId: String?
    let displayName: String
    let isVideo: Bool
    let localSizeBytes: Int64
    let kind: GalleryMediaKind
    let signals: [String]
    let masterHash: String?
    let proxySha256: String?
    let originalName: String?
    let originalSizeBytes: Int64?
    let isProtectedOriginal: Bool
    let hasServerProxy: Bool
}

struct CandidateDeepCheckMatch: Sendable {
    let isProxy: Bool
    let isMaster: Bool
    let masterHash: String?
    let proxySha256: String?
    let originalName: String?
    let originalSizeBytes: Int64?
    let isProtectedOriginal: Bool
    let signal: String
}

/// Multi-signal detector for native iPhone Photos items:
/// 1. LocalProxyTracker
/// 2. PHOTOHUB_PROXY_ filename tag
/// 3. Embedded EXIF / QuickTime PhotoHubProxy:<masterHash> metadata
/// 4. SHA-256 against cached ServerPhotos and POST /api/check/batch
enum GalleryProxyDetector {
    private static let autoDeepScanMaxBytes: Int64 = 5 * 1024 * 1024
    private static let autoDeepScanLimit: Int = 150

    static func enrichCandidatesWithServer(
        candidates: [PhotoCandidate],
        tracker: LocalProxyTracker,
        client: PhotoHubAPIClient,
        cachedServerPhotos: [ServerPhoto]
    ) async -> [String: CandidateDeepCheckMatch] {
        let eligible = candidates.filter {
            $0.state == .pending &&
            !$0.isVideo &&
            $0.estimatedBytes <= autoDeepScanMaxBytes
        }.prefix(autoDeepScanLimit)
        guard !eligible.isEmpty else { return [:] }

        var serverByHash: [String: ServerPhoto] = [:]
        var serverByProxyHash: [String: ServerPhoto] = [:]
        for p in cachedServerPhotos {
            serverByHash[p.hash.lowercased()] = p
            if let ph = p.proxyHash, !ph.isEmpty {
                serverByProxyHash[ph.lowercased()] = p
            }
        }

        var candidateToSha: [(PhotoCandidate, String)] = []
        candidateToSha.reserveCapacity(eligible.count)
        for cand in eligible {
            guard !Task.isCancelled else { break }
            if let data = PhotoLibraryService.readLocalImageDataIfCached(for: cand.asset, maxBytes: autoDeepScanMaxBytes) {
                let digest = SHA256.hash(data: data)
                let sha = digest.map { String(format: "%02x", $0) }.joined()
                candidateToSha.append((cand, sha))
            }
        }
        guard !candidateToSha.isEmpty else { return [:] }

        var unknownHashes: [String] = []
        var matches: [String: CandidateDeepCheckMatch] = [:]

        for (cand, sha) in candidateToSha {
            let trackedMaster = tracker.masterHash(forProxySha256: sha)
            let cachedByProxy = serverByProxyHash[sha]
            if tracker.isKnownProxy(sha256: sha) || trackedMaster != nil || cachedByProxy != nil {
                let mHash = trackedMaster ?? cachedByProxy?.hash
                let linkedServer = mHash.flatMap { serverByHash[$0.lowercased()] } ?? cachedByProxy
                tracker.markAsProxy(
                    assetId: cand.id,
                    proxySha256: sha,
                    masterHash: mHash,
                    originalName: linkedServer?.originalName ?? cand.filename
                )
                matches[cand.id] = CandidateDeepCheckMatch(
                    isProxy: true,
                    isMaster: false,
                    masterHash: mHash,
                    proxySha256: sha,
                    originalName: linkedServer?.originalName,
                    originalSizeBytes: linkedServer?.size,
                    isProtectedOriginal: linkedServer?.isProtectedOriginal ?? false,
                    signal: "Local / Server Proxy Hash"
                )
            } else {
                unknownHashes.append(sha)
            }
        }

        if !unknownHashes.isEmpty,
           let batchResults = try? await client.checkHashesBatch(unknownHashes) {
            for (cand, sha) in candidateToSha where matches[cand.id] == nil {
                guard let check = batchResults[sha], check.exists else { continue }
                let resolvedMaster = (check.masterHash ?? sha)
                let linkedServer = serverByHash[resolvedMaster.lowercased()]
                if check.isProxy == true {
                    tracker.markAsProxy(
                        assetId: cand.id,
                        proxySha256: sha,
                        masterHash: resolvedMaster,
                        originalName: linkedServer?.originalName ?? cand.filename
                    )
                    matches[cand.id] = CandidateDeepCheckMatch(
                        isProxy: true,
                        isMaster: false,
                        masterHash: resolvedMaster,
                        proxySha256: sha,
                        originalName: linkedServer?.originalName,
                        originalSizeBytes: linkedServer?.size,
                        isProtectedOriginal: (check.keepOriginalOnDevice == true) || (check.isProtectedOriginal == true),
                        signal: "Server SHA-256"
                    )
                } else if check.isMaster == true {
                    let prot = (check.keepOriginalOnDevice == true) || (check.isProtectedOriginal == true)
                    if prot {
                        tracker.markRestoredOriginal(assetId: cand.id, masterHash: resolvedMaster)
                    }
                    matches[cand.id] = CandidateDeepCheckMatch(
                        isProxy: false,
                        isMaster: true,
                        masterHash: resolvedMaster,
                        proxySha256: nil,
                        originalName: linkedServer?.originalName ?? cand.filename,
                        originalSizeBytes: linkedServer?.size,
                        isProtectedOriginal: prot,
                        signal: "Server SHA-256"
                    )
                }
            }
        }

        return matches
    }

    static func inspectPickedItems(
        _ items: [PickedMediaResult],
        client: PhotoHubAPIClient,
        tracker: LocalProxyTracker,
        cachedServerPhotos: [ServerPhoto],
        isSignedIn: Bool
    ) async -> [GalleryProxyInspectionItem] {
        guard !items.isEmpty else { return [] }

        var hashByServer: [String: ServerPhoto] = [:]
        var prefixByServer: [String: ServerPhoto] = [:]
        var proxyHashByServer: [String: ServerPhoto] = [:]
        for p in cachedServerPhotos {
            hashByServer[p.hash.lowercased()] = p
            let prefix = ProxyGenerator.proxyPrefixTag(forMasterHash: p.hash)
            if prefix.count >= 8 {
                prefixByServer[prefix] = p
            }
            if let ph = p.proxyHash, !ph.isEmpty {
                proxyHashByServer[ph.lowercased()] = p
            }
        }

        struct Draft {
            let id: String
            let assetId: String?
            let displayName: String
            let isVideo: Bool
            let localSize: Int64
            var signals: [String]
            var masterHash: String?
            var proxySha: String?
            var prefixHint: String?
            var isTrackedProxy: Bool
            var isTrackedRestored: Bool
        }

        let photoService = PhotoLibraryService()
        var drafts: [Draft] = []
        drafts.reserveCapacity(items.count)

        for (index, item) in items.enumerated() {
            let copiedURL = item.copiedFileURL
            defer {
                if let copiedURL {
                    try? FileManager.default.removeItem(at: copiedURL)
                }
            }

            let asset: PHAsset? = {
                guard let assetId = item.assetId else { return nil }
                return PHAsset.fetchAssets(withLocalIdentifiers: [assetId], options: nil).firstObject
            }()

            var displayName = copiedURL?.lastPathComponent ?? "Media_\(index + 1)"
            var signals: [String] = []
            var masterHash: String?
            var isTrackedProxy = false
            var isTrackedRestored = false
            var prefixHint: String?

            if let assetId = item.assetId {
                if tracker.isRestoredOriginal(assetId: assetId) {
                    isTrackedRestored = true
                }
                if let match = tracker.masterLookup(forAssetId: assetId) {
                    isTrackedProxy = true
                    masterHash = match.masterHash
                    if let name = match.originalName, !name.isEmpty {
                        displayName = name
                    }
                    signals.append("Local Tracker")
                } else if tracker.isKnownProxy(assetId: assetId) {
                    isTrackedProxy = true
                    signals.append("Local Tracker")
                }
            }

            if let asset, let proxyMatch = PhotoLibraryService.proxyHashPrefixFromAssetResources(asset) {
                prefixHint = proxyMatch.prefix
                displayName = proxyMatch.filename
                signals.append("Filename Tag")
                if masterHash == nil {
                    masterHash = prefixByServer[proxyMatch.prefix]?.hash
                }
            } else if let urlName = copiedURL?.lastPathComponent,
                      let prefix = ProxyGenerator.extractMasterHashPrefix(fromProxyFilename: urlName) {
                prefixHint = prefix
                signals.append("Filename Tag")
                if masterHash == nil {
                    masterHash = prefixByServer[prefix]?.hash
                }
            }

            var exportedTempURL: URL?
            defer {
                if let exportedTempURL {
                    try? FileManager.default.removeItem(at: exportedTempURL)
                }
            }

            var localSize: Int64 = 0
            var inspectionURL: URL? = copiedURL
            var sha: String?

            if let url = copiedURL,
               let vals = try? url.resourceValues(forKeys: [.fileSizeKey]),
               let sz = vals.fileSize, sz > 0 {
                localSize = Int64(sz)
                sha = try? ProxyGenerator.computeFileSHA256(url: url).lowercased()
            } else if let asset, let exported = try? await photoService.exportOriginalMasterAsync(for: asset) {
                exportedTempURL = exported.fileURL
                inspectionURL = exported.fileURL
                localSize = exported.sizeBytes
                sha = exported.sha256.lowercased()
                if displayName.hasPrefix("Media_") {
                    displayName = exported.filename
                }
            } else if let asset {
                localSize = PhotoLibraryService.estimateBytes(for: asset)
            }

            if let inspectionURL,
               let embedded = await ProxyGenerator.extractEmbeddedProxyMasterHash(
                   fromFileURL: inspectionURL,
                   isVideo: item.isVideo
               ) {
                let sig = item.isVideo ? "Video Metadata" : "EXIF Metadata"
                if !signals.contains(sig) { signals.append(sig) }
                if embedded.count == 64 {
                    masterHash = embedded.lowercased()
                } else {
                    if prefixHint == nil { prefixHint = embedded }
                    if masterHash == nil { masterHash = prefixByServer[embedded]?.hash }
                }
            }

            if let sha {
                let trackedBySha = tracker.masterHash(forProxySha256: sha)
                let cachedBySha = proxyHashByServer[sha]
                if tracker.isKnownProxy(sha256: sha) || trackedBySha != nil || cachedBySha != nil {
                    isTrackedProxy = true
                    if !signals.contains("Local Proxy Hash") {
                        signals.append("Local Proxy Hash")
                    }
                    masterHash = masterHash ?? trackedBySha ?? cachedBySha?.hash
                }
            }

            let rowId = item.assetId ?? sha ?? "\(index)_\(displayName)"
            drafts.append(Draft(
                id: rowId,
                assetId: item.assetId,
                displayName: displayName,
                isVideo: item.isVideo,
                localSize: localSize,
                signals: signals,
                masterHash: masterHash,
                proxySha: sha,
                prefixHint: prefixHint,
                isTrackedProxy: isTrackedProxy,
                isTrackedRestored: isTrackedRestored
            ))
        }

        let allShas = drafts.compactMap(\.proxySha)
        let batchResults: [String: CheckResponse]
        let serverOnline: Bool
        if isSignedIn && !allShas.isEmpty {
            do {
                batchResults = try await client.checkHashesBatch(allShas)
                serverOnline = true
            } catch {
                batchResults = [:]
                serverOnline = false
            }
        } else {
            batchResults = [:]
            serverOnline = false
        }

        return drafts.map { d in
            let check = d.proxySha.flatMap { batchResults[$0] }
            let hasLocalProxySignal = d.isTrackedProxy || !d.signals.isEmpty
            let serverSaysProxy = (check?.isProxy == true)
            let resolvedMaster = (d.masterHash ?? check?.masterHash)?.lowercased()
            let linkedServer = resolvedMaster.flatMap { hashByServer[$0] }
                ?? d.prefixHint.flatMap { prefixByServer[$0] }
                ?? d.proxySha.flatMap { proxyHashByServer[$0] }

            var signals = d.signals
            let kind: GalleryMediaKind
            let isProtected = (check?.keepOriginalOnDevice == true) || (check?.isProtectedOriginal == true) || d.isTrackedRestored
            let hasServerProxy = (check?.hasProxy == true) || (linkedServer?.hasProxy == true)

            if serverSaysProxy || hasLocalProxySignal {
                if serverSaysProxy && !signals.contains("Server SHA-256") {
                    signals.append("Server SHA-256")
                }
                kind = .proxy
                if let assetId = d.assetId {
                    tracker.markAsProxy(
                        assetId: assetId,
                        proxySha256: d.proxySha ?? "",
                        masterHash: resolvedMaster ?? linkedServer?.hash,
                        originalName: linkedServer?.originalName ?? d.displayName
                    )
                }
            } else if check?.isMaster == true || d.isTrackedRestored {
                if check?.isMaster == true && !signals.contains("Server SHA-256") {
                    signals.append("Server SHA-256")
                }
                if d.isTrackedRestored && !signals.contains("Restored Original") {
                    signals.append("Restored Original")
                }
                kind = .originalBackedUp
            } else if serverOnline {
                kind = .originalUnbacked
            } else {
                kind = .unknown
            }

            let finalMaster = resolvedMaster ?? linkedServer?.hash ?? (kind == .originalBackedUp ? d.proxySha : nil)
            return GalleryProxyInspectionItem(
                id: d.id,
                assetId: d.assetId,
                displayName: d.displayName,
                isVideo: d.isVideo,
                localSizeBytes: d.localSize,
                kind: kind,
                signals: signals,
                masterHash: finalMaster,
                proxySha256: d.proxySha,
                originalName: linkedServer?.originalName ?? d.displayName,
                originalSizeBytes: linkedServer?.size,
                isProtectedOriginal: isProtected,
                hasServerProxy: hasServerProxy
            )
        }
    }
}
