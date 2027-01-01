import AVFoundation
import CoreLocation
import Foundation
import ImageIO
import Photos
import UIKit
import UniformTypeIdentifiers

enum PhotoLibraryError: LocalizedError {
    case permissionDenied
    case noOriginalResourceFound
    case proxyReplacementFailed(String)
    case livePhotoPairedVideoMissing(String)

    var errorDescription: String? {
        switch self {
        case .permissionDenied:
            return "Photo library read/write permission is required."
        case .noOriginalResourceFound:
            return "Could not locate original photo resource."
        case .proxyReplacementFailed(let msg):
            return msg
        case .livePhotoPairedVideoMissing(let msg):
            return msg
        }
    }
}

enum RestoreMediaMode: Sendable {
    case original
    case bulkProxy(restoreLiveAsLive: Bool = true)
}

struct RestoreMediaOutcome: Sendable {
    let localIdentifier: String
    let savedBytes: Int64
    let restoredAsLivePhoto: Bool
    let restoredAsProxy: Bool
    let updatedPhoto: ServerPhoto?
    let skippedPendingProxy: Bool
}

struct ExportedMaster {
    let fileURL: URL
    let sha256: String
    let sizeBytes: Int64
    let filename: String
    let mimeType: String
}

struct ExportedLivePairedVideo {
    let liveGroupId: String
    let contentIdentifier: String?
    let fileURL: URL
    let sha256: String
    let sizeBytes: Int64
    let filename: String
    let mimeType: String
}

struct BackupReconciliationBreakdown: Equatable, Sendable {
    let foundOnPhone: Int
    let safelyBackedUp: Int
    let finishingOrWaiting: Int
    let matchedDuplicates: Int
    let skippedHiddenCount: Int
    let isLimitedAccess: Bool
    let failedCount: Int

    var skippedCount: Int {
        skippedHiddenCount
    }

    var skippedSummary: String? {
        var parts: [String] = []
        if skippedHiddenCount > 0 {
            parts.append("\(skippedHiddenCount) in Hidden album")
        }
        if isLimitedAccess {
            parts.append("Limited Photos Access enabled")
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    static let empty = BackupReconciliationBreakdown(
        foundOnPhone: 0,
        safelyBackedUp: 0,
        finishingOrWaiting: 0,
        matchedDuplicates: 0,
        skippedHiddenCount: 0,
        isLimitedAccess: false,
        failedCount: 0
    )
}

enum PhotoDeleteOutcome {
    case deleted([String])
    case cancelledByUser
}

final class PhotoLibraryService {
    static let galleryWriteSemaphore = AsyncSemaphore(value: 1)

    func requestAuthorization(completion: @escaping (PHAuthorizationStatus) -> Void) {
        let current = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        if current == .authorized || current == .limited {
            DispatchQueue.main.async { completion(current) }
            return
        }
        PHPhotoLibrary.requestAuthorization(for: .readWrite) { status in
            DispatchQueue.main.async { completion(status) }
        }
    }

    /// Reads the original filename and byte size stored in Photos SQLite/CoreData without downloading iCloud media bytes.
    static func inspectAssetResourcesWithSize(
        for asset: PHAsset
    ) -> (proxyMatch: (prefix: String, filename: String)?, originalFilename: String?, fileSizeBytes: Int64?) {
        let resources = PHAssetResource.assetResources(for: asset)
        var primaryFilename: String?
        var fallbackFilename: String?
        var fileSizeBytes: Int64?
        for resource in resources {
            let name = resource.originalFilename.trimmingCharacters(in: .whitespacesAndNewlines)
            if let prefix = ProxyGenerator.extractMasterHashPrefix(fromProxyFilename: name) {
                return ((prefix, name), name, nil)
            }
            if fileSizeBytes == nil,
               resource.type == .photo || resource.type == .video || resource.type == .fullSizePhoto || resource.type == .fullSizeVideo,
               let num = resource.value(forKey: "fileSize") as? NSNumber,
               num.int64Value > 0 {
                fileSizeBytes = num.int64Value
            }
            guard !name.isEmpty else { continue }
            if resource.type == .photo || resource.type == .video {
                if primaryFilename == nil { primaryFilename = name }
            } else if resource.type == .fullSizePhoto || resource.type == .fullSizeVideo {
                fallbackFilename = name
            } else if fallbackFilename == nil {
                fallbackFilename = name
            }
        }
        return (nil, primaryFilename ?? fallbackFilename, fileSizeBytes)
    }

    /// Reads the original filename stored in Photos SQLite/CoreData without downloading iCloud media bytes.
    static func inspectAssetResources(
        for asset: PHAsset
    ) -> (proxyMatch: (prefix: String, filename: String)?, originalFilename: String?) {
        let full = inspectAssetResourcesWithSize(for: asset)
        return (full.proxyMatch, full.originalFilename)
    }

    static func proxyHashPrefixFromAssetResources(_ asset: PHAsset) -> (prefix: String, filename: String)? {
        inspectAssetResources(for: asset).proxyMatch
    }

    enum CompressedProxyDeleteResult: Sendable {
        case deleted(Int)
        case cancelledByUser
        case noPermission
        case failed(String)
    }

    /// Scans local Photos metadata (zero iCloud download) for all synced or locally created
    /// `PHOTOHUB_PROXY_<prefix>` assets, returning `prefix16 -> [PHAsset.localIdentifier]`.
    static func scanAllProxyPrefixesInPhotos() -> [String: [String]] {
        let auth = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard auth == .authorized || auth == .limited else {
            return [:]
        }
        let fetchOptions = PHFetchOptions()
        fetchOptions.predicate = NSPredicate(
            format: "mediaType == %d OR mediaType == %d",
            PHAssetMediaType.image.rawValue,
            PHAssetMediaType.video.rawValue
        )
        let assets = PHAsset.fetchAssets(with: fetchOptions)
        var map: [String: [String]] = [:]
        for i in 0..<assets.count {
            autoreleasepool {
                let asset = assets.object(at: i)
                if let match = proxyHashPrefixFromAssetResources(asset) {
                    map[match.prefix, default: []].append(asset.localIdentifier)
                }
            }
        }
        return map
    }

    /// Scans local Photos metadata (zero iCloud download) for any synced or locally created
    /// `PHOTOHUB_PROXY_<prefix>` assets, returning `prefix16 -> PHAsset.localIdentifier`.
    static func scanExistingProxyPrefixesInPhotos() -> [String: String] {
        scanAllProxyPrefixesInPhotos().compactMapValues { $0.first }
    }

    private static let originalDayKeyFormatter: DateFormatter = {
        let f = DateFormatter()
        f.calendar = Calendar(identifier: .gregorian)
        f.timeZone = TimeZone(secondsFromGMT: 0)
        f.dateFormat = "yyyy-MM-dd"
        return f
    }()

    private static func normalizeFilenameStem(_ rawName: String) -> String {
        let base = URL(fileURLWithPath: rawName).lastPathComponent
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        let noExt = (base as NSString).deletingPathExtension
        let cleaned = noExt.replacingOccurrences(
            of: #"(?:\s*\(\d+\)|\s+copy|\s*-\s*copy)$"#,
            with: "",
            options: .regularExpression
        )
        return cleaned.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func resourceFileSizeBytes(for asset: PHAsset) -> Int64? {
        let resources = PHAssetResource.assetResources(for: asset)
        for resource in resources where resource.type == .photo || resource.type == .video || resource.type == .fullSizePhoto || resource.type == .fullSizeVideo {
            if let num = resource.value(forKey: "fileSize") as? NSNumber, num.int64Value > 0 {
                return num.int64Value
            }
        }
        return nil
    }

    /// Builds normalized lookup keys (`sz:base|size`, `szs:stem|size`, `szd:kind|size|day`, `dt:base|day`, `dts:stem|day`)
    /// for deduplicating against originals already sitting in Apple Photos (zero iCloud download),
    /// handling HEIC/JPG re-extensions, timezone boundary shifts, and duplicate filename suffixes.
    static func originalMatchKeys(
        filename: String,
        creationDate: Date?,
        sizeBytes: Int64? = nil,
        isVideo: Bool? = nil
    ) -> [String] {
        let base = URL(fileURLWithPath: filename).lastPathComponent
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        guard !base.isEmpty, !base.hasPrefix(ProxyGenerator.proxyFilenamePrefix.lowercased()) else {
            return []
        }
        let stem = normalizeFilenameStem(base)
        var keys: [String] = []
        if let sizeBytes, sizeBytes > 0 {
            keys.append("sz:\(base)|\(sizeBytes)")
            if !stem.isEmpty {
                keys.append("szs:\(stem)|\(sizeBytes)")
            }
        }
        if let creationDate {
            let dayStr = originalDayKeyFormatter.string(from: creationDate)
            let prevDayStr = Calendar(identifier: .gregorian).date(byAdding: .day, value: -1, to: creationDate)
                .map { originalDayKeyFormatter.string(from: $0) }
            let nextDayStr = Calendar(identifier: .gregorian).date(byAdding: .day, value: 1, to: creationDate)
                .map { originalDayKeyFormatter.string(from: $0) }
            let dayList = [dayStr, prevDayStr, nextDayStr].compactMap { $0 }

            if let sizeBytes, sizeBytes > 0, let isVideo {
                let kind = isVideo ? "v" : "i"
                for d in dayList {
                    keys.append("szd:\(kind)|\(sizeBytes)|\(d)")
                }
            }
            for d in dayList {
                keys.append("dt:\(base)|\(d)")
                if !stem.isEmpty {
                    keys.append("dts:\(stem)|\(d)")
                }
            }
        } else {
            keys.append("nm:\(base)")
            if !stem.isEmpty {
                keys.append("nms:\(stem)")
            }
        }
        return keys
    }

    /// Scans local Apple Photos metadata (zero iCloud download) for existing non-proxy originals,
    /// returning `matchKey -> PHAsset.localIdentifier` so proxies and restores never duplicate originals.
    /// Pass `aroundDate` to restrict the fetch to a narrow ±36h window for instant single-photo duplicate checks.
    static func scanExistingOriginalMapInPhotos(aroundDate: Date? = nil) -> [String: String] {
        let auth = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard auth == .authorized || auth == .limited else { return [:] }

        let tracker = LocalProxyTracker.shared
        let options = PHFetchOptions()
        options.includeHiddenAssets = false
        if let aroundDate {
            let start = aroundDate.addingTimeInterval(-36 * 3600)
            let end = aroundDate.addingTimeInterval(36 * 3600)
            options.predicate = NSPredicate(
                format: "creationDate >= %@ AND creationDate <= %@",
                start as NSDate,
                end as NSDate
            )
        }
        let assets = PHAsset.fetchAssets(with: options)
        var map: [String: String] = [:]
        map.reserveCapacity(assets.count * 3)

        for i in 0..<assets.count {
            autoreleasepool {
                let asset = assets.object(at: i)
                if tracker.isKnownProxy(assetId: asset.localIdentifier) { return }
                let info = inspectAssetResourcesWithSize(for: asset)
                guard info.proxyMatch == nil, let name = info.originalFilename else { return }
                let base = URL(fileURLWithPath: name).lastPathComponent
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                    .lowercased()
                guard !base.isEmpty else { return }
                let stem = normalizeFilenameStem(base)
                let sizeBytes = info.fileSizeBytes
                let kind = (asset.mediaType == .video) ? "v" : "i"
                let localId = asset.localIdentifier

                if let sizeBytes, sizeBytes > 0 {
                    if map["sz:\(base)|\(sizeBytes)"] == nil { map["sz:\(base)|\(sizeBytes)"] = localId }
                    if !stem.isEmpty && map["szs:\(stem)|\(sizeBytes)"] == nil {
                        map["szs:\(stem)|\(sizeBytes)"] = localId
                    }
                }
                if let created = asset.creationDate {
                    let dayStr = originalDayKeyFormatter.string(from: created)
                    if let sizeBytes, sizeBytes > 0 {
                        let szdKey = "szd:\(kind)|\(sizeBytes)|\(dayStr)"
                        if map[szdKey] == nil { map[szdKey] = localId }
                    }
                    let datedKey = "dt:\(base)|\(dayStr)"
                    if map[datedKey] == nil { map[datedKey] = localId }
                    if !stem.isEmpty {
                        let stemDatedKey = "dts:\(stem)|\(dayStr)"
                        if map[stemDatedKey] == nil { map[stemDatedKey] = localId }
                    }
                }
                if map["nm:\(base)"] == nil { map["nm:\(base)"] = localId }
                if !stem.isEmpty && map["nms:\(stem)"] == nil { map["nms:\(stem)"] = localId }
            }
        }
        return map
    }

    /// Checks whether a server photo already has a matching non-proxy original physically in Apple Photos.
    /// Pass `precomputedOriginalMap` during batch restores to avoid O(N²) full-library PhotoKit rescans.
    static func findMatchingOriginalAssetIdInPhotos(
        for photo: ServerPhoto,
        precomputedOriginalMap: [String: String]? = nil
    ) -> String? {
        let keys = originalMatchKeys(
            filename: photo.originalName,
            creationDate: photo.parsedCreationDate,
            sizeBytes: photo.size > 0 ? photo.size : nil,
            isVideo: photo.isVideo
        )
        guard !keys.isEmpty else { return nil }
        let existing: [String: String]
        if let precomputedOriginalMap {
            existing = precomputedOriginalMap
        } else if let targetDate = photo.parsedCreationDate {
            // Fast ±36h windowed query inspects ~10 assets instead of scanning tens of thousands of photos
            existing = scanExistingOriginalMapInPhotos(aroundDate: targetDate)
        } else {
            existing = scanExistingOriginalMapInPhotos()
        }
        for key in keys {
            if let found = existing[key] {
                return found
            }
        }
        return nil
    }

    /// Verifies that `localIdentifier` still exists in Apple Photos and is a genuine full-resolution
    /// original (not a tiny compressed PhotoHub proxy).
    static func isLiveNonProxyOriginalAsset(
        localIdentifier: String,
        expectedOriginalSize: Int64 = 0
    ) -> Bool {
        let cleanId = localIdentifier.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty else { return false }
        let tracker = LocalProxyTracker.shared
        guard !tracker.isKnownProxy(assetId: cleanId) else { return false }
        let fetched = PHAsset.fetchAssets(withLocalIdentifiers: [cleanId], options: nil)
        guard let asset = fetched.firstObject else { return false }
        let info = inspectAssetResourcesWithSize(for: asset)
        if info.proxyMatch != nil {
            return false
        }
        if expectedOriginalSize > 0,
           let localBytes = info.fileSizeBytes,
           localBytes > 0,
           localBytes < 600 * 1024,
           localBytes * 5 < expectedOriginalSize {
            return false
        }
        return true
    }

    /// Checks if a live full-resolution original (never a compressed proxy) for `photo` already exists
    /// in Apple Photos, so Restore never inserts a duplicate original copy.
    static func findExistingLiveOriginalAssetId(
        for photo: ServerPhoto,
        precomputedOriginalMap: [String: String]? = nil
    ) -> String? {
        let tracker = LocalProxyTracker.shared
        if let restoredId = tracker.liveRestoredAssetId(forMasterHash: photo.hash),
           isLiveNonProxyOriginalAsset(localIdentifier: restoredId, expectedOriginalSize: photo.size) {
            return restoredId
        }
        if let uploadedId = tracker.liveUploadedOriginalAssetId(forMasterHash: photo.hash),
           isLiveNonProxyOriginalAsset(localIdentifier: uploadedId, expectedOriginalSize: photo.size) {
            return uploadedId
        }
        if let matchedId = findMatchingOriginalAssetIdInPhotos(for: photo, precomputedOriginalMap: precomputedOriginalMap),
           isLiveNonProxyOriginalAsset(localIdentifier: matchedId, expectedOriginalSize: photo.size) {
            return matchedId
        }
        return nil
    }

    /// Single-pass metadata scan of Apple Photos returning BOTH `proxyPrefixes` (`prefix16 -> localId`)
    /// and `originalsMap` (`matchKey -> localId`) with only ONE `PHAsset.fetchAssets` and ONE
    /// `PHAssetResource.assetResources(for:)` call per asset (2x-4x faster than separate scans).
    static func scanGalleryMetadataSinglePass() -> (proxyPrefixes: [String: String], originalsMap: [String: String]) {
        let auth = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard auth == .authorized || auth == .limited else { return ([:], [:]) }

        let tracker = LocalProxyTracker.shared
        let options = PHFetchOptions()
        options.includeHiddenAssets = false
        options.predicate = NSPredicate(
            format: "mediaType == %d OR mediaType == %d",
            PHAssetMediaType.image.rawValue,
            PHAssetMediaType.video.rawValue
        )
        let assets = PHAsset.fetchAssets(with: options)
        var proxyPrefixes: [String: String] = [:]
        var originalsMap: [String: String] = [:]
        originalsMap.reserveCapacity(assets.count * 3)

        for i in 0..<assets.count {
            autoreleasepool {
                let asset = assets.object(at: i)
                let localId = asset.localIdentifier
                let info = inspectAssetResourcesWithSize(for: asset)
                if let proxyMatch = info.proxyMatch {
                    if proxyPrefixes[proxyMatch.prefix] == nil {
                        proxyPrefixes[proxyMatch.prefix] = localId
                    }
                    return
                }
                if tracker.isKnownProxy(assetId: localId) { return }
                guard let name = info.originalFilename else { return }
                let base = URL(fileURLWithPath: name).lastPathComponent
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                    .lowercased()
                guard !base.isEmpty else { return }
                let stem = normalizeFilenameStem(base)
                let sizeBytes = info.fileSizeBytes
                let kind = (asset.mediaType == .video) ? "v" : "i"

                if let sizeBytes, sizeBytes > 0 {
                    if originalsMap["sz:\(base)|\(sizeBytes)"] == nil { originalsMap["sz:\(base)|\(sizeBytes)"] = localId }
                    if !stem.isEmpty && originalsMap["szs:\(stem)|\(sizeBytes)"] == nil {
                        originalsMap["szs:\(stem)|\(sizeBytes)"] = localId
                    }
                }
                if let created = asset.creationDate {
                    let dayStr = originalDayKeyFormatter.string(from: created)
                    if let sizeBytes, sizeBytes > 0 {
                        let szdKey = "szd:\(kind)|\(sizeBytes)|\(dayStr)"
                        if originalsMap[szdKey] == nil { originalsMap[szdKey] = localId }
                    }
                    let datedKey = "dt:\(base)|\(dayStr)"
                    if originalsMap[datedKey] == nil { originalsMap[datedKey] = localId }
                    if !stem.isEmpty {
                        let stemDatedKey = "dts:\(stem)|\(dayStr)"
                        if originalsMap[stemDatedKey] == nil { originalsMap[stemDatedKey] = localId }
                    }
                }
                if originalsMap["nm:\(base)"] == nil { originalsMap["nm:\(base)"] = localId }
                if !stem.isEmpty && originalsMap["nms:\(stem)"] == nil { originalsMap["nms:\(stem)"] = localId }
            }
        }
        return (proxyPrefixes, originalsMap)
    }

    private static let reconcileStateLock = NSLock()
    private static var lastReconcileAt: Date = .distantPast

    /// Reconciles server photos against local Apple Photos metadata (zero iCloud download) so
    /// already-present originals & proxies link immediately to `LocalProxyTracker` for zero-download browsing.
    /// Uses a single batched `PHAsset` check + single-pass metadata scan + single `UserDefaults` flush.
    /// Returns the number of newly linked native gallery assets.
    @discardableResult
    static func reconcileExistingNativeGalleryAssets(for photos: [ServerPhoto], force: Bool = false) -> Int {
        let auth = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard auth == .authorized || auth == .limited, !photos.isEmpty else { return 0 }

        // Always prime the fast in-memory PHAsset cache in ONE batched PhotoKit call (~5ms).
        let allHashes = photos.map(\.hash)
        let resolvedLive = NativeGalleryThumbnailCache.shared.primeLiveAssets(forMasterHashes: allHashes)

        if !force {
            reconcileStateLock.lock()
            let elapsed = Date().timeIntervalSince(lastReconcileAt)
            reconcileStateLock.unlock()
            if elapsed < 30.0 {
                return 0
            }
        }

        let unresolved = photos.filter { resolvedLive[$0.hash.lowercased()] == nil }
        guard !unresolved.isEmpty else {
            reconcileStateLock.lock()
            lastReconcileAt = Date()
            reconcileStateLock.unlock()
            return 0
        }

        let scan = scanGalleryMetadataSinglePass()
        var newProxies: [(assetId: String, proxySha256: String, masterHash: String, originalName: String)] = []
        var newOriginals: [(assetId: String, masterHash: String)] = []

        for photo in unresolved {
            let prefix = ProxyGenerator.proxyPrefixTag(forMasterHash: photo.hash)
            if !prefix.isEmpty, let proxyAssetId = scan.proxyPrefixes[prefix] {
                newProxies.append((
                    assetId: proxyAssetId,
                    proxySha256: photo.proxyHash ?? "",
                    masterHash: photo.hash,
                    originalName: photo.originalName
                ))
                continue
            }
            let keys = originalMatchKeys(
                filename: photo.originalName,
                creationDate: photo.parsedCreationDate,
                sizeBytes: photo.size > 0 ? photo.size : nil,
                isVideo: photo.isVideo
            )
            for key in keys {
                if let origAssetId = scan.originalsMap[key] {
                    newOriginals.append((assetId: origAssetId, masterHash: photo.hash))
                    break
                }
            }
        }

        let linkedCount = newProxies.count + newOriginals.count
        if linkedCount > 0 {
            LocalProxyTracker.shared.batchRecordReconciledLinks(
                proxies: newProxies,
                uploadedOriginals: newOriginals
            )
            let newlyLinkedHashes = newProxies.map(\.masterHash) + newOriginals.map(\.masterHash)
            NativeGalleryThumbnailCache.shared.primeLiveAssets(forMasterHashes: newlyLinkedHashes)
        }

        reconcileStateLock.lock()
        lastReconcileAt = Date()
        reconcileStateLock.unlock()
        return linkedCount
    }

    /// Primes the in-memory `masterHash -> PHAsset` lookup map with ONE batched PhotoKit fetch.
    static func primeNativeGalleryAssetCache(forMasterHashes hashes: [String]) {
        _ = NativeGalleryThumbnailCache.shared.primeLiveAssets(forMasterHashes: hashes)
    }

    /// Preheats upcoming grid thumbnails in Apple's `PHCachingImageManager` for smooth scrolling.
    static func preheatNativeGalleryThumbnails(forMasterHashes hashes: [String], maxPixelSize: CGFloat = 280) {
        NativeGalleryThumbnailCache.shared.preheatThumbnails(forMasterHashes: hashes, maxPixelSize: maxPixelSize)
    }

    /// Releases preheated thumbnail buffers when leaving Cloud or switching filters.
    static func stopPreheatingNativeGalleryThumbnails() {
        NativeGalleryThumbnailCache.shared.stopPreheating()
    }

    /// Loads a fast local thumbnail directly from Apple Photos via `PHCachingImageManager`
    /// with bounded concurrency, task-cancellation -> `cancelImageRequest`, and optional progressive
    /// `.opportunistic` delivery (instant ~1ms pre-baked thumbnail followed by sharp thumbnail).
    static func loadNativeGalleryThumbnailProgressive(
        forMasterHash masterHash: String,
        maxPixelSize: CGFloat = 280,
        onDegraded: ((UIImage) -> Void)? = nil
    ) async -> UIImage? {
        guard !Task.isCancelled else { return nil }
        guard let asset = NativeGalleryThumbnailCache.shared.cachedAsset(forMasterHash: masterHash) else {
            return nil
        }
        return await NativeGalleryThumbnailCache.shared.requestGridThumbnail(
            for: asset,
            maxPixelSize: maxPixelSize,
            onDegraded: onDegraded
        )
    }

    /// Loads a fast local thumbnail directly from Apple Photos (zero network, zero app cache duplication)
    /// when a live copy (restored original, uploaded original, or saved proxy) already exists on this phone.
    static func loadNativeGalleryThumbnail(forMasterHash masterHash: String, maxPixelSize: CGFloat = 280) async -> UIImage? {
        await loadNativeGalleryThumbnailProgressive(forMasterHash: masterHash, maxPixelSize: maxPixelSize, onDegraded: nil)
    }

    /// Loads a crisp preview directly from Apple Photos for the Cloud Lightbox without hitting the server.
    static func loadNativeGalleryPreviewImage(forMasterHash masterHash: String, maxPixelSize: CGFloat = 1600) async -> UIImage? {
        guard let asset = NativeGalleryThumbnailCache.shared.cachedAsset(forMasterHash: masterHash) else {
            return nil
        }
        return await requestLocalGalleryImage(for: asset, maxPixelSize: maxPixelSize, fastResize: false)
    }

    /// Loads a local `AVPlayerItem` directly from Apple Photos for instant video playback with zero server download.
    static func loadNativeGalleryAVPlayerItem(forMasterHash masterHash: String) async -> AVPlayerItem? {
        guard let asset = NativeGalleryThumbnailCache.shared.cachedAsset(forMasterHash: masterHash),
              asset.mediaType == .video else {
            return nil
        }
        return await withCheckedContinuation { continuation in
            let options = PHVideoRequestOptions()
            options.isNetworkAccessAllowed = false
            options.deliveryMode = .automatic
            let lock = NSLock()
            var resumed = false
            PHImageManager.default().requestPlayerItem(forVideo: asset, options: options) { item, _ in
                lock.lock()
                let shouldResume = !resumed
                resumed = true
                lock.unlock()
                if shouldResume {
                    continuation.resume(returning: item)
                }
            }
        }
    }

    private static func requestLocalGalleryImage(
        for asset: PHAsset,
        maxPixelSize: CGFloat,
        fastResize: Bool
    ) async -> UIImage? {
        let cancelBox = ImageRequestCancelBox()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                let options = PHImageRequestOptions()
                options.isNetworkAccessAllowed = false
                options.deliveryMode = .highQualityFormat
                options.resizeMode = fastResize ? .fast : .exact
                options.isSynchronous = false
                let targetSize = CGSize(width: maxPixelSize, height: maxPixelSize)
                let lock = NSLock()
                var resumed = false
                let reqId = PHImageManager.default().requestImage(
                    for: asset,
                    targetSize: targetSize,
                    contentMode: .aspectFill,
                    options: options
                ) { image, info in
                    let isDegraded = (info?[PHImageResultIsDegradedKey] as? Bool) ?? false
                    let isCancelled = (info?[PHImageCancelledKey] as? Bool) ?? false
                    let hasError = info?[PHImageErrorKey] != nil
                    if isDegraded && !isCancelled && !hasError {
                        return
                    }
                    lock.lock()
                    let shouldResume = !resumed
                    resumed = true
                    lock.unlock()
                    if shouldResume {
                        continuation.resume(returning: image)
                    }
                }
                cancelBox.store(requestId: reqId, manager: PHImageManager.default())
            }
        } onCancel: {
            cancelBox.cancel()
        }
    }

    /// Finds live compressed proxy `PHAsset`s in Apple Photos matching the provided master hashes,
    /// strictly excluding any restored full-resolution original assets.
    static func findCompressedProxyAssets(forMasterHashes hashes: Set<String>) -> [PHAsset] {
        let auth = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard auth == .authorized || auth == .limited else {
            return []
        }

        let normHashes = Set(
            hashes.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
                .filter { !$0.isEmpty }
        )
        guard !normHashes.isEmpty else { return [] }

        let tracker = LocalProxyTracker.shared
        var candidateIds = Set(tracker.trackedProxyAssetIds(forMasterHashes: normHashes))

        let targetPrefixes = Set(
            normHashes.map { ProxyGenerator.proxyPrefixTag(forMasterHash: $0) }
                .filter { $0.count >= 8 }
        )
        if !targetPrefixes.isEmpty {
            let prefixMap = scanAllProxyPrefixesInPhotos()
            for prefix in targetPrefixes {
                if let ids = prefixMap[prefix] {
                    candidateIds.formUnion(ids)
                }
            }
        }

        let filteredIds = candidateIds.filter { !tracker.isRestoredOriginal(assetId: $0) }
        guard !filteredIds.isEmpty else { return [] }

        let fetch = PHAsset.fetchAssets(withLocalIdentifiers: Array(filteredIds), options: nil)
        var verified: [PHAsset] = []
        verified.reserveCapacity(fetch.count)
        for i in 0..<fetch.count {
            let asset = fetch.object(at: i)
            let localId = asset.localIdentifier
            guard !tracker.isRestoredOriginal(assetId: localId) else { continue }
            if tracker.isKnownProxy(assetId: localId) || proxyHashPrefixFromAssetResources(asset) != nil {
                verified.append(asset)
            }
        }
        return verified
    }

    /// Presents one native iOS Photos confirmation dialog to delete all verified compressed proxies
    /// corresponding to successfully restored originals, and clears their proxy tracker entries.
    static func deleteCompressedProxyAssets(forMasterHashes hashes: Set<String>) async -> CompressedProxyDeleteResult {
        let auth = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard auth == .authorized || auth == .limited else {
            return .noPermission
        }

        let assetIds = await Task.detached(priority: .userInitiated) {
            PhotoLibraryService.findCompressedProxyAssets(forMasterHashes: hashes).map(\.localIdentifier)
        }.value

        guard !assetIds.isEmpty else {
            return .deleted(0)
        }

        let fetched = PHAsset.fetchAssets(withLocalIdentifiers: assetIds, options: nil)
        var assets: [PHAsset] = []
        assets.reserveCapacity(fetched.count)
        for i in 0..<fetched.count {
            assets.append(fetched.object(at: i))
        }
        guard !assets.isEmpty else {
            return .deleted(0)
        }

        return await withCheckedContinuation { continuation in
            PhotoLibraryService().deleteOriginalAssets(assets) { result in
                switch result {
                case .success(.deleted(let deletedIds)):
                    LocalProxyTracker.shared.clearProxyMappings(assetIds: deletedIds)
                    continuation.resume(returning: .deleted(deletedIds.count))
                case .success(.cancelledByUser):
                    continuation.resume(returning: .cancelledByUser)
                case .failure(PhotoLibraryError.permissionDenied):
                    continuation.resume(returning: .noPermission)
                case .failure(let error):
                    continuation.resume(returning: .failed(error.localizedDescription))
                }
            }
        }
    }

    static func readLocalImageDataIfCached(for asset: PHAsset, maxBytes: Int64 = 4_000_000) -> Data? {
        guard asset.mediaType == .image else { return nil }
        let options = PHImageRequestOptions()
        options.deliveryMode = .highQualityFormat
        options.isNetworkAccessAllowed = false
        options.isSynchronous = true
        var resultData: Data?
        PHImageManager.default().requestImageDataAndOrientation(for: asset, options: options) { data, _, _, _ in
            if let data, data.count <= Int(maxBytes) {
                resultData = data
            }
        }
        return resultData
    }

    func scanCandidates(
        tracker: LocalProxyTracker,
        knownServerPhotos: [ServerPhoto] = [],
        maxResults: Int? = nil,
        maxInspect: Int? = nil,
        oldestFirst: Bool = false,
        skipBackedUpOriginals: Bool = false,
        policy: ScannerPolicy? = nil
    ) -> [PhotoCandidate] {
        let effectivePolicy = policy ?? (skipBackedUpOriginals ? .autoBackup : .autoCompress)
        let fetchOptions = PHFetchOptions()
        fetchOptions.predicate = NSPredicate(
            format: "mediaType == %d OR mediaType == %d",
            PHAssetMediaType.image.rawValue,
            PHAssetMediaType.video.rawValue
        )
        fetchOptions.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: oldestFirst)]
        // Do NOT set `fetchOptions.fetchLimit = maxInspect`: tracked newer items would cut off
        // older unbacked-up items before the loop ever reaches them. The loop below caps `inspectedNonTracked`.
        let assets = PHAsset.fetchAssets(with: fetchOptions)

        var candidates: [PhotoCandidate] = []
        let totalCount = assets.count
        if totalCount == 0 {
            return []
        }
        let targetCap = maxResults.map { min(totalCount, $0) } ?? min(totalCount, 500)
        candidates.reserveCapacity(targetCap)

        var prefixToServerPhoto: [String: ServerPhoto] = [:]
        var hashToServerPhoto: [String: ServerPhoto] = [:]
        prefixToServerPhoto.reserveCapacity(knownServerPhotos.count)
        hashToServerPhoto.reserveCapacity(knownServerPhotos.count)
        for serverPhoto in knownServerPhotos {
            hashToServerPhoto[serverPhoto.hash.lowercased()] = serverPhoto
            let prefix = ProxyGenerator.proxyPrefixTag(forMasterHash: serverPhoto.hash)
            if prefix.count >= 8 {
                prefixToServerPhoto[prefix] = serverPhoto
            }
        }

        var eligibleCount = 0
        var inspectedNonTracked = 0

        for i in 0..<totalCount {
            if let maxResults, eligibleCount >= maxResults {
                break
            }
            if let maxInspect, maxInspect > 0, inspectedNonTracked >= maxInspect {
                break
            }
            autoreleasepool {
                let asset = assets.object(at: i)
                let localId = asset.localIdentifier
                let prefixLen = min(8, localId.count)
                let shortId = String(localId.prefix(prefixLen))
                let prefixLabel = asset.mediaType == .video ? "Video" : "Photo"

                // 1. Apply explicit scanner policy (autoBackup / autoCompress / manualCompress)
                if tracker.shouldSkipAsset(
                    assetId: localId,
                    policy: effectivePolicy,
                    skipBackedUpOriginals: skipBackedUpOriginals
                ) {
                    return
                }
                let isRestoredOrig = tracker.isRestoredOriginal(assetId: localId)
                let restoredHash = isRestoredOrig ? tracker.restoredMasterHash(forAssetId: localId) : nil

                inspectedNonTracked += 1

                // 3. Filename tag PHOTOHUB_PROXY_<prefix16> from local or iCloud PHAssetResource
                let resourceInfo = Self.inspectAssetResources(for: asset)
                if let proxyMatch = resourceInfo.proxyMatch {
                    let matchedServerPhoto = prefixToServerPhoto[proxyMatch.prefix]
                    tracker.markAsProxy(
                        assetId: localId,
                        proxySha256: matchedServerPhoto?.proxyHash ?? "",
                        masterHash: matchedServerPhoto?.hash,
                        originalName: matchedServerPhoto?.originalName ?? proxyMatch.filename
                    )
                    return
                }

                // 4. Embedded EXIF PhotoHubProxy:<masterHash> marker on compact local images
                if asset.mediaType == .image,
                   max(asset.pixelWidth, asset.pixelHeight) <= 2400,
                   let localData = Self.readLocalImageDataIfCached(for: asset, maxBytes: 4_000_000),
                   let embeddedMaster = ProxyGenerator.extractEmbeddedProxyMasterHash(fromImageData: localData) {
                    let prefix = ProxyGenerator.proxyPrefixTag(forMasterHash: embeddedMaster)
                    let matchedServerPhoto = hashToServerPhoto[embeddedMaster.lowercased()] ?? prefixToServerPhoto[prefix]
                    let resolvedMaster = matchedServerPhoto?.hash ?? embeddedMaster
                    tracker.markAsProxy(
                        assetId: localId,
                        proxySha256: matchedServerPhoto?.proxyHash ?? "",
                        masterHash: resolvedMaster,
                        originalName: matchedServerPhoto?.originalName
                    )
                    return
                }

                eligibleCount += 1
                let displayName = resourceInfo.originalFilename ?? "\(prefixLabel)_\(shortId)"
                candidates.append(
                    PhotoCandidate(
                        id: localId,
                        asset: asset,
                        mediaType: asset.mediaType,
                        duration: asset.duration,
                        filename: displayName,
                        pixelWidth: asset.pixelWidth,
                        pixelHeight: asset.pixelHeight,
                        creationDate: asset.creationDate,
                        estimatedBytes: Self.estimateBytes(for: asset),
                        state: .pending,
                        isSelected: false,
                        masterHash: restoredHash,
                        isBackedUpOnServer: isRestoredOrig,
                        isRestoredOriginal: isRestoredOrig
                    )
                )
            }
        }

        return candidates
    }

    /// Computes a plain-language reconciliation breakdown explaining how phone Photos items map to
    /// backed-up Cloud copies, duplicates, waiting items, Hidden items, and permission limits.
    func buildBackupReconciliationBreakdown(
        tracker: LocalProxyTracker,
        knownServerPhotos: [ServerPhoto] = [],
        failedCount: Int = 0
    ) -> BackupReconciliationBreakdown {
        let auth = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard auth == .authorized || auth == .limited else {
            return .empty
        }

        let visibleOpts = PHFetchOptions()
        visibleOpts.includeHiddenAssets = false
        visibleOpts.predicate = NSPredicate(
            format: "mediaType == %d OR mediaType == %d",
            PHAssetMediaType.image.rawValue,
            PHAssetMediaType.video.rawValue
        )
        let visibleAssets = PHAsset.fetchAssets(with: visibleOpts)

        let allWithHiddenOpts = PHFetchOptions()
        allWithHiddenOpts.includeHiddenAssets = true
        allWithHiddenOpts.predicate = visibleOpts.predicate
        let allWithHiddenAssets = PHAsset.fetchAssets(with: allWithHiddenOpts)
        let hiddenCount = max(0, allWithHiddenAssets.count - visibleAssets.count)

        let serverFinishingHashes = Set(
            knownServerPhotos
                .filter { p in
                    let st = (p.storageState ?? "synced").lowercased()
                    return st == "staged" || st == "syncing"
                }
                .map { $0.hash.lowercased() }
        )

        var seenUniqueBackedUpHashes = Set<String>()
        var backedUpUniqueCount = 0
        var duplicateLocalCount = 0
        var waitingCount = 0

        for i in 0..<visibleAssets.count {
            autoreleasepool {
                let asset = visibleAssets.object(at: i)
                let localId = asset.localIdentifier
                if tracker.shouldSkipAsset(assetId: localId, policy: .autoBackup, skipBackedUpOriginals: true) {
                    if let master = tracker.anyMasterLookup(forAssetId: localId)?.masterHash.lowercased(), !master.isEmpty {
                        if seenUniqueBackedUpHashes.insert(master).inserted {
                            if serverFinishingHashes.contains(master) {
                                waitingCount += 1
                            } else {
                                backedUpUniqueCount += 1
                            }
                        } else {
                            duplicateLocalCount += 1
                        }
                    } else {
                        backedUpUniqueCount += 1
                    }
                    return
                }
                let info = Self.inspectAssetResources(for: asset)
                if let match = info.proxyMatch {
                    let proxyKey = "proxy:\(match.prefix)"
                    if seenUniqueBackedUpHashes.insert(proxyKey).inserted {
                        backedUpUniqueCount += 1
                    } else {
                        duplicateLocalCount += 1
                    }
                    return
                }
                waitingCount += 1
            }
        }

        return BackupReconciliationBreakdown(
            foundOnPhone: visibleAssets.count,
            safelyBackedUp: backedUpUniqueCount,
            finishingOrWaiting: waitingCount,
            matchedDuplicates: duplicateLocalCount,
            skippedHiddenCount: hiddenCount,
            isLimitedAccess: auth == .limited,
            failedCount: max(0, failedCount)
        )
    }

    static func estimateBytes(for asset: PHAsset) -> Int64 {
        let pixels = Int64(max(0, asset.pixelWidth)) * Int64(max(0, asset.pixelHeight))
        if asset.mediaType == .video {
            let durationSec = max(1.0, asset.duration)
            let bytesPerSecond: Double
            if pixels >= 7_000_000 {
                bytesPerSecond = 4_500_000 // ~36 Mbps 4K HEVC/H.264
            } else if pixels >= 1_800_000 {
                bytesPerSecond = 1_800_000 // ~14 Mbps 1080p
            } else if pixels >= 800_000 {
                bytesPerSecond = 900_000 // ~7 Mbps 720p
            } else {
                bytesPerSecond = max(120_000, Double(max(pixels, 1)) * 0.45)
            }
            return max(200_000, Int64(durationSec * bytesPerSecond))
        }
        return max(200_000, pixels / 6)
    }

    static func fetchLiveAssets(forLocalIdentifiers ids: [String]) -> [PHAsset] {
        guard !ids.isEmpty else { return [] }
        let fetched = PHAsset.fetchAssets(withLocalIdentifiers: ids, options: nil)
        var out: [PHAsset] = []
        out.reserveCapacity(fetched.count)
        for idx in 0..<fetched.count {
            out.append(fetched.object(at: idx))
        }
        return out
    }

    func loadThumbnail(
        for asset: PHAsset,
        targetSize: CGSize = CGSize(width: 160, height: 160),
        completion: @escaping (UIImage?) -> Void
    ) {
        let options = PHImageRequestOptions()
        options.deliveryMode = .opportunistic
        options.isNetworkAccessAllowed = true
        options.resizeMode = .fast
        options.isSynchronous = false

        PHImageManager.default().requestImage(
            for: asset,
            targetSize: targetSize,
            contentMode: .aspectFill,
            options: options
        ) { image, _ in
            guard let image = image else { return }
            DispatchQueue.main.async {
                completion(image)
            }
        }
    }

    func exportOriginalMaster(
        for asset: PHAsset,
        completion: @escaping (Result<ExportedMaster, Error>) -> Void
    ) {
        let resources = PHAssetResource.assetResources(for: asset)
        let isLivePhoto = asset.mediaSubtypes.contains(.photoLive)
        guard let resource = Self.pickOriginalResource(from: resources, isLivePhoto: isLivePhoto) else {
            completion(.failure(PhotoLibraryError.noOriginalResourceFound))
            return
        }

        let ext = (resource.originalFilename as NSString).pathExtension
        let safeExt = ext.isEmpty ? (asset.mediaType == .video ? "mov" : "heic") : ext
        let tempURL = StorageCleanupService.makeScopedTempFileURL(
            prefix: "master",
            ext: safeExt
        )

        let options = PHAssetResourceRequestOptions()
        options.isNetworkAccessAllowed = true

        let lock = NSLock()
        var hasCompleted = false

        PHAssetResourceManager.default().writeData(for: resource, toFile: tempURL, options: options) { error in
            lock.lock()
            if hasCompleted {
                lock.unlock()
                return
            }
            hasCompleted = true
            lock.unlock()

            if let error = error {
                try? FileManager.default.removeItem(at: tempURL)
                completion(.failure(error))
                return
            }

            do {
                let attrs = try FileManager.default.attributesOfItem(atPath: tempURL.path)
                let sizeBytes = (attrs[.size] as? NSNumber)?.int64Value ?? 0
                let sha256 = try ProxyGenerator.computeFileSHA256(url: tempURL)
                let mimeType = UTType(resource.uniformTypeIdentifier)?.preferredMIMEType ?? "application/octet-stream"

                let master = ExportedMaster(
                    fileURL: tempURL,
                    sha256: sha256,
                    sizeBytes: sizeBytes,
                    filename: resource.originalFilename,
                    mimeType: mimeType
                )
                completion(.success(master))
            } catch {
                try? FileManager.default.removeItem(at: tempURL)
                completion(.failure(error))
            }
        }
    }

    func exportOriginalMasterAsync(for asset: PHAsset) async throws -> ExportedMaster {
        let delaysNs: [UInt64] = [400_000_000, 1_000_000_000]
        var lastError: Error?
        for attempt in 0...delaysNs.count {
            do {
                return try await withCheckedThrowingContinuation { continuation in
                    exportOriginalMaster(for: asset) { result in
                        continuation.resume(with: result)
                    }
                }
            } catch {
                lastError = error
                if attempt < delaysNs.count {
                    try? await Task.sleep(nanoseconds: delaysNs[attempt])
                }
            }
        }
        throw lastError ?? PhotoLibraryError.noOriginalResourceFound
    }

    /// Reads Apple's Live Photo `ContentIdentifier` from MakerApple key `"17"` on an image URL.
    static func extractImageContentIdentifier(from imageURL: URL?) -> String? {
        guard let imageURL,
              let src = CGImageSourceCreateWithURL(imageURL as CFURL, nil),
              let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
              let makerApple = props[kCGImagePropertyMakerAppleDictionary] as? [String: Any],
              let contentId = makerApple["17"] as? String else {
            return nil
        }
        let clean = contentId.trimmingCharacters(in: .whitespacesAndNewlines)
        return clean.isEmpty ? nil : clean
    }

    /// Reads Apple's Live Photo `ContentIdentifier` from QuickTime metadata on a `.mov` URL.
    static func extractVideoContentIdentifier(from videoURL: URL?) -> String? {
        guard let videoURL else { return nil }
        let avAsset = AVURLAsset(url: videoURL)
        for item in avAsset.metadata {
            if let key = item.key as? String,
               key == "com.apple.quicktime.content.identifier",
               let val = item.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
               !val.isEmpty {
                return val
            }
            if item.identifier == .quickTimeMetadataContentIdentifier,
               let val = item.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
               !val.isEmpty {
                return val
            }
        }
        return nil
    }

    /// Reads Apple's Live Photo `ContentIdentifier` from MakerApple key `"17"` on the image,
    /// or `com.apple.quicktime.content.identifier` on the paired `.mov`, falling back to `asset.localIdentifier`.
    static func extractLivePhotoContentIdentifier(
        fromImageURL imageURL: URL?,
        pairedVideoURL: URL? = nil,
        fallbackAssetId: String
    ) -> String {
        if let imgId = extractImageContentIdentifier(from: imageURL) { return imgId }
        if let vidId = extractVideoContentIdentifier(from: pairedVideoURL) { return vidId }
        return fallbackAssetId
    }

    /// For Apple Live Photos (`asset.mediaSubtypes.contains(.photoLive)`), exports the matching
    /// paired `.mov` resource before any local compression happens:
    /// - If both `.fullSizePhoto` and `.fullSizePairedVideo` exist (edited Live Photo), exports
    ///   `.fullSizePairedVideo` to match `pickOriginalResource(from:isLivePhoto: true)` so edited
    ///   stills are never mixed with unedited motion clips.
    /// - Otherwise exports `.pairedVideo`.
    /// - If both still and `.mov` expose a `ContentIdentifier` and they differ, logs a warning and
    ///   returns `nil` to abort pairing rather than producing a broken Live Photo.
    func exportLivePhotoPairedVideoAsync(
        for asset: PHAsset,
        primaryImageURL: URL? = nil
    ) async -> ExportedLivePairedVideo? {
        guard asset.mediaSubtypes.contains(.photoLive) else { return nil }
        let resources = PHAssetResource.assetResources(for: asset)
        let hasRenderedEditedPair =
            resources.contains(where: { $0.type == .fullSizePhoto }) &&
            resources.contains(where: { $0.type == .fullSizePairedVideo })
        let pairedRes: PHAssetResource? = hasRenderedEditedPair
            ? resources.first(where: { $0.type == .fullSizePairedVideo })
            : (resources.first(where: { $0.type == .pairedVideo }) ?? resources.first(where: { $0.type == .fullSizePairedVideo }))
        guard let pairedRes else {
            return nil
        }

        let ext = (pairedRes.originalFilename as NSString).pathExtension
        let safeExt = ext.isEmpty ? "mov" : ext
        let tempURL = StorageCleanupService.makeScopedTempFileURL(
            prefix: "live_paired",
            ext: safeExt
        )

        let options = PHAssetResourceRequestOptions()
        options.isNetworkAccessAllowed = true

        return await withCheckedContinuation { continuation in
            let lock = NSLock()
            var completed = false
            PHAssetResourceManager.default().writeData(for: pairedRes, toFile: tempURL, options: options) { error in
                lock.lock()
                if completed {
                    lock.unlock()
                    return
                }
                completed = true
                lock.unlock()

                if error != nil {
                    try? FileManager.default.removeItem(at: tempURL)
                    continuation.resume(returning: nil)
                    return
                }
                do {
                    let attrs = try FileManager.default.attributesOfItem(atPath: tempURL.path)
                    let sizeBytes = (attrs[.size] as? NSNumber)?.int64Value ?? 0
                    guard sizeBytes > 0 else {
                        try? FileManager.default.removeItem(at: tempURL)
                        continuation.resume(returning: nil)
                        return
                    }
                    let imgContentId = Self.extractImageContentIdentifier(from: primaryImageURL)
                    let vidContentId = Self.extractVideoContentIdentifier(from: tempURL)
                    if let imgContentId, let vidContentId,
                       imgContentId.caseInsensitiveCompare(vidContentId) != .orderedSame {
                        NSLog("[LivePhoto] Warning: ContentIdentifier mismatch between still (%@) and paired video (%@) for asset %@; aborting pairing.", imgContentId, vidContentId, asset.localIdentifier)
                        try? FileManager.default.removeItem(at: tempURL)
                        continuation.resume(returning: nil)
                        return
                    }
                    let resolvedContentId = imgContentId ?? vidContentId
                    let liveGroupId = resolvedContentId ?? asset.localIdentifier
                    let sha256 = try ProxyGenerator.computeFileSHA256(url: tempURL)
                    let mimeType = UTType(pairedRes.uniformTypeIdentifier)?.preferredMIMEType ?? "video/quicktime"
                    continuation.resume(
                        returning: ExportedLivePairedVideo(
                            liveGroupId: liveGroupId,
                            contentIdentifier: resolvedContentId,
                            fileURL: tempURL,
                            sha256: sha256,
                            sizeBytes: sizeBytes,
                            filename: pairedRes.originalFilename,
                            mimeType: mimeType
                        )
                    )
                } catch {
                    try? FileManager.default.removeItem(at: tempURL)
                    continuation.resume(returning: nil)
                }
            }
        }
    }

    /// Returns the subset of `localIdentifiers` that still exist in Apple Photos (detects wiped libraries).
    static func existingAssetIdentifiers(in ids: [String]) -> Set<String> {
        let unique = Array(Set(ids.filter { !$0.isEmpty }))
        guard !unique.isEmpty else { return [] }
        let fetched = PHAsset.fetchAssets(withLocalIdentifiers: unique, options: nil)
        var existing = Set<String>()
        existing.reserveCapacity(fetched.count)
        fetched.enumerateObjects { asset, _, _ in
            existing.insert(asset.localIdentifier)
        }
        return existing
    }

    /// Fast narrow precheck for an already-saved proxy matching `masterHash`:
    /// O(1) tracked identifier lookup + optional ±120s creation-date windowed PhotoKit query
    /// (never scans the full library on the per-asset hot path).
    static func findExistingProxyAssetId(forMasterHash masterHash: String, nearCreationDate creationDate: Date?) -> String? {
        if let trackedId = LocalProxyTracker.shared.liveProxyAssetId(forMasterHash: masterHash) {
            return trackedId
        }
        guard let targetDate = creationDate else { return nil }
        let prefix = ProxyGenerator.proxyPrefixTag(forMasterHash: masterHash)
        guard !prefix.isEmpty else { return nil }
        let opts = PHFetchOptions()
        opts.predicate = NSPredicate(
            format: "creationDate >= %@ AND creationDate <= %@",
            targetDate.addingTimeInterval(-120) as NSDate,
            targetDate.addingTimeInterval(120) as NSDate
        )
        let assets = PHAsset.fetchAssets(with: opts)
        for i in 0..<assets.count {
            let asset = assets.object(at: i)
            for res in PHAssetResource.assetResources(for: asset) {
                if let foundPrefix = ProxyGenerator.extractMasterHashPrefix(fromProxyFilename: res.originalFilename),
                   foundPrefix == prefix {
                    return asset.localIdentifier
                }
            }
        }
        return nil
    }

    /// Step 1: Saves the compressed proxy into the native iOS Photos library (proven working on device).
    func saveCompressedProxyToPhotos(
        originalAsset: PHAsset,
        mediaType: PHAssetMediaType,
        proxyFileURL: URL,
        beforeReleaseSuppression: ((String) -> Void)? = nil,
        completion: @escaping (Result<String, Error>) -> Void
    ) {
        let originalId = originalAsset.localIdentifier
        let originalDate = originalAsset.creationDate
        let originalLocation = originalAsset.location
        let originalFavorite = originalAsset.isFavorite
        let tracker = LocalProxyTracker.shared
        tracker.beginInFlightRestore()

        var createdLocalIdentifier: String?
        var createRequestWasNil = false

        PHPhotoLibrary.shared().performChanges({
            let createRequest: PHAssetChangeRequest?
            if mediaType == .video {
                createRequest = PHAssetChangeRequest.creationRequestForAssetFromVideo(atFileURL: proxyFileURL)
            } else if let fileReq = PHAssetChangeRequest.creationRequestForAssetFromImage(atFileURL: proxyFileURL) {
                createRequest = fileReq
            } else if let img = UIImage(contentsOfFile: proxyFileURL.path) {
                createRequest = PHAssetChangeRequest.creationRequestForAsset(from: img)
            } else {
                createRequest = nil
            }

            if let createRequest {
                createRequest.creationDate = originalDate
                createRequest.location = originalLocation
                createRequest.isFavorite = originalFavorite
                if let placeholderId = createRequest.placeholderForCreatedAsset?.localIdentifier {
                    createdLocalIdentifier = placeholderId
                    tracker.trackInFlightRestoredLocalId(placeholderId)
                }
            } else {
                createRequestWasNil = true
            }
        }, completionHandler: { saveSuccess, saveError in
            let validId = createdLocalIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if saveSuccess, !createRequestWasNil, !validId.isEmpty, validId != originalId {
                beforeReleaseSuppression?(validId)
            }
            tracker.endInFlightRestore(localIdentifier: validId.isEmpty ? nil : validId)

            DispatchQueue.main.async {
                if saveSuccess, !createRequestWasNil, !validId.isEmpty, validId != originalId {
                    completion(.success(validId))
                } else {
                    let nsErr = saveError as NSError?
                    let detail: String
                    if let nsErr {
                        detail = "Permission required or Photos rejected proxy save: \(nsErr.localizedDescription) [\(nsErr.domain):\(nsErr.code)]"
                    } else if createRequestWasNil {
                        detail = "Format unsupported — could not create Photos proxy for \(proxyFileURL.lastPathComponent)."
                    } else {
                        detail = "Waiting for iCloud/Photos — could not obtain localIdentifier for saved proxy."
                    }
                    completion(.failure(PhotoLibraryError.proxyReplacementFailed(detail)))
                }
            }
        })
    }

    func saveCompressedProxyToPhotosAsync(
        originalAsset: PHAsset,
        mediaType: PHAssetMediaType,
        proxyFileURL: URL,
        masterHash: String? = nil,
        beforeReleaseSuppression: ((String) -> Void)? = nil
    ) async throws -> String {
        await Self.galleryWriteSemaphore.acquire()
        do {
            if let masterHash, !masterHash.isEmpty {
                if let existingId = Self.findExistingProxyAssetId(
                    forMasterHash: masterHash,
                    nearCreationDate: originalAsset.creationDate
                ) {
                    await Self.galleryWriteSemaphore.release()
                    return existingId
                }
            }
            let createdId: String = try await withCheckedThrowingContinuation { continuation in
                saveCompressedProxyToPhotos(
                    originalAsset: originalAsset,
                    mediaType: mediaType,
                    proxyFileURL: proxyFileURL,
                    beforeReleaseSuppression: beforeReleaseSuppression
                ) { result in
                    continuation.resume(with: result)
                }
            }
            await Self.galleryWriteSemaphore.release()
            return createdId
        } catch {
            await Self.galleryWriteSemaphore.release()
            throw error
        }
    }

    /// Step 2: Triggers the native iOS "Allow 'photoHub' to delete..." confirmation sheet on the main thread
    /// using a fresh PHFetchResult<PHAsset>, observing whether iOS presents the system sheet and protecting against stalls.
    func deleteOriginalAssets(
        _ assets: [PHAsset],
        completion: @escaping (Result<PhotoDeleteOutcome, Error>) -> Void
    ) {
        let requestedIds = Array(Set(assets.map { $0.localIdentifier }))
        guard !requestedIds.isEmpty else {
            DispatchQueue.main.async { completion(.success(.deleted([]))) }
            return
        }

        let startDeleteOnMain = {
            let authStatus = PHPhotoLibrary.authorizationStatus(for: .readWrite)
            guard authStatus == .authorized || authStatus == .limited else {
                completion(.failure(PhotoLibraryError.permissionDenied))
                return
            }

            let initialFetch = PHAsset.fetchAssets(withLocalIdentifiers: requestedIds, options: nil)
            guard initialFetch.count > 0 else {
                completion(.success(.deleted(requestedIds)))
                return
            }

            var deletableIds: [String] = []
            var blockedReasons: [String] = []
            for i in 0..<initialFetch.count {
                let asset = initialFetch.object(at: i)
                if asset.canPerform(.delete) {
                    deletableIds.append(asset.localIdentifier)
                } else {
                    blockedReasons.append("\(asset.pixelWidth)x\(asset.pixelHeight) src=\(asset.sourceType.rawValue)")
                }
            }

            guard !deletableIds.isEmpty else {
                let detail: String
                if authStatus == .limited {
                    detail = "Photos access is Limited Access, which blocks deleting originals. Open iOS Settings -> photoHub -> Photos -> Full Access."
                } else {
                    let info = blockedReasons.joined(separator: ", ")
                    detail = "iOS reports canPerform(.delete) == false (\(info)). Assets may be synced from a computer, in a Shared Album, or restricted by Screen Time."
                }
                completion(.failure(PhotoLibraryError.proxyReplacementFailed(detail)))
                return
            }

            let deletableFetch = PHAsset.fetchAssets(withLocalIdentifiers: deletableIds, options: nil)
            guard deletableFetch.count > 0 else {
                completion(.success(.deleted(requestedIds)))
                return
            }

            let lock = NSLock()
            var hasCompleted = false
            var didObserveSystemDialog = false
            var resignObserver: NSObjectProtocol?

            let finishOnce: (Result<PhotoDeleteOutcome, Error>) -> Void = { result in
                lock.lock()
                if hasCompleted {
                    lock.unlock()
                    return
                }
                hasCompleted = true
                let observerToRemove = resignObserver
                resignObserver = nil
                lock.unlock()

                DispatchQueue.main.async {
                    if let observerToRemove {
                        NotificationCenter.default.removeObserver(observerToRemove)
                    }
                    completion(result)
                }
            }

            resignObserver = NotificationCenter.default.addObserver(
                forName: UIApplication.willResignActiveNotification,
                object: nil,
                queue: .main
            ) { _ in
                lock.lock()
                didObserveSystemDialog = true
                lock.unlock()
            }

            // Watchdog: if iOS never presented the native sheet within 8s while staying active,
            // surface a clear diagnostic instead of leaving the user waiting silently.
            DispatchQueue.main.asyncAfter(deadline: .now() + 8.0) {
                lock.lock()
                let alreadyDone = hasCompleted
                let dialogShown = didObserveSystemDialog
                lock.unlock()

                guard !alreadyDone else { return }
                let isActive = (UIApplication.shared.applicationState == .active)
                guard !dialogShown && isActive else { return }

                let firstAsset = deletableFetch.firstObject
                let srcVal = firstAsset?.sourceType.rawValue ?? 0
                let sizeStr = firstAsset.map { "\($0.pixelWidth)x\($0.pixelHeight)" } ?? "?"
                let diag = "Couldn't show the delete confirmation. Check Photos permission (Settings → photoHub → Photos → Full Access) and Screen Time limits, then try again."
                NSLog("[PhotoLibraryService] iOS did not pop up the system Delete dialog within 8s (Auth: %@, Deletable: %d/%d, Asset: %@ src=%@).", Self.authLabel(authStatus), deletableIds.count, initialFetch.count, sizeStr, srcVal)
                finishOnce(.failure(PhotoLibraryError.proxyReplacementFailed(diag)))
            }

            PHPhotoLibrary.shared().performChanges({
                PHAssetChangeRequest.deleteAssets(deletableFetch)
            }, completionHandler: { deleteSuccess, deleteError in
                DispatchQueue.main.async {
                    let remaining = PHAsset.fetchAssets(withLocalIdentifiers: deletableIds, options: nil)
                    if deleteSuccess && remaining.count == 0 {
                        finishOnce(.success(.deleted(deletableIds)))
                        return
                    }

                    lock.lock()
                    let dialogShown = didObserveSystemDialog
                    lock.unlock()

                    if let nsErr = deleteError as NSError? {
                        if nsErr.domain == PHPhotosErrorDomain && nsErr.code == PHPhotosError.Code.userCancelled.rawValue {
                            finishOnce(.success(.cancelledByUser))
                            return
                        }
                        let detail = "\(nsErr.localizedDescription) [\(nsErr.domain):\(nsErr.code)] (Auth: \(Self.authLabel(authStatus)), DialogShown: \(dialogShown), Deletable: \(deletableIds.count))"
                        finishOnce(.failure(PhotoLibraryError.proxyReplacementFailed(detail)))
                    } else if !deleteSuccess && dialogShown {
                        finishOnce(.success(.cancelledByUser))
                    } else if !deleteSuccess {
                        let detail = "iOS declined deletion without presenting a confirmation dialog (Auth: \(Self.authLabel(authStatus)), Deletable: \(deletableIds.count)/\(initialFetch.count)). Check Settings -> photoHub -> Photos -> Full Access and Screen Time restrictions."
                        finishOnce(.failure(PhotoLibraryError.proxyReplacementFailed(detail)))
                    } else {
                        let detail = "Delete completed, but \(remaining.count) asset(s) still remain in Photos (Auth: \(Self.authLabel(authStatus)))."
                        finishOnce(.failure(PhotoLibraryError.proxyReplacementFailed(detail)))
                    }
                }
            })
        }

        if Thread.isMainThread {
            startDeleteOnMain()
        } else {
            DispatchQueue.main.async(execute: startDeleteOnMain)
        }
    }

    static func currentReadWriteAuthLabel() -> String {
        authLabel(PHPhotoLibrary.authorizationStatus(for: .readWrite))
    }

    static func canWriteToPhotosLibrary() -> Bool {
        let rw = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        if rw == .authorized || rw == .limited {
            return true
        }
        return PHPhotoLibrary.authorizationStatus(for: .addOnly) == .authorized
    }

    static func requestWriteAuthorizationAsync() async -> Bool {
        if canWriteToPhotosLibrary() {
            return true
        }
        return await withCheckedContinuation { continuation in
            PHPhotoLibrary.requestAuthorization(for: .readWrite) { status in
                continuation.resume(returning: status == .authorized || status == .limited)
            }
        }
    }

    static func requestReadWriteAuthorizationAsync() async -> Bool {
        let current = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        if current == .authorized || current == .limited {
            return true
        }
        return await withCheckedContinuation { continuation in
            PHPhotoLibrary.requestAuthorization(for: .readWrite) { status in
                continuation.resume(returning: status == .authorized || status == .limited)
            }
        }
    }

    /// Saves a server-backed compressed proxy (JPEG/HEIC image or MP4 video) into Apple Photos,
    /// preserving original creation date and registering its asset ID in `LocalProxyTracker.shared`
    /// so it is never re-uploaded and can always be resolved back to its server master for Share Original.
    static func saveServerProxyToPhotosAsync(
        photo: ServerPhoto,
        imageData: Data? = nil,
        videoURL: URL? = nil
    ) async throws -> String {
        await Self.galleryWriteSemaphore.acquire()
        do {
            let resultId = try await saveServerProxyToPhotosLocked(
                photo: photo,
                imageData: imageData,
                videoURL: videoURL
            )
            await Self.galleryWriteSemaphore.release()
            return resultId
        } catch {
            await Self.galleryWriteSemaphore.release()
            throw error
        }
    }

    private static func saveServerProxyToPhotosLocked(
        photo: ServerPhoto,
        imageData: Data? = nil,
        videoURL: URL? = nil
    ) async throws -> String {
        // Strict serialized duplicate guard: never insert a second copy into Apple Photos if ANY live copy
        // (restored original, uploaded original, synced proxy, or matching original) already exists.
        let tracker = LocalProxyTracker.shared
        if let existingAsset = tracker.liveGalleryAsset(forMasterHash: photo.hash) {
            tracker.markMasterHandledForPhotos(photo.hash)
            return existingAsset.localIdentifier
        }
        let prefixTag = ProxyGenerator.proxyPrefixTag(forMasterHash: photo.hash)
        if !prefixTag.isEmpty, let existingProxyId = scanExistingProxyPrefixesInPhotos()[prefixTag] {
            tracker.markAsProxy(
                assetId: existingProxyId,
                proxySha256: photo.proxyHash ?? "",
                masterHash: photo.hash,
                originalName: photo.originalName
            )
            return existingProxyId
        }
        if let existingOrigId = findMatchingOriginalAssetIdInPhotos(for: photo) {
            tracker.markUploadedOriginal(assetId: existingOrigId, masterHash: photo.hash)
            tracker.markMasterHandledForPhotos(photo.hash)
            return existingOrigId
        }

        if photo.isVideo && videoURL == nil && imageData == nil {
            throw PhotoLibraryError.proxyReplacementFailed("Missing video proxy file to save.")
        }
        if !photo.isVideo && imageData == nil {
            throw PhotoLibraryError.proxyReplacementFailed("Missing image proxy data to save.")
        }

        let targetCreationDate = photo.parsedCreationDate
        var tempTaggedURL: URL?
        if photo.isVideo, let videoURL {
            tempTaggedURL = await ProxyGenerator.writeTaggedVideoCopyAsync(from: videoURL, masterHash: photo.hash)
        } else if let imageData {
            tempTaggedURL = ProxyGenerator.writeTaggedProxyImageData(imageData, masterHash: photo.hash)
        }

        let resolvedFileURL = tempTaggedURL
        let taggedFilename = "\(ProxyGenerator.proxyFilenamePrefix)\(prefixTag.isEmpty ? String(photo.hash.prefix(12)) : prefixTag).jpg"

        return try await withCheckedThrowingContinuation { continuation in
            var createdLocalId: String?
            PHPhotoLibrary.shared().performChanges({
                let createRequest: PHAssetChangeRequest?
                if photo.isVideo, let targetVideoURL = resolvedFileURL ?? videoURL {
                    createRequest = PHAssetChangeRequest.creationRequestForAssetFromVideo(atFileURL: targetVideoURL)
                } else if let targetImageURL = resolvedFileURL,
                          let fileReq = PHAssetChangeRequest.creationRequestForAssetFromImage(atFileURL: targetImageURL) {
                    createRequest = fileReq
                } else if let imageData {
                    // Always preserve PHOTOHUB_PROXY_<prefix16> originalFilename so proxies are never mistaken for new originals.
                    let req = PHAssetCreationRequest.forAsset()
                    let opts = PHAssetResourceCreationOptions()
                    opts.originalFilename = taggedFilename
                    req.addResource(with: .photo, data: imageData, options: opts)
                    createRequest = req
                } else {
                    createRequest = nil
                }

                createRequest?.creationDate = targetCreationDate
                createdLocalId = createRequest?.placeholderForCreatedAsset?.localIdentifier
            }, completionHandler: { success, error in
                ProxyGenerator.cleanupTempFile(resolvedFileURL)
                if success {
                    if let createdLocalId, !createdLocalId.isEmpty {
                        LocalProxyTracker.shared.markAsProxy(
                            assetId: createdLocalId,
                            proxySha256: photo.proxyHash ?? "",
                            masterHash: photo.hash,
                            originalName: photo.originalName
                        )
                    } else {
                        LocalProxyTracker.shared.markMasterHandledForPhotos(photo.hash)
                    }
                    continuation.resume(returning: createdLocalId ?? "")
                } else {
                    let message = error?.localizedDescription ?? "Could not save proxy to iPhone Photos."
                    continuation.resume(throwing: PhotoLibraryError.proxyReplacementFailed(message))
                }
            })
        }
    }

    /// Saves a full-resolution restored original (photo or video) back into Apple Photos,
    /// preserving original filename and creation timestamp.
    /// Validates that a downloaded device-proxy file has non-zero size and a valid image/video header.
    static func isValidMediaFileHeader(url: URL, isVideo: Bool) -> Bool {
        guard let fh = try? FileHandle(forReadingFrom: url) else { return false }
        defer { try? fh.close() }
        guard let head = try? fh.read(upToCount: 16), head.count >= 4 else { return false }
        let b = [UInt8](head)
        if isVideo {
            // MP4 / MOV ISO Base Media container ('ftyp' at byte offset 4)
            if b.count >= 8 && b[4] == 0x66 && b[5] == 0x74 && b[6] == 0x79 && b[7] == 0x70 { return true }
            return false
        }
        // JPEG (FF D8 FF), PNG (89 50 4E 47), HEIC/HEIF ('ftyp' at offset 4), WEBP ('RIFF'...'WEBP')
        if b[0] == 0xFF && b[1] == 0xD8 && b[2] == 0xFF { return true }
        if b[0] == 0x89 && b[1] == 0x50 && b[2] == 0x4E && b[3] == 0x47 { return true }
        if b.count >= 8 && b[4] == 0x66 && b[5] == 0x74 && b[6] == 0x79 && b[7] == 0x70 { return true }
        if b.count >= 12 && b[0] == 0x52 && b[1] == 0x49 && b[2] == 0x46 && b[3] == 0x46
            && b[8] == 0x57 && b[9] == 0x45 && b[10] == 0x42 && b[11] == 0x50 { return true }
        return false
    }

    /// Saves a wipe-recovered device proxy into Apple Photos with original `creationDate` and GPS `location`,
    /// closing the `PHPhotoLibraryChangeObserver` race window by tracking the placeholder ID in-flight
    /// and committing `(localId -> masterHash, .generatedProxy)` before releasing suppression.
    static func saveRestoredDeviceProxyToPhotosAsync(
        isVideo: Bool,
        originalFilename: String,
        creationDate: Date?,
        gpsLat: Double?,
        gpsLng: Double?,
        fileURL: URL,
        masterHash: String? = nil,
        proxySha256: String = "",
        masterSizeBytes: Int64? = nil,
        localProxySizeBytes: Int64? = nil,
        originalNameForTracker: String? = nil
    ) async throws -> String {
        LocalProxyTracker.shared.beginInFlightRestore()
        return try await withCheckedThrowingContinuation { continuation in
            var placeholderId: String?
            PHPhotoLibrary.shared().performChanges({
                let creationReq = PHAssetCreationRequest.forAsset()
                let options = PHAssetResourceCreationOptions()
                options.originalFilename = originalFilename
                creationReq.addResource(with: isVideo ? .video : .photo, fileURL: fileURL, options: options)
                creationReq.creationDate = creationDate
                if let lat = gpsLat, let lng = gpsLng, lat.isFinite, lng.isFinite {
                    creationReq.location = CLLocation(latitude: lat, longitude: lng)
                }
                if let id = creationReq.placeholderForCreatedAsset?.localIdentifier, !id.isEmpty {
                    placeholderId = id
                    LocalProxyTracker.shared.trackInFlightRestoredLocalId(id)
                }
            }) { success, error in
                let createdId = placeholderId ?? ""
                if success {
                    if !createdId.isEmpty, let masterHash, !masterHash.isEmpty {
                        LocalProxyTracker.shared.markAsProxy(
                            assetId: createdId,
                            proxySha256: proxySha256,
                            masterHash: masterHash,
                            originalName: originalNameForTracker ?? originalFilename,
                            masterSizeBytes: masterSizeBytes,
                            localProxySizeBytes: localProxySizeBytes
                        )
                    }
                    LocalProxyTracker.shared.endInFlightRestore(localIdentifier: createdId)
                    continuation.resume(returning: createdId)
                } else {
                    LocalProxyTracker.shared.endInFlightRestore(localIdentifier: createdId)
                    let msg = error?.localizedDescription ?? "Unknown error"
                    continuation.resume(throwing: PhotoLibraryError.proxyReplacementFailed(msg))
                }
            }
        }
    }

    /// Recombines a full-resolution still + paired `.mov` video into a native Apple Live Photo,
    /// closing the `PHPhotoLibraryChangeObserver` race window by persisting `(localId, masterHash, pairedVideoHash, .restoredOriginal)`
    /// inside the completion handler before releasing in-flight suppression.
    static func saveRestoredLivePhotoToPhotosAsync(
        photoURL: URL,
        photoFilename: String,
        pairedVideoURL: URL,
        videoFilename: String,
        creationDate: Date?,
        gpsLat: Double?,
        gpsLng: Double?,
        masterHash: String? = nil,
        pairedVideoHash: String? = nil
    ) async throws -> String {
        guard PHAssetCreationRequest.supportsAssetResourceTypes([
            NSNumber(value: PHAssetResourceType.photo.rawValue),
            NSNumber(value: PHAssetResourceType.pairedVideo.rawValue),
        ]) else {
            throw PhotoLibraryError.proxyReplacementFailed("This device does not support creating Live Photos via PhotoKit.")
        }
        let photoSize = Int64((try? FileManager.default.attributesOfItem(atPath: photoURL.path)[.size] as? NSNumber)?.int64Value ?? 0)
        let videoSize = Int64((try? FileManager.default.attributesOfItem(atPath: pairedVideoURL.path)[.size] as? NSNumber)?.int64Value ?? 0)
        guard photoSize > 0, videoSize > 0 else {
            throw PhotoLibraryError.proxyReplacementFailed("Downloaded Live Photo still or motion clip was empty.")
        }
        if let imgCid = extractImageContentIdentifier(from: photoURL),
           let vidCid = extractVideoContentIdentifier(from: pairedVideoURL),
           imgCid.caseInsensitiveCompare(vidCid) != .orderedSame {
            throw PhotoLibraryError.proxyReplacementFailed("Live Photo still and motion clip ContentIdentifier metadata do not match.")
        }

        LocalProxyTracker.shared.beginInFlightRestore()
        return try await withCheckedThrowingContinuation { continuation in
            var placeholderId: String?
            PHPhotoLibrary.shared().performChanges({
                let creationReq = PHAssetCreationRequest.forAsset()
                let photoOpts = PHAssetResourceCreationOptions()
                photoOpts.originalFilename = photoFilename
                creationReq.addResource(with: .photo, fileURL: photoURL, options: photoOpts)

                let videoOpts = PHAssetResourceCreationOptions()
                videoOpts.originalFilename = videoFilename
                creationReq.addResource(with: .pairedVideo, fileURL: pairedVideoURL, options: videoOpts)

                creationReq.creationDate = creationDate
                if let lat = gpsLat, let lng = gpsLng, lat.isFinite, lng.isFinite {
                    creationReq.location = CLLocation(latitude: lat, longitude: lng)
                }
                if let id = creationReq.placeholderForCreatedAsset?.localIdentifier, !id.isEmpty {
                    placeholderId = id
                    LocalProxyTracker.shared.trackInFlightRestoredLocalId(id)
                }
            }) { success, error in
                let createdId = placeholderId ?? ""
                if success {
                    if let masterHash, !masterHash.isEmpty {
                        LocalProxyTracker.shared.markRestoredOriginal(
                            assetId: createdId.isEmpty ? nil : createdId,
                            masterHash: masterHash,
                            pairedVideoHash: pairedVideoHash
                        )
                    }
                    LocalProxyTracker.shared.endInFlightRestore(localIdentifier: createdId)
                    continuation.resume(returning: createdId)
                } else {
                    LocalProxyTracker.shared.endInFlightRestore(localIdentifier: createdId)
                    let msg = error?.localizedDescription ?? "Unknown error"
                    continuation.resume(throwing: PhotoLibraryError.proxyReplacementFailed(msg))
                }
            }
        }
    }

    static func saveRestoredOriginalToPhotosAsync(
        photo: ServerPhoto,
        fileURL: URL
    ) async throws -> String {
        try await saveRestoredOriginalToPhotosAsync(
            isVideo: photo.isVideo,
            originalFilename: photo.originalName,
            creationDate: photo.parsedCreationDate,
            fileURL: fileURL,
            masterHash: photo.hash,
            pairedVideoHash: photo.pairedVideoHash
        )
    }

    static func saveRestoredOriginalToPhotosAsync(
        isVideo: Bool,
        originalFilename: String,
        creationDate: Date?,
        fileURL: URL,
        masterHash: String? = nil,
        pairedVideoHash: String? = nil
    ) async throws -> String {
        LocalProxyTracker.shared.beginInFlightRestore()
        return try await withCheckedThrowingContinuation { continuation in
            var placeholderId: String?
            PHPhotoLibrary.shared().performChanges({
                let request: PHAssetChangeRequest?
                if isVideo {
                    request = PHAssetChangeRequest.creationRequestForAssetFromVideo(atFileURL: fileURL)
                } else {
                    let creationReq = PHAssetCreationRequest.forAsset()
                    let options = PHAssetResourceCreationOptions()
                    options.originalFilename = originalFilename
                    creationReq.addResource(with: .photo, fileURL: fileURL, options: options)
                    request = creationReq
                }
                request?.creationDate = creationDate
                if let id = request?.placeholderForCreatedAsset?.localIdentifier, !id.isEmpty {
                    placeholderId = id
                    LocalProxyTracker.shared.trackInFlightRestoredLocalId(id)
                }
            }) { success, error in
                let createdId = placeholderId ?? ""
                if success {
                    if let masterHash, !masterHash.isEmpty {
                        LocalProxyTracker.shared.markRestoredOriginal(
                            assetId: createdId.isEmpty ? nil : createdId,
                            masterHash: masterHash,
                            pairedVideoHash: pairedVideoHash
                        )
                    }
                    LocalProxyTracker.shared.endInFlightRestore(localIdentifier: createdId)
                    continuation.resume(returning: createdId)
                } else {
                    LocalProxyTracker.shared.endInFlightRestore(localIdentifier: createdId)
                    let msg = error?.localizedDescription ?? "Unknown error"
                    continuation.resume(throwing: PhotoLibraryError.proxyReplacementFailed(msg))
                }
            }
        }
    }

    /// Commits a chronologically ordered batch of restored originals inside a SINGLE
    /// `PHPhotoLibrary.performChanges` transaction (preserving exact oldest-first insertion order
    /// while eliminating 10x-15x per-asset `photolibraryd` IPC overhead during Restore All).
    static func saveRestoredOriginalsBatchToPhotosAsync(
        _ items: [(photo: ServerPhoto, fileURL: URL)]
    ) async throws -> [String] {
        guard !items.isEmpty else { return [] }
        LocalProxyTracker.shared.beginInFlightRestore()
        return try await withCheckedThrowingContinuation { continuation in
            var placeholderIds: [String] = []
            placeholderIds.reserveCapacity(items.count)
            PHPhotoLibrary.shared().performChanges({
                for item in items {
                    let request: PHAssetChangeRequest?
                    if item.photo.isVideo {
                        request = PHAssetChangeRequest.creationRequestForAssetFromVideo(atFileURL: item.fileURL)
                    } else {
                        let creationReq = PHAssetCreationRequest.forAsset()
                        let options = PHAssetResourceCreationOptions()
                        options.originalFilename = item.photo.originalName
                        creationReq.addResource(with: .photo, fileURL: item.fileURL, options: options)
                        request = creationReq
                    }
                    request?.creationDate = item.photo.parsedCreationDate
                    let id = request?.placeholderForCreatedAsset?.localIdentifier ?? ""
                    if !id.isEmpty {
                        LocalProxyTracker.shared.trackInFlightRestoredLocalId(id)
                    }
                    placeholderIds.append(id)
                }
            }) { success, error in
                if success {
                    for (idx, item) in items.enumerated() where idx < placeholderIds.count {
                        let createdId = placeholderIds[idx]
                        LocalProxyTracker.shared.markRestoredOriginal(
                            assetId: createdId.isEmpty ? nil : createdId,
                            masterHash: item.photo.hash,
                            pairedVideoHash: item.photo.pairedVideoHash
                        )
                    }
                    LocalProxyTracker.shared.endInFlightRestore(localIdentifiers: placeholderIds)
                    continuation.resume(returning: placeholderIds)
                } else {
                    LocalProxyTracker.shared.endInFlightRestore(localIdentifiers: placeholderIds)
                    let msg = error?.localizedDescription ?? "Unknown error"
                    continuation.resume(throwing: PhotoLibraryError.proxyReplacementFailed(msg))
                }
            }
        }
    }

    /// Downloads the master original for `photo`, saves it into Apple Photos (optionally throttled
    /// via `photoWriteSemaphore` or ordered chronologically via `commitGate` for batch jobs),
    /// marks it restored locally, and protects it on the server.
    /// Unified default restore entry point implementing the iOS Restore Decision Matrix:
    /// - Standalone video -> restores video file (proxy in `.bulkProxy`, original in `.original`)
    /// - Live Photo (`isLivePhoto && pairedVideoHash != nil`) -> restores full native Live Photo by default
    ///   (both in `.original` and `.bulkProxy(restoreLiveAsLive: true)`), tagging `.restoredOriginal`
    ///   and refusing to silently downgrade on transient errors or `503 HOME_NODE_OFFLINE`.
    ///   If the server confirms the paired `.mov` is permanently missing (`404`), throws
    ///   `PhotoLibraryError.livePhotoPairedVideoMissing` so callers can offer an explicit "Save Still Only".
    /// - Static / non-Live photo (including Android Motion Photos viewed on iOS) -> restores static proxy
    ///   in `.bulkProxy` (`origin: .generatedProxy`) or full original still in `.original` (`origin: .restoredOriginal`).
    static func restoreMediaItem(
        photo: ServerPhoto,
        client: PhotoHubAPIClient,
        mode: RestoreMediaMode = .original,
        forceStillOnly: Bool = false,
        skipServerProtect: Bool = false,
        onStatus: (@Sendable (String) -> Void)? = nil,
        onProgress: (@Sendable (Int64, Int64?) -> Void)? = nil
    ) async throws -> RestoreMediaOutcome {
        let shouldRestoreLive: Bool = {
            guard !forceStillOnly, !photo.isVideo, photo.isLivePhotoAsset else { return false }
            switch mode {
            case .original:
                return true
            case .bulkProxy(let restoreLiveAsLive):
                return restoreLiveAsLive
            }
        }()

        // 1. Live Photo default restore path (still + paired .mov combined via PHAssetCreationRequest)
        if shouldRestoreLive, let pairedVideoHash = photo.pairedVideoHash, !pairedVideoHash.isEmpty {
            let effectiveName = photo.originalFilename ?? photo.originalName
            var photoURL: URL?
            var videoURL: URL?
            defer {
                if let p = photoURL { cleanupTempShareURL(p) }
                if let v = videoURL { cleanupTempShareURL(v) }
            }

            onStatus?("Downloading Live Photo still: \(effectiveName)")
            let downloadedPhoto = try await client.downloadMasterToTempFile(
                hash: photo.hash,
                preferredFilename: effectiveName,
                expectedSizeBytes: photo.size > 0 ? photo.size : nil,
                isVideo: false,
                onProgress: onProgress
            )
            photoURL = downloadedPhoto

            onStatus?("Downloading Live Photo motion clip: \(effectiveName)")
            let baseName = (effectiveName as NSString).deletingPathExtension
            let videoName = "\(baseName.isEmpty ? "LIVE" : baseName).MOV"
            let downloadedVideo: URL
            do {
                downloadedVideo = try await client.downloadMasterToTempFile(
                    hash: pairedVideoHash,
                    preferredFilename: videoName,
                    expectedSizeBytes: photo.pairedVideoSize,
                    isVideo: true
                )
            } catch let apiErr as APIClientError {
                if case .httpError(404, _) = apiErr {
                    throw PhotoLibraryError.livePhotoPairedVideoMissing(
                        "The paired Live Photo motion video (.MOV) was not found on the server (404)."
                    )
                }
                throw apiErr
            }
            videoURL = downloadedVideo

            onStatus?("Saving Live Photo to Apple Photos: \(effectiveName)")
            await MainActor.run { BackgroundBackupManager.shared.beginRestorePause() }
            let createdId: String
            do {
                createdId = try await saveRestoredLivePhotoToPhotosAsync(
                    photoURL: downloadedPhoto,
                    photoFilename: effectiveName,
                    pairedVideoURL: downloadedVideo,
                    videoFilename: videoName,
                    creationDate: photo.parsedCreationDate,
                    gpsLat: photo.gpsLat,
                    gpsLng: photo.gpsLng,
                    masterHash: photo.hash,
                    pairedVideoHash: pairedVideoHash
                )
                await MainActor.run { BackgroundBackupManager.shared.endRestorePause() }
            } catch {
                await MainActor.run { BackgroundBackupManager.shared.endRestorePause() }
                throw error
            }

            if !createdId.isEmpty {
                LocalProxyTracker.shared.markRestoredOriginal(
                    assetId: createdId,
                    masterHash: photo.hash,
                    pairedVideoHash: pairedVideoHash
                )
            }
            let updated: ServerPhoto?
            if skipServerProtect {
                updated = nil
            } else {
                updated = try? await client.setOriginalProtected(masterHash: photo.hash, protected: true)
                if updated == nil {
                    LocalProxyTracker.shared.markPendingProtectionSync(masterHashes: [photo.hash])
                }
            }
            let stillBytes = Int64((try? FileManager.default.attributesOfItem(atPath: downloadedPhoto.path)[.size] as? NSNumber)?.int64Value ?? 0)
            let movBytes = Int64((try? FileManager.default.attributesOfItem(atPath: downloadedVideo.path)[.size] as? NSNumber)?.int64Value ?? 0)
            return RestoreMediaOutcome(
                localIdentifier: createdId,
                savedBytes: max(0, stillBytes + movBytes),
                restoredAsLivePhoto: true,
                restoredAsProxy: false,
                updatedPhoto: updated,
                skippedPendingProxy: false
            )
        }

        // 2. Bulk proxy restore path for static photos & standalone videos (when mode == .bulkProxy)
        if case .bulkProxy = mode {
            let effectiveName = photo.originalFilename ?? photo.originalName
            onStatus?("Downloading small copy: \(effectiveName)")
            var tempFileURL: URL?
            defer {
                if let tmp = tempFileURL {
                    try? FileManager.default.removeItem(at: tmp)
                }
            }

            var downloadedURL: URL?
            for attempt in 0..<6 {
                if Task.isCancelled { throw CancellationError() }
                let result = try await client.downloadDeviceProxy(hash: photo.hash, generate: true)
                switch result {
                case .downloaded(let fileURL, _):
                    downloadedURL = fileURL
                case .generating(let retrySec):
                    onStatus?("Preparing small copy for \(effectiveName) (attempt \(attempt + 1)/6)…")
                    let backoffNs = UInt64(max(1, min(10, retrySec + attempt))) * 1_000_000_000
                    try? await Task.sleep(nanoseconds: backoffNs)
                }
                if downloadedURL != nil { break }
            }

            guard let fileURL = downloadedURL else {
                return RestoreMediaOutcome(
                    localIdentifier: "",
                    savedBytes: 0,
                    restoredAsLivePhoto: false,
                    restoredAsProxy: false,
                    updatedPhoto: nil,
                    skippedPendingProxy: true
                )
            }
            tempFileURL = fileURL

            let attrs = try? FileManager.default.attributesOfItem(atPath: fileURL.path)
            let fileSize = (attrs?[.size] as? NSNumber)?.int64Value ?? 0
            guard fileSize > 0, isValidMediaFileHeader(url: fileURL, isVideo: photo.isVideo) else {
                throw PhotoLibraryError.proxyReplacementFailed("Downloaded proxy file was empty or invalid.")
            }

            let proxySha = (try? ProxyGenerator.computeFileSHA256(url: fileURL)) ?? ""
            onStatus?("Saving to Apple Photos: \(effectiveName)")

            let prefixTag = ProxyGenerator.proxyPrefixTag(forMasterHash: photo.hash)
            let baseName = (effectiveName as NSString).deletingPathExtension
            let safeBase = baseName.isEmpty ? "MEDIA" : baseName
            let ext = fileURL.pathExtension.isEmpty ? (photo.isVideo ? "mp4" : "jpg") : fileURL.pathExtension
            let proxyFilename = prefixTag.isEmpty
                ? "\(safeBase).\(ext)"
                : "\(ProxyGenerator.proxyFilenamePrefix)\(prefixTag)_\(safeBase).\(ext)"

            let newAssetId = try await saveRestoredDeviceProxyToPhotosAsync(
                isVideo: photo.isVideo,
                originalFilename: proxyFilename,
                creationDate: photo.parsedCreationDate,
                gpsLat: photo.gpsLat,
                gpsLng: photo.gpsLng,
                fileURL: fileURL,
                masterHash: photo.hash,
                proxySha256: proxySha,
                masterSizeBytes: photo.size,
                localProxySizeBytes: fileSize,
                originalNameForTracker: effectiveName
            )
            if !newAssetId.isEmpty {
                LocalProxyTracker.shared.markAsProxy(
                    assetId: newAssetId,
                    proxySha256: proxySha,
                    masterHash: photo.hash,
                    originalName: effectiveName,
                    masterSizeBytes: photo.size,
                    localProxySizeBytes: fileSize
                )
            }
            return RestoreMediaOutcome(
                localIdentifier: newAssetId,
                savedBytes: fileSize,
                restoredAsLivePhoto: false,
                restoredAsProxy: true,
                updatedPhoto: nil,
                skippedPendingProxy: false
            )
        }

        // 3. Original restore path for static photos, standalone videos, or explicit still-only fallback
        let (updated, savedBytes) = try await restoreMasterToPhotos(
            photo: photo,
            client: client,
            skipServerProtect: skipServerProtect,
            allowLivePhotoRestore: false,
            onProgress: onProgress
        )
        return RestoreMediaOutcome(
            localIdentifier: LocalProxyTracker.shared.allTrackedLocalAssetIdsByMaster()[photo.hash.lowercased()]?.last ?? "",
            savedBytes: savedBytes,
            restoredAsLivePhoto: false,
            restoredAsProxy: false,
            updatedPhoto: updated,
            skippedPendingProxy: false
        )
    }

    static func restoreMasterToPhotos(
        photo: ServerPhoto,
        client: PhotoHubAPIClient,
        photoWriteSemaphore: AsyncSemaphore? = nil,
        commitGate: OrderedCommitGate? = nil,
        commitIndex: Int? = nil,
        precomputedOriginalMap: [String: String]? = nil,
        skipServerProtect: Bool = false,
        allowLivePhotoRestore: Bool = true,
        onProgress: (@Sendable (Int64, Int64?) -> Void)? = nil
    ) async throws -> (updatedPhoto: ServerPhoto?, savedBytes: Int64) {
        if allowLivePhotoRestore && !photo.isVideo && photo.isLivePhotoAsset {
            let outcome = try await restoreMediaItem(
                photo: photo,
                client: client,
                mode: .original,
                forceStillOnly: false,
                skipServerProtect: skipServerProtect,
                onProgress: onProgress
            )
            if let commitGate, let commitIndex {
                await commitGate.completeTurn(commitIndex)
            }
            return (outcome.updatedPhoto, outcome.savedBytes)
        }
        func releaseCommitTurnIfNeeded() async {
            if let commitGate, let commitIndex {
                await commitGate.completeTurn(commitIndex)
            }
        }

        // Strict duplicate guard: if the full-resolution original ALREADY exists in Apple Photos,
        // link and protect it immediately without downloading or writing a second duplicate copy.
        if let existingOriginalId = findExistingLiveOriginalAssetId(for: photo, precomputedOriginalMap: precomputedOriginalMap) {
            await releaseCommitTurnIfNeeded()
            LocalProxyTracker.shared.markRestoredOriginal(assetId: existingOriginalId, masterHash: photo.hash)
            let updated: ServerPhoto?
            if skipServerProtect {
                updated = nil
            } else {
                updated = try? await client.setOriginalProtected(masterHash: photo.hash, protected: true)
                if updated == nil {
                    LocalProxyTracker.shared.markPendingProtectionSync(masterHashes: [photo.hash])
                }
            }
            return (updated, max(0, photo.size))
        }

        await client.warmConnectionIfNeeded()
        // Read directly from OriginalDownloadCache (zero unnecessary APFS temp copy before PhotoKit import)
        let cachedURL: URL
        do {
            cachedURL = try await OriginalDownloadCache.shared.getOrFetchOriginal(
                hash: photo.hash,
                preferredFilename: photo.originalName,
                expectedSizeBytes: photo.size > 0 ? photo.size : nil,
                isVideo: photo.isVideo,
                client: client,
                onProgress: onProgress
            )
        } catch {
            await releaseCommitTurnIfNeeded()
            throw error
        }

        let fileSize = (try? cachedURL.resourceValues(forKeys: [.fileSizeKey]).fileSize).map { Int64($0) } ?? photo.size
        let wasAlreadyRestored = LocalProxyTracker.shared.isRestoredMasterHash(photo.hash)

        if let commitGate, let commitIndex {
            let canCommit = await commitGate.waitForTurn(commitIndex)
            if !canCommit {
                await releaseCommitTurnIfNeeded()
                throw CancellationError()
            }
        }

        // Pause background auto-upload observer and pre-mark the master hash BEFORE writing to Photos
        // so there is zero race window where the newly saved original could be scanned for re-upload.
        await MainActor.run { BackgroundBackupManager.shared.beginRestorePause() }
        LocalProxyTracker.shared.markRestoredOriginal(assetId: nil, masterHash: photo.hash)

        if let sem = photoWriteSemaphore {
            await sem.acquire()
        }
        let createdLocalId: String
        do {
            createdLocalId = try await saveRestoredOriginalToPhotosAsync(photo: photo, fileURL: cachedURL)
            if let sem = photoWriteSemaphore {
                await sem.release()
            }
            await releaseCommitTurnIfNeeded()
        } catch {
            if let sem = photoWriteSemaphore {
                await sem.release()
            }
            await releaseCommitTurnIfNeeded()
            if !wasAlreadyRestored {
                LocalProxyTracker.shared.clearRestoredProtection(masterHash: photo.hash)
            }
            await MainActor.run { BackgroundBackupManager.shared.endRestorePause() }
            throw error
        }

        // Attach the created PHAsset localIdentifier before resuming observers, then protect on server.
        LocalProxyTracker.shared.markRestoredOriginal(
            assetId: createdLocalId.isEmpty ? nil : createdLocalId,
            masterHash: photo.hash
        )
        await MainActor.run { BackgroundBackupManager.shared.endRestorePause() }
        let updated: ServerPhoto?
        if skipServerProtect {
            updated = nil
        } else {
            updated = try? await client.setOriginalProtected(masterHash: photo.hash, protected: true)
            if updated == nil {
                LocalProxyTracker.shared.markPendingProtectionSync(masterHashes: [photo.hash])
            }
        }
        return (updated, fileSize)
    }

    func testDeletePromptOnLatestAsset(completion: @escaping (String) -> Void) {
        requestAuthorization { status in
            let authText = Self.authLabel(status)
            guard status == .authorized || status == .limited else {
                completion("Auth is \(authText). Change Settings -> photoHub -> Photos to Full Access.")
                return
            }

            let opts = PHFetchOptions()
            opts.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
            opts.fetchLimit = 1
            let latest = PHAsset.fetchAssets(with: .image, options: opts)
            guard let asset = latest.firstObject else {
                completion("Auth: \(authText), but no photos found in library.")
                return
            }

            let info = "Auth=\(authText), Size=\(asset.pixelWidth)x\(asset.pixelHeight), CanDelete=\(asset.canPerform(.delete)), Src=\(asset.sourceType.rawValue)"
            self.deleteOriginalAssets([asset]) { result in
                switch result {
                case .success(.deleted(let ids)):
                    completion("Prompt appeared and deleted \(ids.count) item(s)! (\(info))")
                case .success(.cancelledByUser):
                    completion("Native iOS Delete prompt DID appear! (User tapped Don't Allow; \(info))")
                case .failure(let error):
                    completion("Failed (\(info)): \(error.localizedDescription)")
                }
            }
        }
    }

    private static func authLabel(_ status: PHAuthorizationStatus) -> String {
        switch status {
        case .authorized: return "Full Access"
        case .limited: return "Limited Access"
        case .denied: return "Denied"
        case .restricted: return "Restricted"
        case .notDetermined: return "Not Determined"
        @unknown default: return "Unknown(\(status.rawValue))"
        }
    }

    private static func pickOriginalResource(from resources: [PHAssetResource], isLivePhoto: Bool = false) -> PHAssetResource? {
        if isLivePhoto {
            // If edited (both rendered full-size resources exist), keep the pair consistent
            if let editedStill = resources.first(where: { $0.type == .fullSizePhoto }),
               resources.contains(where: { $0.type == .fullSizePairedVideo }) {
                return editedStill
            }
            if let origStill = resources.first(where: { $0.type == .photo }) {
                return origStill
            }
        }
        return resources.first(where: { $0.type == .photo || $0.type == .video })
            ?? resources.first(where: { $0.type == .fullSizePhoto || $0.type == .fullSizeVideo })
            ?? resources.first
    }
}

struct OriginalShareInput: Sendable {
    let assetId: String?
    let fileURL: URL?
    let filenameHint: String?
    let masterHashHint: String?
    let isVideo: Bool
    let creationDateHint: Date?
    let pixelWidth: Int?
    let pixelHeight: Int?
    let durationSeconds: Double?
    let fileSizeBytes: Int64?

    init(
        assetId: String?,
        fileURL: URL?,
        filenameHint: String?,
        masterHashHint: String?,
        isVideo: Bool,
        creationDateHint: Date? = nil,
        pixelWidth: Int? = nil,
        pixelHeight: Int? = nil,
        durationSeconds: Double? = nil,
        fileSizeBytes: Int64? = nil
    ) {
        self.assetId = assetId
        self.fileURL = fileURL
        self.filenameHint = filenameHint
        self.masterHashHint = masterHashHint
        self.isVideo = isVideo
        self.creationDateHint = creationDateHint
        self.pixelWidth = pixelWidth
        self.pixelHeight = pixelHeight
        self.durationSeconds = durationSeconds
        self.fileSizeBytes = fileSizeBytes
    }

    var displayName: String {
        if let hint = filenameHint?.trimmingCharacters(in: .whitespacesAndNewlines), !hint.isEmpty {
            return URL(fileURLWithPath: hint).lastPathComponent
        }
        if let urlName = fileURL?.lastPathComponent, !urlName.isEmpty {
            return urlName
        }
        if let hash = masterHashHint, !hash.isEmpty {
            return "original_\(String(hash.prefix(8)))"
        }
        return isVideo ? "Video" : "Photo"
    }
}

struct ResolvedOriginalDownload: Identifiable, Sendable {
    let id = UUID()
    let masterHash: String
    let fileURL: URL
    let originalName: String
    let sizeBytes: Int64
    let isVideo: Bool
    let creationDate: Date?
}

private enum BatchOriginalFetchItemOutcome: Sendable {
    case resolved(index: Int, download: ResolvedOriginalDownload)
    case unresolved(index: Int, input: OriginalShareInput, errorMessage: String?)
    case authExpired
}

private struct SendableClientBox: @unchecked Sendable {
    let client: PhotoHubAPIClient
}

/// Persistent LRU disk cache + ref-counted single-flight coalescer for downloaded originals.
final class OriginalDownloadCache: @unchecked Sendable {
    static let shared = OriginalDownloadCache()

    private static let maxCacheBytes: Int64 = 100 * 1024 * 1024
    private static let cacheFolderName = "photohub_originals_cache"

    private final class InFlightEntry: @unchecked Sendable {
        let id: UUID
        let task: Task<URL, Error>
        var waiterIDs = Set<UUID>()

        init(id: UUID, task: Task<URL, Error>, waiterID: UUID) {
            self.id = id
            self.task = task
            self.waiterIDs.insert(waiterID)
        }
    }

    private let lock = NSLock()
    private var inFlight: [String: InFlightEntry] = [:]
    private var entryCallbacks: [UUID: [UUID: @Sendable (Int64, Int64?) -> Void]] = [:]

    private init() {}

    private var cacheRootDirectory: URL {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return base.appendingPathComponent(Self.cacheFolderName, isDirectory: true)
    }

    private static func normalizeHash(_ raw: String) -> String {
        raw.trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .filter { $0.isASCII && ($0.isLetter || $0.isNumber) }
    }

    private func itemDirectory(forNormalizedHash normHash: String) -> URL {
        cacheRootDirectory.appendingPathComponent(String(normHash.prefix(24)), isDirectory: true)
    }

    func getCachedOriginal(hash: String, expectedSizeBytes: Int64? = nil) -> URL? {
        let normHash = Self.normalizeHash(hash)
        guard !normHash.isEmpty else { return nil }
        let dir = itemDirectory(forNormalizedHash: normHash)
        let fm = FileManager.default
        guard let entries = try? fm.contentsOfDirectory(
            at: dir,
            includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey],
            options: [.skipsHiddenFiles]
        ) else {
            return nil
        }

        for candidate in entries {
            let name = candidate.lastPathComponent
            if name.hasPrefix(".") || name.hasSuffix(".part") {
                continue
            }
            guard let values = try? candidate.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
                  values.isRegularFile == true,
                  let byteCount = values.fileSize,
                  byteCount > 0 else {
                continue
            }
            let actualSize = Int64(byteCount)
            if let expected = expectedSizeBytes, expected > 0, actualSize != expected {
                try? fm.removeItem(at: candidate)
                continue
            }
            try? fm.setAttributes([.modificationDate: Date()], ofItemAtPath: candidate.path)
            return candidate
        }
        return nil
    }

    func removeCachedOriginals(hashes: [String]) {
        let normHashes = Set(hashes.map(Self.normalizeHash).filter { !$0.isEmpty })
        guard !normHashes.isEmpty else { return }

        var tasksToCancel: [Task<URL, Error>] = []
        lock.lock()
        for h in normHashes {
            if let entry = inFlight.removeValue(forKey: h) {
                tasksToCancel.append(entry.task)
            }
        }
        lock.unlock()

        for t in tasksToCancel {
            t.cancel()
        }

        let fm = FileManager.default
        for h in normHashes {
            try? fm.removeItem(at: itemDirectory(forNormalizedHash: h))
        }
    }

    func totalCacheBytes() -> Int64 {
        let fm = FileManager.default
        let root = cacheRootDirectory
        guard fm.fileExists(atPath: root.path),
              let enumerator = fm.enumerator(
                  at: root,
                  includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey],
                  options: []
              ) else {
            return 0
        }
        var total: Int64 = 0
        for case let fileURL as URL in enumerator {
            if let vals = try? fileURL.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
               vals.isRegularFile == true,
               let sz = vals.fileSize {
                total += Int64(sz)
            }
        }
        return total
    }

    func clearAll() {
        var tasksToCancel: [Task<URL, Error>] = []
        lock.lock()
        for entry in inFlight.values {
            tasksToCancel.append(entry.task)
        }
        inFlight.removeAll()
        entryCallbacks.removeAll()
        lock.unlock()

        for t in tasksToCancel {
            t.cancel()
        }
        try? FileManager.default.removeItem(at: cacheRootDirectory)
    }

    func getOrFetchOriginal(
        hash: String,
        preferredFilename: String? = nil,
        expectedSizeBytes: Int64? = nil,
        isVideo: Bool = false,
        client: PhotoHubAPIClient,
        onProgress: (@Sendable (Int64, Int64?) -> Void)? = nil
    ) async throws -> URL {
        let normHash = Self.normalizeHash(hash)
        guard !normHash.isEmpty else {
            throw APIClientError.invalidResponse
        }

        if let cached = getCachedOriginal(hash: normHash, expectedSizeBytes: expectedSizeBytes) {
            let attrs = try? FileManager.default.attributesOfItem(atPath: cached.path)
            let sz = (attrs?[.size] as? NSNumber)?.int64Value ?? expectedSizeBytes ?? 0
            if sz > 0 {
                onProgress?(sz, sz)
            }
            return cached
        }

        let waiterID = UUID()
        let clientBox = SendableClientBox(client: client)
        let entry = acquireEntry(
            normHash: normHash,
            waiterID: waiterID,
            preferredFilename: preferredFilename,
            expectedSizeBytes: expectedSizeBytes,
            isVideo: isVideo,
            clientBox: clientBox,
            onProgress: onProgress
        )

        return try await withTaskCancellationHandler {
            defer { releaseWaiter(normHash: normHash, entry: entry, waiterID: waiterID, cancelIfUnused: false) }
            try Task.checkCancellation()
            return try await entry.task.value
        } onCancel: {
            releaseWaiter(normHash: normHash, entry: entry, waiterID: waiterID, cancelIfUnused: true)
        }
    }

    func getOrFetchShareCopy(
        hash: String,
        preferredFilename: String? = nil,
        expectedSizeBytes: Int64? = nil,
        isVideo: Bool = false,
        client: PhotoHubAPIClient,
        onProgress: (@Sendable (Int64, Int64?) -> Void)? = nil
    ) async throws -> URL {
        let cachedURL = try await getOrFetchOriginal(
            hash: hash,
            preferredFilename: preferredFilename,
            expectedSizeBytes: expectedSizeBytes,
            isVideo: isVideo,
            client: client,
            onProgress: onProgress
        )

        let fm = FileManager.default
        let shareDir = StorageCleanupService.makeScopedTempDirectory(prefix: "photohub_share")
        let targetURL = shareDir.appendingPathComponent(cachedURL.lastPathComponent)
        if fm.fileExists(atPath: targetURL.path) {
            try? fm.removeItem(at: targetURL)
        }
        // APFS copyItem clones extents cleanly while giving callers a disposable temp path.
        try fm.copyItem(at: cachedURL, to: targetURL)
        return targetURL
    }

    private func emitProgress(entryID: UUID, downloaded: Int64, total: Int64?) {
        lock.lock()
        let callbacks = entryCallbacks[entryID].map { Array($0.values) } ?? []
        lock.unlock()
        for cb in callbacks {
            cb(downloaded, total)
        }
    }

    private func acquireEntry(
        normHash: String,
        waiterID: UUID,
        preferredFilename: String?,
        expectedSizeBytes: Int64?,
        isVideo: Bool,
        clientBox: SendableClientBox,
        onProgress: (@Sendable (Int64, Int64?) -> Void)?
    ) -> InFlightEntry {
        lock.lock()
        defer { lock.unlock() }

        if let existing = inFlight[normHash], !existing.task.isCancelled {
            existing.waiterIDs.insert(waiterID)
            if let onProgress {
                entryCallbacks[existing.id, default: [:]][waiterID] = onProgress
            }
            return existing
        }

        let entryID = UUID()
        if let onProgress {
            entryCallbacks[entryID] = [waiterID: onProgress]
        }
        let task = Task<URL, Error> { [self] in
            defer {
                self.lock.lock()
                if self.inFlight[normHash]?.id == entryID {
                    self.inFlight.removeValue(forKey: normHash)
                }
                self.entryCallbacks.removeValue(forKey: entryID)
                self.lock.unlock()
            }
            return try await self.downloadIntoCache(
                entryID: entryID,
                normHash: normHash,
                preferredFilename: preferredFilename,
                expectedSizeBytes: expectedSizeBytes,
                isVideo: isVideo,
                client: clientBox.client
            )
        }
        let createdEntry = InFlightEntry(id: entryID, task: task, waiterID: waiterID)
        inFlight[normHash] = createdEntry
        return createdEntry
    }

    private func releaseWaiter(
        normHash: String,
        entry: InFlightEntry,
        waiterID: UUID,
        cancelIfUnused: Bool
    ) {
        var taskToCancel: Task<URL, Error>?
        lock.lock()
        entryCallbacks[entry.id]?.removeValue(forKey: waiterID)
        let removed = entry.waiterIDs.remove(waiterID) != nil
        if removed && cancelIfUnused && entry.waiterIDs.isEmpty {
            if inFlight[normHash]?.id == entry.id {
                inFlight.removeValue(forKey: normHash)
            }
            entryCallbacks.removeValue(forKey: entry.id)
            taskToCancel = entry.task
        }
        lock.unlock()
        taskToCancel?.cancel()
    }

    private func downloadIntoCache(
        entryID: UUID,
        normHash: String,
        preferredFilename: String?,
        expectedSizeBytes: Int64?,
        isVideo: Bool,
        client: PhotoHubAPIClient
    ) async throws -> URL {
        if let cached = getCachedOriginal(hash: normHash, expectedSizeBytes: expectedSizeBytes) {
            return cached
        }

        let fm = FileManager.default
        let destDir = itemDirectory(forNormalizedHash: normHash)
        try fm.createDirectory(at: destDir, withIntermediateDirectories: true)

        let stageDir = destDir.appendingPathComponent(".stage_\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: stageDir, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: stageDir) }

        let stagedURL = try await client.downloadMasterToDirectory(
            hash: normHash,
            destinationDir: stageDir,
            preferredFilename: preferredFilename,
            expectedSizeBytes: expectedSizeBytes,
            isVideo: isVideo,
            onProgress: { [self] down, total in
                self.emitProgress(entryID: entryID, downloaded: down, total: total)
            }
        )
        try Task.checkCancellation()

        let finalURL = destDir.appendingPathComponent(stagedURL.lastPathComponent)
        if let existingItems = try? fm.contentsOfDirectory(at: destDir, includingPropertiesForKeys: nil) {
            for existing in existingItems where existing.lastPathComponent != stageDir.lastPathComponent {
                try? fm.removeItem(at: existing)
            }
        }
        try fm.moveItem(at: stagedURL, to: finalURL)
        try? fm.setAttributes([.modificationDate: Date()], ofItemAtPath: finalURL.path)
        pruneAndEnforceBudget(keepingDirName: destDir.lastPathComponent)
        return finalURL
    }

    private func pruneAndEnforceBudget(keepingDirName: String) {
        let fm = FileManager.default
        let root = cacheRootDirectory
        guard let itemDirs = try? fm.contentsOfDirectory(
            at: root,
            includingPropertiesForKeys: [.isDirectoryKey, .contentModificationDateKey],
            options: [.skipsHiddenFiles]
        ) else {
            return
        }

        struct CacheEntryMeta {
            let dir: URL
            let dirName: String
            let totalBytes: Int64
            let lastModified: Date
        }

        var metas: [CacheEntryMeta] = []
        var totalBytes: Int64 = 0

        for dir in itemDirs {
            let dirName = dir.lastPathComponent
            guard let files = try? fm.contentsOfDirectory(
                at: dir,
                includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey],
                options: []
            ) else {
                continue
            }
            var entryBytes: Int64 = 0
            var newestDate = Date.distantPast
            for file in files {
                let name = file.lastPathComponent
                if name.hasPrefix(".") || name.hasSuffix(".part") {
                    if name.hasPrefix(".stage_") || name.hasSuffix(".part") {
                        let mod = (try? file.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? Date()
                        if Date().timeIntervalSince(mod) > 1800 {
                            try? fm.removeItem(at: file)
                        }
                    }
                    continue
                }
                if let vals = try? file.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey]),
                   vals.isRegularFile == true {
                    entryBytes += Int64(vals.fileSize ?? 0)
                    if let m = vals.contentModificationDate, m > newestDate {
                        newestDate = m
                    }
                }
            }
            if entryBytes == 0 {
                if dirName != keepingDirName {
                    try? fm.removeItem(at: dir)
                }
                continue
            }
            totalBytes += entryBytes
            metas.append(CacheEntryMeta(dir: dir, dirName: dirName, totalBytes: entryBytes, lastModified: newestDate))
        }

        guard totalBytes > Self.maxCacheBytes else { return }
        let sortedOldestFirst = metas.sorted { $0.lastModified < $1.lastModified }
        for entry in sortedOldestFirst {
            if totalBytes <= Self.maxCacheBytes { break }
            if entry.dirName == keepingDirName { continue }
            try? fm.removeItem(at: entry.dir)
            totalBytes -= entry.totalBytes
        }
    }
}

private actor BatchShareStatusTracker {
    private var completedCount: Int = 0
    private let totalCount: Int
    private let onProgress: @MainActor (_ completed: Int, _ total: Int, _ fraction: Double?, _ stage: String) -> Void

    init(
        totalCount: Int,
        onProgress: @MainActor @escaping (_ completed: Int, _ total: Int, _ fraction: Double?, _ stage: String) -> Void
    ) {
        self.totalCount = totalCount
        self.onProgress = onProgress
    }

    func emitByteProgress(_ stage: String, itemFraction: Double? = nil) async {
        let overall: Double?
        if totalCount > 0, let itemFraction {
            let clamped = min(1.0, max(0.0, itemFraction))
            overall = min(1.0, (Double(completedCount) + clamped) / Double(totalCount))
        } else if totalCount > 0 && completedCount > 0 {
            overall = min(1.0, Double(completedCount) / Double(totalCount))
        } else {
            overall = nil
        }
        await onProgress(completedCount, totalCount, overall, stage)
    }

    func recordItemCompleted() async {
        completedCount += 1
        let overall = totalCount > 0 ? min(1.0, Double(completedCount) / Double(totalCount)) : 1.0
        let stage = totalCount > 1
            ? "Prepared \(completedCount) of \(totalCount) item(s)..."
            : "Finishing original..."
        await onProgress(completedCount, totalCount, overall, stage)
    }
}

enum OriginalMediaResolver {
    static func resolveMaster(
        input: OriginalShareInput,
        cachedPhotos: [ServerPhoto],
        client: PhotoHubAPIClient
    ) async throws -> (masterHash: String, originalName: String?, expectedSizeBytes: Int64?)? {
        // 1. Explicit masterHash / proxyHash / prefix query parameter (from Share Extension, Shortcuts, or URL scheme)
        if let hint = input.masterHashHint?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .filter({ $0.isHexDigit }),
           hint.count >= 8 {
            if hint.count == 64 {
                if let knownMaster = LocalProxyTracker.shared.masterHash(forProxySha256: hint) {
                    let match = cachedPhotos.first(where: { $0.hash.lowercased() == knownMaster.lowercased() })
                    return (knownMaster, match?.originalName ?? input.filenameHint, match?.size)
                }
                if let cachedByHash = cachedPhotos.first(where: {
                    $0.hash.lowercased() == hint || ($0.proxyHash?.lowercased() == hint)
                }) {
                    return (cachedByHash.hash, cachedByHash.originalName, cachedByHash.size)
                }
                let check = try await client.checkHash(hint)
                if check.exists {
                    let resolved = check.masterHash ?? hint
                    let cachedMatch = cachedPhotos.first(where: { $0.hash.lowercased() == resolved.lowercased() })
                    var resolvedName = check.originalName ?? cachedMatch?.originalName
                    var resolvedSize = check.size ?? cachedMatch?.size
                    if resolvedName == nil || resolvedName?.isEmpty == true || resolvedSize == nil {
                        if let prefixMatch = try? await matchPrefix(String(resolved.prefix(16)), cachedPhotos: cachedPhotos, client: client) {
                            if resolvedName == nil || resolvedName?.isEmpty == true {
                                resolvedName = prefixMatch.originalName
                            }
                            if resolvedSize == nil {
                                resolvedSize = prefixMatch.size
                            }
                        }
                    }
                    return (resolved, resolvedName ?? input.filenameHint, resolvedSize)
                }
                // If iOS re-encoded the shared file so the SHA-256 didn't match, fall through cleanly
                // to filename prefix / embedded tag / Apple Photos metadata matching below!
            } else if let match = try await matchPrefix(hint, cachedPhotos: cachedPhotos, client: client) {
                return (match.hash, match.originalName, match.size)
            }
        }

        // 2. Local tracker lookup + Photos PHAssetResource metadata (zero iCloud download)
        if let assetId = input.assetId, !assetId.isEmpty {
            if let tracked = LocalProxyTracker.shared.anyMasterLookup(forAssetId: assetId) {
                let match = cachedPhotos.first(where: {
                    $0.hash.caseInsensitiveCompare(tracked.masterHash) == .orderedSame
                })
                return (tracked.masterHash, tracked.originalName ?? match?.originalName, match?.size)
            }

            let rwAuth = PHPhotoLibrary.authorizationStatus(for: .readWrite)
            if rwAuth == .authorized || rwAuth == .limited,
               let asset = PHAsset.fetchAssets(withLocalIdentifiers: [assetId], options: nil).firstObject,
               let proxyMatch = PhotoLibraryService.proxyHashPrefixFromAssetResources(asset) {
                if let match = try await matchPrefix(proxyMatch.prefix, cachedPhotos: cachedPhotos, client: client) {
                    return (match.hash, match.originalName, match.size)
                }
            }
        }

        // 3. Filename prefix PHOTOHUB_PROXY_<prefix16>
        let nameCandidates = [input.filenameHint, input.fileURL?.lastPathComponent].compactMap { $0 }
        for rawName in nameCandidates {
            if let prefix = ProxyGenerator.extractMasterHashPrefix(fromProxyFilename: rawName),
               let match = try await matchPrefix(prefix, cachedPhotos: cachedPhotos, client: client) {
                return (match.hash, match.originalName, match.size)
            }
        }

        // 4. Embedded EXIF UserComment / TIFF ImageDescription / MP4 QuickTime udta PhotoHubProxy:<hash>
        if let fileURL = input.fileURL {
            if let embedded = await ProxyGenerator.extractEmbeddedProxyMasterHash(
                fromFileURL: fileURL,
                isVideo: input.isVideo
            ) {
                let norm = embedded.lowercased()
                if norm.count == 64 {
                    let match = cachedPhotos.first(where: { $0.hash.lowercased() == norm })
                    return (match?.hash ?? norm, match?.originalName ?? input.filenameHint, match?.size)
                } else if let match = try await matchPrefix(norm, cachedPhotos: cachedPhotos, client: client) {
                    return (match.hash, match.originalName, match.size)
                }
            }

            // 5. Stream SHA-256 -> LocalProxyTracker proxy map / cached server index / GET /api/check/:sha
            let sha = try ProxyGenerator.computeFileSHA256(url: fileURL).lowercased()
            if let knownMaster = LocalProxyTracker.shared.masterHash(forProxySha256: sha) {
                let match = cachedPhotos.first(where: { $0.hash.lowercased() == knownMaster.lowercased() })
                return (knownMaster, match?.originalName ?? input.filenameHint, match?.size)
            }
            if let cachedByHash = cachedPhotos.first(where: {
                $0.hash.lowercased() == sha || ($0.proxyHash?.lowercased() == sha)
            }) {
                return (cachedByHash.hash, cachedByHash.originalName, cachedByHash.size)
            }

            let check = try await client.checkHash(sha)
            if check.exists {
                let resolved = check.masterHash ?? sha
                let cachedMatch = cachedPhotos.first(where: { $0.hash.lowercased() == resolved.lowercased() })
                var resolvedName = check.originalName ?? cachedMatch?.originalName
                var resolvedSize = check.size ?? cachedMatch?.size
                if resolvedName == nil || resolvedName?.isEmpty == true || resolvedSize == nil {
                    if let prefixMatch = try? await matchPrefix(String(resolved.prefix(16)), cachedPhotos: cachedPhotos, client: client) {
                        if resolvedName == nil || resolvedName?.isEmpty == true {
                            resolvedName = prefixMatch.originalName
                        }
                        if resolvedSize == nil {
                            resolvedSize = prefixMatch.size
                        }
                    }
                }
                return (resolved, resolvedName ?? input.filenameHint, resolvedSize)
            }
        }

        // 6. Zero-copy filename + creation date metadata matching (handles Shortcuts "Get Name" and large
        // videos where iOS Shortcuts could not export bytes or transcoded/stripped metadata).
        if let rawHint = input.filenameHint?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawHint.isEmpty {
            if let matchedByMeta = await matchByFilenameMetadata(
                rawHint,
                creationDateHint: input.creationDateHint,
                preferVideo: input.isVideo,
                cachedPhotos: cachedPhotos,
                client: client
            ) {
                return matchedByMeta
            }
        }

        // 7. Capture-fingerprint matching (EXIF/QuickTime capture timestamp + video duration + pixel dimensions):
        // handles Apple Photos Share Sheet exports where iOS renamed the staged file to a random UUID
        // AND stripped/re-encoded EXIF/MP4 metadata!
        if input.creationDateHint != nil || input.durationSeconds != nil || input.fileSizeBytes != nil {
            if let matchedByFingerprint = await matchByCaptureFingerprint(
                input: input,
                cachedPhotos: cachedPhotos,
                client: client
            ) {
                return matchedByFingerprint
            }
        }

        return nil
    }

    private static func matchByCaptureFingerprint(
        input: OriginalShareInput,
        cachedPhotos: [ServerPhoto],
        client: PhotoHubAPIClient
    ) async -> (masterHash: String, originalName: String?, expectedSizeBytes: Int64?)? {
        guard let targetDate = input.creationDateHint else { return nil }
        let targetMediaType: PHAssetMediaType = input.isVideo ? .video : .image

        // 7a. Search live Apple Photos PHAssets within ±5s of true EXIF/QuickTime capture date
        let rwAuth = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        if rwAuth == .authorized || rwAuth == .limited {
            let fetchOptions = PHFetchOptions()
            let start = targetDate.addingTimeInterval(-5) as NSDate
            let end = targetDate.addingTimeInterval(5) as NSDate
            fetchOptions.predicate = NSPredicate(
                format: "mediaType == %d AND creationDate >= %@ AND creationDate <= %@",
                targetMediaType.rawValue,
                start,
                end
            )
            let assets = PHAsset.fetchAssets(with: fetchOptions)
            var bestCandidate: (asset: PHAsset, score: Double)?

            for i in 0..<assets.count {
                let asset = assets.object(at: i)
                var score = 0.0
                if let assetDate = asset.creationDate {
                    let dt = abs(assetDate.timeIntervalSince(targetDate))
                    score += max(0.0, 5.0 - dt) * 10.0
                }
                if input.isVideo, let dur = input.durationSeconds, dur > 0 {
                    let durDiff = abs(asset.duration - dur)
                    if durDiff <= 0.75 {
                        score += 40.0 - (durDiff * 20.0)
                    } else if durDiff > 2.0 {
                        continue
                    }
                }
                if let w = input.pixelWidth, let h = input.pixelHeight, w > 0, h > 0 {
                    let sameOrient = (asset.pixelWidth == w && asset.pixelHeight == h)
                    let swapped = (asset.pixelWidth == h && asset.pixelHeight == w)
                    if sameOrient || swapped {
                        score += 25.0
                    }
                }
                if bestCandidate == nil || score > bestCandidate!.score {
                    bestCandidate = (asset, score)
                }
            }

            if let asset = bestCandidate?.asset {
                if let tracked = LocalProxyTracker.shared.anyMasterLookup(forAssetId: asset.localIdentifier) {
                    let cachedMatch = cachedPhotos.first(where: {
                        $0.hash.caseInsensitiveCompare(tracked.masterHash) == .orderedSame
                    })
                    return (
                        masterHash: tracked.masterHash,
                        originalName: tracked.originalName ?? cachedMatch?.originalName,
                        expectedSizeBytes: cachedMatch?.size
                    )
                }
                let info = PhotoLibraryService.inspectAssetResources(for: asset)
                if let proxyMatch = info.proxyMatch,
                   let match = try? await matchPrefix(proxyMatch.prefix, cachedPhotos: cachedPhotos, client: client) {
                    return (masterHash: match.hash, originalName: match.originalName, expectedSizeBytes: match.size)
                }
                if let resName = info.originalFilename, !resName.isEmpty {
                    if let byName = await matchByFilenameMetadata(
                        resName,
                        creationDateHint: asset.creationDate ?? targetDate,
                        preferVideo: input.isVideo,
                        cachedPhotos: cachedPhotos,
                        client: client
                    ) {
                        return byName
                    }
                }
            }
        }

        // 7b. Fallback: match directly against server catalog by true capture timestamp + mediaType
        func findInServerList(_ list: [ServerPhoto]) -> ServerPhoto? {
            let candidates = list.compactMap { photo -> (ServerPhoto, TimeInterval)? in
                guard photo.isVideo == input.isVideo,
                      let pDate = photo.parsedCreationDate else { return nil }
                let diff = abs(pDate.timeIntervalSince(targetDate))
                guard diff <= 5.0 else { return nil }
                return (photo, diff)
            }
            guard !candidates.isEmpty else { return nil }
            if candidates.count == 1 { return candidates[0].0 }
            if let sz = input.fileSizeBytes, sz > 0,
               let exactSize = candidates.first(where: { $0.0.size == sz }) {
                return exactSize.0
            }
            return candidates.min(by: { $0.1 < $1.1 })?.0
        }

        if let hit = findInServerList(cachedPhotos) {
            return (masterHash: hit.hash, originalName: hit.originalName, expectedSizeBytes: hit.size)
        }
        if let fresh = try? await client.fetchAllServerPhotos(sync: false),
           let hit = findInServerList(fresh) {
            return (masterHash: hit.hash, originalName: hit.originalName, expectedSizeBytes: hit.size)
        }
        return nil
    }

    private static func matchByFilenameMetadata(
        _ rawHint: String,
        creationDateHint: Date?,
        preferVideo: Bool,
        cachedPhotos: [ServerPhoto],
        client: PhotoHubAPIClient
    ) async -> (masterHash: String, originalName: String?, expectedSizeBytes: Int64?)? {
        let hintName = URL(fileURLWithPath: rawHint).lastPathComponent
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        guard !hintName.isEmpty else { return nil }
        let hintStem = URL(fileURLWithPath: hintName).deletingPathExtension().lastPathComponent.lowercased()
        let hintHasExt = !URL(fileURLWithPath: hintName).pathExtension.isEmpty

        let ignoredStems: Set<String> = ["media", "video", "photo", "image", "movie", "untitled"]
        if ignoredStems.contains(hintStem)
            || hintStem.hasPrefix("media_")
            || hintStem.hasPrefix("clipboard_")
            || hintStem.hasPrefix("photohub_pick_") {
            return nil
        }

        // 6a. Fast match in cached server catalog
        if let hit = pickBestServerPhotoMatch(
            from: cachedPhotos,
            hintName: hintName,
            hintStem: hintStem,
            hintHasExt: hintHasExt,
            creationDateHint: creationDateHint,
            preferVideo: preferVideo
        ) {
            return (masterHash: hit.hash, originalName: hit.originalName, expectedSizeBytes: hit.size)
        }

        // 6b. Check live server index if local cache missed (e.g. newly uploaded item or fresh install)
        if let freshPhotos = try? await client.fetchAllServerPhotos(sync: false),
           let hit = pickBestServerPhotoMatch(
               from: freshPhotos,
               hintName: hintName,
               hintStem: hintStem,
               hintHasExt: hintHasExt,
               creationDateHint: creationDateHint,
               preferVideo: preferVideo
           ) {
            return (masterHash: hit.hash, originalName: hit.originalName, expectedSizeBytes: hit.size)
        }

        // 6c. Zero-copy Apple Photos PHAsset metadata lookup (handles renamed/localized proxy assets).
        // Try the narrow ±30s date window first, then fall back to recent library scan if EXIF timezone offset differed.
        let rwAuth = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        if rwAuth == .authorized || rwAuth == .limited {
            let scanPhotosPass: (Date?) -> (
                master: (masterHash: String, originalName: String?, expectedSizeBytes: Int64?)?,
                prefix: String?
            ) = { dateWindow in
                let fetchOptions = PHFetchOptions()
                if let dateWindow {
                    let start = dateWindow.addingTimeInterval(-30) as NSDate
                    let end = dateWindow.addingTimeInterval(30) as NSDate
                    fetchOptions.predicate = NSPredicate(
                        format: "(mediaType == %d OR mediaType == %d) AND creationDate >= %@ AND creationDate <= %@",
                        PHAssetMediaType.image.rawValue,
                        PHAssetMediaType.video.rawValue,
                        start,
                        end
                    )
                } else {
                    fetchOptions.predicate = NSPredicate(
                        format: "mediaType == %d OR mediaType == %d",
                        PHAssetMediaType.image.rawValue,
                        PHAssetMediaType.video.rawValue
                    )
                    fetchOptions.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
                    fetchOptions.fetchLimit = 2000
                }

                let assets = PHAsset.fetchAssets(with: fetchOptions)
                var matchedMaster: (masterHash: String, originalName: String?, expectedSizeBytes: Int64?)?
                var matchedPrefix: String?
                for i in 0..<assets.count {
                    if matchedMaster != nil || matchedPrefix != nil { break }
                    autoreleasepool {
                        let asset = assets.object(at: i)
                        let info = PhotoLibraryService.inspectAssetResources(for: asset)
                        guard let resName = info.originalFilename?.lowercased(), !resName.isEmpty else { return }
                        let resStem = URL(fileURLWithPath: resName).deletingPathExtension().lastPathComponent.lowercased()
                        let nameMatches = hintHasExt ? (resName == hintName) : (resStem == hintStem)
                        guard nameMatches else { return }

                        if let tracked = LocalProxyTracker.shared.anyMasterLookup(forAssetId: asset.localIdentifier) {
                            let cachedMatch = cachedPhotos.first(where: {
                                $0.hash.caseInsensitiveCompare(tracked.masterHash) == .orderedSame
                            })
                            matchedMaster = (
                                masterHash: tracked.masterHash,
                                originalName: tracked.originalName ?? cachedMatch?.originalName ?? info.originalFilename,
                                expectedSizeBytes: cachedMatch?.size
                            )
                        } else if let proxyMatch = info.proxyMatch {
                            matchedPrefix = proxyMatch.prefix
                        }
                    }
                }
                return (matchedMaster, matchedPrefix)
            }

            var result = scanPhotosPass(creationDateHint)
            if result.master == nil && result.prefix == nil && creationDateHint != nil {
                result = scanPhotosPass(nil)
            }

            if let matchedMaster = result.master {
                return matchedMaster
            }
            if let matchedPrefix = result.prefix,
               let match = try? await matchPrefix(matchedPrefix, cachedPhotos: cachedPhotos, client: client) {
                return (masterHash: match.hash, originalName: match.originalName, expectedSizeBytes: match.size)
            }
        }

        return nil
    }

    private static func pickBestServerPhotoMatch(
        from photos: [ServerPhoto],
        hintName: String,
        hintStem: String,
        hintHasExt: Bool,
        creationDateHint: Date?,
        preferVideo: Bool
    ) -> ServerPhoto? {
        var matches = photos.filter { photo in
            let candidate = URL(fileURLWithPath: photo.originalName).lastPathComponent.lowercased()
            if candidate == hintName { return true }
            if !hintHasExt {
                let stem = URL(fileURLWithPath: candidate).deletingPathExtension().lastPathComponent.lowercased()
                return stem == hintStem
            }
            return false
        }
        guard !matches.isEmpty else { return nil }
        if matches.count == 1 { return matches[0] }

        if let creationDateHint {
            let nearDate = matches.compactMap { photo -> (ServerPhoto, TimeInterval)? in
                guard let d = photo.parsedCreationDate else { return nil }
                let diff = abs(d.timeIntervalSince(creationDateHint))
                return diff <= 120 ? (photo, diff) : nil
            }
            if let closest = nearDate.min(by: { $0.1 < $1.1 }) {
                return closest.0
            }
        }

        if preferVideo {
            let videoMatches = matches.filter { $0.isVideo }
            if !videoMatches.isEmpty {
                matches = videoMatches
            }
        }
        return matches.first
    }

    static func resolveAndFetchBatch(
        inputs: [OriginalShareInput],
        settings: AppSettings,
        onProgress: @MainActor @escaping (_ completed: Int, _ total: Int, _ fraction: Double?, _ stage: String) -> Void
    ) async -> (
        resolved: [ResolvedOriginalDownload],
        unresolved: [OriginalShareInput],
        errorMessage: String?,
        authExpired: Bool
    ) {
        let client = PhotoHubAPIClient(settings: settings)
        let warmClientBox = SendableClientBox(client: client)
        let warmTask = Task(priority: .userInitiated) {
            await warmClientBox.client.warmConnectionIfNeeded()
        }
        defer { warmTask.cancel() }

        let cachedPhotos = LocalProxyStore.shared.cachedPhotos(
            baseURL: settings.normalizedBaseURL,
            apiKey: settings.apiKey
        )
        let indexed = inputs.enumerated().map { (index: $0.offset, input: $0.element) }
        let queue = AsyncWorkQueue(indexed)
        let hasVideo = inputs.contains { $0.isVideo }
        let workerCount = hasVideo ? 1 : min(3, max(1, indexed.count))
        let statusTracker = BatchShareStatusTracker(totalCount: indexed.count, onProgress: onProgress)

        var outcomes: [BatchOriginalFetchItemOutcome] = []
        var sawAuthExpired = false

        await withTaskGroup(of: BatchOriginalFetchItemOutcome?.self) { group in
            for _ in 0..<workerCount {
                group.addTask {
                    await fetchNextItem(
                        queue: queue,
                        cachedPhotos: cachedPhotos,
                        client: client,
                        statusTracker: statusTracker
                    )
                }
            }

            for await outcome in group {
                guard let outcome else { continue }
                outcomes.append(outcome)
                if case .authExpired = outcome {
                    sawAuthExpired = true
                }
                await statusTracker.recordItemCompleted()

                if !Task.isCancelled && !sawAuthExpired {
                    group.addTask {
                        await fetchNextItem(
                            queue: queue,
                            cachedPhotos: cachedPhotos,
                            client: client,
                            statusTracker: statusTracker
                        )
                    }
                }
            }
        }

        if sawAuthExpired {
            return ([], inputs, "Session expired. Please sign in again.", true)
        }

        var resolvedPairs: [(Int, ResolvedOriginalDownload)] = []
        var unresolvedPairs: [(Int, OriginalShareInput)] = []
        var firstError: String?

        for item in outcomes {
            switch item {
            case .resolved(let idx, let download):
                resolvedPairs.append((idx, download))
            case .unresolved(let idx, let input, let err):
                unresolvedPairs.append((idx, input))
                if firstError == nil, let err, !err.isEmpty {
                    firstError = err
                }
            case .authExpired:
                break
            }
        }

        resolvedPairs.sort { $0.0 < $1.0 }
        unresolvedPairs.sort { $0.0 < $1.0 }
        return (
            resolvedPairs.map(\.1),
            unresolvedPairs.map(\.1),
            firstError,
            false
        )
    }

    private static func matchPrefix(
        _ prefix: String,
        cachedPhotos: [ServerPhoto],
        client: PhotoHubAPIClient
    ) async throws -> ServerPhoto? {
        if let localMatch = cachedPhotos.first(where: { $0.hash.lowercased().hasPrefix(prefix.lowercased()) }) {
            return localMatch
        }
        return try? await client.lookupPhotoByHashPrefix(prefix)
    }

    private static func fetchNextItem(
        queue: AsyncWorkQueue<(index: Int, input: OriginalShareInput)>,
        cachedPhotos: [ServerPhoto],
        client: PhotoHubAPIClient,
        statusTracker: BatchShareStatusTracker
    ) async -> BatchOriginalFetchItemOutcome? {
        guard !Task.isCancelled, let work = await queue.next() else {
            return nil
        }
        let input = work.input
        do {
            guard let resolved = try await resolveMaster(
                input: input,
                cachedPhotos: cachedPhotos,
                client: client
            ) else {
                return .unresolved(
                    index: work.index,
                    input: input,
                    errorMessage: "Not linked to an uploaded PhotoHub original on the server."
                )
            }

            let trimmedName = resolved.originalName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let displayLabel = trimmedName.isEmpty ? input.displayName : trimmedName
            let expectedBytes = resolved.expectedSizeBytes
            let resolvedExt = URL(fileURLWithPath: displayLabel).pathExtension.lowercased()
            let resolvedIsVideo = input.isVideo
                || ["mp4", "mov", "m4v", "3gp", "avi", "mkv", "webm"].contains(resolvedExt)

            let tempMasterURL = try await OriginalDownloadCache.shared.getOrFetchShareCopy(
                hash: resolved.masterHash,
                preferredFilename: resolved.originalName,
                expectedSizeBytes: expectedBytes,
                isVideo: resolvedIsVideo,
                client: client,
                onProgress: { down, total in
                    let effectiveTotal = total ?? expectedBytes
                    let downStr = ByteCountFormatter.string(fromByteCount: down, countStyle: .file)
                    let msg: String
                    let itemFraction: Double?
                    if let effectiveTotal, effectiveTotal > 0 {
                        let totStr = ByteCountFormatter.string(fromByteCount: effectiveTotal, countStyle: .file)
                        let pct = min(100, Int((Double(down) / Double(effectiveTotal)) * 100))
                        msg = "Downloading \(displayLabel) · \(downStr) / \(totStr) (\(pct)%)"
                        itemFraction = Double(down) / Double(effectiveTotal)
                    } else {
                        msg = "Downloading \(displayLabel) (\(downStr))..."
                        itemFraction = nil
                    }
                    Task {
                        await statusTracker.emitByteProgress(msg, itemFraction: itemFraction)
                    }
                }
            )
            let attrs = try? FileManager.default.attributesOfItem(atPath: tempMasterURL.path)
            let bytes = (attrs?[.size] as? NSNumber)?.int64Value ?? 0
            let trimmedPreferred = resolved.originalName?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let finalName = trimmedPreferred.isEmpty ? tempMasterURL.lastPathComponent : trimmedPreferred
            let ext = tempMasterURL.pathExtension.lowercased()
            let isVid = input.isVideo || ["mp4", "mov", "m4v", "3gp", "avi"].contains(ext)

            let matchedPhoto = cachedPhotos.first(where: {
                $0.hash.caseInsensitiveCompare(resolved.masterHash) == .orderedSame
            })
            let resolvedCreationDate = matchedPhoto?.parsedCreationDate ?? input.creationDateHint

            return .resolved(
                index: work.index,
                download: ResolvedOriginalDownload(
                    masterHash: resolved.masterHash,
                    fileURL: tempMasterURL,
                    originalName: finalName,
                    sizeBytes: bytes,
                    isVideo: isVid,
                    creationDate: resolvedCreationDate
                )
            )
        } catch APIClientError.httpError(401, _) {
            return .authExpired
        } catch {
            return .unresolved(
                index: work.index,
                input: input,
                errorMessage: error.localizedDescription
            )
        }
    }
}

/// Thread-safe bridge allowing Swift Task cancellation to cancel an in-flight `PHImageManager` request immediately,
/// even if cancellation races before `requestImage` returns its `PHImageRequestID`.
private final class ImageRequestCancelBox: @unchecked Sendable {
    private let lock = NSLock()
    private var requestId: PHImageRequestID?
    private weak var manager: PHImageManager?
    private var isCancelled = false
    private var onCancelAction: (() -> Void)?

    func setCancelAction(_ action: @escaping () -> Void) {
        lock.lock()
        let alreadyCancelled = isCancelled
        if !alreadyCancelled {
            onCancelAction = action
        }
        lock.unlock()
        if alreadyCancelled {
            action()
        }
    }

    func store(requestId: PHImageRequestID, manager: PHImageManager) {
        lock.lock()
        let alreadyCancelled = isCancelled
        if !alreadyCancelled {
            self.requestId = requestId
            self.manager = manager
        }
        lock.unlock()
        if alreadyCancelled && requestId != PHInvalidImageRequestID {
            manager.cancelImageRequest(requestId)
        }
    }

    func cancel() {
        lock.lock()
        if isCancelled {
            lock.unlock()
            return
        }
        isCancelled = true
        let reqId = requestId
        let mgr = manager
        let action = onCancelAction
        requestId = nil
        manager = nil
        onCancelAction = nil
        lock.unlock()

        if let reqId, reqId != PHInvalidImageRequestID {
            mgr?.cancelImageRequest(reqId)
        }
        action?()
    }
}

/// Process-wide native Apple Photos thumbnail manager for the Cloud tab.
/// Uses `PHCachingImageManager` (Apple's hardware-accelerated grid preheater),
/// a batched in-memory `masterHash -> PHAsset` lookup map, automatic `PHPhotoLibraryChangeObserver`
/// invalidation, bounded decode concurrency, and immediate `cancelImageRequest` on scroll-off.
final class NativeGalleryThumbnailCache: NSObject, PHPhotoLibraryChangeObserver, @unchecked Sendable {
    static let shared = NativeGalleryThumbnailCache()

    private let lock = NSLock()
    private let cachingManager: PHCachingImageManager = {
        let mgr = PHCachingImageManager()
        mgr.allowsCachingHighQualityImages = false
        return mgr
    }()
    private let decodeSemaphore = AsyncSemaphore(value: 6)

    private var assetByMasterHash: [String: PHAsset] = [:]
    private var missingMasterHashes: Set<String> = []
    private var preheatedAssetIds: Set<String> = []
    private var isObservingPhotoLibrary = false

    private override init() {
        super.init()
    }

    private func ensureObserverRegistered() {
        let auth = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard auth == .authorized || auth == .limited else { return }
        lock.lock()
        let shouldRegister = !isObservingPhotoLibrary
        if shouldRegister { isObservingPhotoLibrary = true }
        lock.unlock()
        if shouldRegister {
            PHPhotoLibrary.shared().register(self)
        }
    }

    func photoLibraryDidChange(_ changeInstance: PHChange) {
        lock.lock()
        // Invalidate only deleted assets and clear negative-miss cache so newly saved proxies/originals are found.
        var invalidatedHashes: [String] = []
        for (hash, asset) in assetByMasterHash {
            if let details = changeInstance.changeDetails(for: asset), details.objectWasDeleted {
                invalidatedHashes.append(hash)
            }
        }
        for h in invalidatedHashes {
            assetByMasterHash.removeValue(forKey: h)
        }
        missingMasterHashes.removeAll()
        lock.unlock()
    }

    /// Resolves and caches `PHAsset` objects for many master hashes in ONE batched PhotoKit fetch.
    @discardableResult
    func primeLiveAssets(forMasterHashes hashes: [String]) -> [String: PHAsset] {
        let auth = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard auth == .authorized || auth == .limited, !hashes.isEmpty else { return [:] }
        ensureObserverRegistered()

        let resolved = LocalProxyTracker.shared.batchResolveLiveGalleryAssets(forMasterHashes: hashes)
        lock.lock()
        for rawHash in hashes {
            let norm = rawHash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !norm.isEmpty else { continue }
            if let asset = resolved[norm] {
                assetByMasterHash[norm] = asset
                missingMasterHashes.remove(norm)
            } else {
                assetByMasterHash.removeValue(forKey: norm)
                missingMasterHashes.insert(norm)
            }
        }
        lock.unlock()
        return resolved
    }

    /// O(1) memory lookup of a live `PHAsset` for `masterHash`, falling back to a single fetch only on cache miss.
    func cachedAsset(forMasterHash masterHash: String) -> PHAsset? {
        let norm = masterHash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !norm.isEmpty else { return nil }

        lock.lock()
        if let hit = assetByMasterHash[norm] {
            lock.unlock()
            return hit
        }
        if missingMasterHashes.contains(norm) {
            lock.unlock()
            return nil
        }
        lock.unlock()

        ensureObserverRegistered()
        if let asset = LocalProxyTracker.shared.liveGalleryAsset(forMasterHash: norm) {
            lock.lock()
            assetByMasterHash[norm] = asset
            missingMasterHashes.remove(norm)
            lock.unlock()
            return asset
        } else {
            lock.lock()
            missingMasterHashes.insert(norm)
            lock.unlock()
            return nil
        }
    }

    func invalidateAll() {
        lock.lock()
        assetByMasterHash.removeAll()
        missingMasterHashes.removeAll()
        preheatedAssetIds.removeAll()
        lock.unlock()
        cachingManager.stopCachingImagesForAllAssets()
    }

    private func gridImageOptions() -> PHImageRequestOptions {
        let options = PHImageRequestOptions()
        options.isNetworkAccessAllowed = false
        options.deliveryMode = .opportunistic
        options.resizeMode = .fast
        options.isSynchronous = false
        return options
    }

    func preheatThumbnails(forMasterHashes hashes: [String], maxPixelSize: CGFloat = 280) {
        guard !hashes.isEmpty else { return }
        let auth = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard auth == .authorized || auth == .limited else { return }

        var toPreheat: [PHAsset] = []
        toPreheat.reserveCapacity(hashes.count)

        lock.lock()
        for rawHash in hashes {
            let norm = rawHash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !norm.isEmpty,
                  let asset = assetByMasterHash[norm],
                  !preheatedAssetIds.contains(asset.localIdentifier) else {
                continue
            }
            preheatedAssetIds.insert(asset.localIdentifier)
            toPreheat.append(asset)
        }
        // Keep preheated set bounded so Apple Photos cache stays lean on multi-thousand-photo libraries.
        let shouldResetCache = preheatedAssetIds.count > 160
        if shouldResetCache {
            preheatedAssetIds = Set(toPreheat.map(\.localIdentifier))
        }
        lock.unlock()

        if shouldResetCache {
            cachingManager.stopCachingImagesForAllAssets()
        }
        guard !toPreheat.isEmpty else { return }
        let targetSize = CGSize(width: maxPixelSize, height: maxPixelSize)
        cachingManager.startCachingImages(
            for: toPreheat,
            targetSize: targetSize,
            contentMode: .aspectFill,
            options: gridImageOptions()
        )
    }

    func stopPreheating() {
        lock.lock()
        preheatedAssetIds.removeAll()
        lock.unlock()
        cachingManager.stopCachingImagesForAllAssets()
    }

    func requestGridThumbnail(
        for asset: PHAsset,
        maxPixelSize: CGFloat = 280,
        onDegraded: ((UIImage) -> Void)? = nil
    ) async -> UIImage? {
        guard !Task.isCancelled else { return nil }
        await decodeSemaphore.acquire()
        if Task.isCancelled {
            await decodeSemaphore.release()
            return nil
        }

        let cancelBox = ImageRequestCancelBox()
        let result: UIImage? = await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                let options = gridImageOptions()
                let targetSize = CGSize(width: maxPixelSize, height: maxPixelSize)
                let stateLock = NSLock()
                var resumed = false
                var lastDegraded: UIImage?

                let resumeOnce: (UIImage?) -> Void = { img in
                    stateLock.lock()
                    let shouldResume = !resumed
                    resumed = true
                    stateLock.unlock()
                    if shouldResume {
                        continuation.resume(returning: img)
                    }
                }

                cancelBox.setCancelAction {
                    resumeOnce(nil)
                }

                let reqId = cachingManager.requestImage(
                    for: asset,
                    targetSize: targetSize,
                    contentMode: .aspectFill,
                    options: options
                ) { image, info in
                    let isDegraded = (info?[PHImageResultIsDegradedKey] as? Bool) ?? false
                    let isCancelled = (info?[PHImageCancelledKey] as? Bool) ?? false
                    let hasError = info?[PHImageErrorKey] != nil

                    if isCancelled {
                        resumeOnce(nil)
                        return
                    }
                    if isDegraded && !hasError {
                        if let image {
                            stateLock.lock()
                            lastDegraded = image
                            stateLock.unlock()
                            onDegraded?(image)
                        }
                        return
                    }
                    stateLock.lock()
                    let fallback = lastDegraded
                    stateLock.unlock()
                    resumeOnce(image ?? fallback)
                }
                cancelBox.store(requestId: reqId, manager: cachingManager)
            }
        } onCancel: {
            cancelBox.cancel()
        }

        await decodeSemaphore.release()
        return result
    }

    // MARK: - Device Albums Enumeration (PhotoKit Smart Albums + User Albums)

    struct DevicePhotoAlbum: Identifiable, Sendable {
        let id: String
        let title: String
        let count: Int
        let isSmartAlbum: Bool
    }

    /// Enumerates non-empty Apple Photos smart albums and user/synced albums without relying on
    /// `collection.estimatedAssetCount` (which returns `NSNotFound` for smart albums).
    static func fetchDeviceAlbums() -> [DevicePhotoAlbum] {
        let auth = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard auth == .authorized || auth == .limited else { return [] }

        let fetchOptions = PHFetchOptions()
        fetchOptions.predicate = NSPredicate(
            format: "mediaType == %d OR mediaType == %d",
            PHAssetMediaType.image.rawValue,
            PHAssetMediaType.video.rawValue
        )

        var seenIds = Set<String>()
        var results: [DevicePhotoAlbum] = []

        func collect(from collections: PHFetchResult<PHAssetCollection>, isSmart: Bool) {
            collections.enumerateObjects { collection, _, _ in
                let id = collection.localIdentifier
                guard !id.isEmpty, seenIds.insert(id).inserted else { return }
                let assets = PHAsset.fetchAssets(in: collection, options: fetchOptions)
                guard assets.firstObject != nil else { return }
                let title = (collection.localizedTitle ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                results.append(
                    DevicePhotoAlbum(
                        id: id,
                        title: title.isEmpty ? "Album" : title,
                        count: assets.count,
                        isSmartAlbum: isSmart
                    )
                )
            }
        }

        let smartSubtypes: [PHAssetCollectionSubtype] = [
            .smartAlbumUserLibrary,
            .smartAlbumFavorites,
            .smartAlbumVideos,
            .smartAlbumScreenshots,
            .smartAlbumSelfPortraits,
        ]
        for subtype in smartSubtypes {
            let smart = PHAssetCollection.fetchAssetCollections(with: .smartAlbum, subtype: subtype, options: nil)
            collect(from: smart, isSmart: true)
        }
        let userAlbums = PHAssetCollection.fetchAssetCollections(with: .album, subtype: .any, options: nil)
        collect(from: userAlbums, isSmart: false)
        return results
    }

    /// Presents Apple's native Limited Library Picker so users with `.limited` Photos access can add albums/items.
    @MainActor
    static func presentLimitedLibraryPicker() {
        guard PHPhotoLibrary.authorizationStatus(for: .readWrite) == .limited else { return }
        guard let windowScene = UIApplication.shared.connectedScenes
            .compactMap({ $0 as? UIWindowScene })
            .first(where: { $0.activationState == .foregroundActive }),
              var topVC = windowScene.windows.first(where: { $0.isKeyWindow })?.rootViewController else {
            return
        }
        while let presented = topVC.presentedViewController {
            topVC = presented
        }
        PHPhotoLibrary.shared().presentLimitedLibraryPicker(from: topVC)
    }
}
