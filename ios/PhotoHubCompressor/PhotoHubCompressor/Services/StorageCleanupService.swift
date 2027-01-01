import Foundation
import UIKit

struct AppStorageBreakdown: Sendable, Equatable {
    let tempOrphanBytes: Int64
    let activeStagingBytes: Int64
    let activeStagingFileCount: Int
    let thumbnailAndURLCacheBytes: Int64
    let trackerAndLogsBytes: Int64

    var cleanableBytes: Int64 {
        tempOrphanBytes + thumbnailAndURLCacheBytes
    }

    var totalBytes: Int64 {
        tempOrphanBytes + activeStagingBytes + thumbnailAndURLCacheBytes + trackerAndLogsBytes
    }

    static let empty = AppStorageBreakdown(
        tempOrphanBytes: 0,
        activeStagingBytes: 0,
        activeStagingFileCount: 0,
        thumbnailAndURLCacheBytes: 0,
        trackerAndLogsBytes: 0
    )
}

/// Centralized disk-hygiene, orphan sweeper, and storage accounting service for PhotoHub.
///
/// Guarantees:
/// - Never deletes active, queued, or paused (`503`/`507`) background upload staging files.
/// - Never clears or overwrites `LocalProxyTracker` metadata or user auth credentials.
/// - Scopes ephemeral exports/proxies/downloads under `tmp/PhotoHubWork/` and persistent
///   upload staging under `Library/Application Support/PhotoHubStaging/` (`isExcludedFromBackup = true`).
final class StorageCleanupService: @unchecked Sendable {
    static let shared = StorageCleanupService()

    private static let lastSweepDefaultsKey = "photohub.storageCleanup.lastSweepTimestamp"
    private static let autoSweepThrottleSeconds: TimeInterval = 4 * 3600 // 4 hours
    private static let orphanStagingMinAgeSeconds: TimeInterval = 2 * 3600 // 2 hours
    private static let orphanTempMinAgeSeconds: TimeInterval = 15 * 60 // 15 minutes
    private static let maxLogFileBytes: Int64 = 5 * 1024 * 1024 // 5 MB
    private static let logRetainTailBytes: Int = 1 * 1024 * 1024 // 1 MB

    /// Known legacy temp file/directory prefixes written directly under `tmp/`.
    static let managedTempPrefixes: [String] = [
        "PhotoHubWork",
        "PhotoHub",
        "photohub_",
        "phproxy_",
        "master_",
        "live_paired_",
        "deferred_dp_",
        "devproxy_",
        "video_poster_",
        "video_proxy_",
        "proxy_",
    ]

    private let lock = NSLock()
    private var isSweeping = false

    private init() {}

    // MARK: - Canonical Scoped Directories

    /// Ephemeral work root (`tmp/PhotoHubWork/`) for exports, compression outputs, restore downloads,
    /// and multipart/proxy temp files. Always safe to sweep for files not actively in flight.
    static var workTempDirectory: URL {
        let fm = FileManager.default
        let dir = fm.temporaryDirectory.appendingPathComponent("PhotoHubWork", isDirectory: true)
        if !fm.fileExists(atPath: dir.path) {
            try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        }
        return dir
    }

    /// Creates a unique UUID-named subdirectory under `tmp/PhotoHubWork/` for an ephemeral job.
    static func makeScopedTempDirectory(prefix: String) -> URL {
        let fm = FileManager.default
        let dir = workTempDirectory.appendingPathComponent(
            "\(prefix)_\(UUID().uuidString)",
            isDirectory: true
        )
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    /// Creates a unique UUID-named file URL inside `tmp/PhotoHubWork/`.
    static func makeScopedTempFileURL(prefix: String, ext: String) -> URL {
        let cleanExt = ext.trimmingCharacters(in: CharacterSet(charactersIn: ". "))
        let suffix = cleanExt.isEmpty ? "" : ".\(cleanExt)"
        return workTempDirectory.appendingPathComponent("\(prefix)_\(UUID().uuidString)\(suffix)")
    }

    /// Dedicated persistent upload staging folder (`Library/Application Support/PhotoHubStaging/`)
    /// marked `isExcludedFromBackup = true` so iCloud Backup never backs up transient uploads.
    static var stagingDirectory: URL {
        let fm = FileManager.default
        let base = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? fm.urls(for: .documentDirectory, in: .userDomainMask).first
            ?? fm.temporaryDirectory
        var dir = base.appendingPathComponent("PhotoHubStaging", isDirectory: true)
        if !fm.fileExists(atPath: dir.path) {
            try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        }
        var rv = URLResourceValues()
        rv.isExcludedFromBackup = true
        try? dir.setResourceValues(rv)
        return dir
    }

    /// Legacy staging directories created by earlier builds (swept once no active jobs reference them).
    static var legacyStagingDirectories: [URL] {
        let fm = FileManager.default
        var dirs: [URL] = []
        if let appSupport = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first {
            dirs.append(appSupport.appendingPathComponent("PhotoHubPendingBgUploads", isDirectory: true))
        }
        if let caches = fm.urls(for: .cachesDirectory, in: .userDomainMask).first {
            dirs.append(caches.appendingPathComponent("PhotoHubPendingBgUploads", isDirectory: true))
        }
        return dirs
    }

    /// Dedicated bounded disk cache directory for thumbnail/preview `URLCache` (`Library/Caches/PhotoHubThumbCache`).
    static var thumbURLCacheDirectory: URL {
        let fm = FileManager.default
        let base = fm.urls(for: .cachesDirectory, in: .userDomainMask).first ?? fm.temporaryDirectory
        var dir = base.appendingPathComponent("PhotoHubThumbCache", isDirectory: true)
        if !fm.fileExists(atPath: dir.path) {
            try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        }
        var rv = URLResourceValues()
        rv.isExcludedFromBackup = true
        try? dir.setResourceValues(rv)
        return dir
    }

    // MARK: - Orphan Sweeper

    /// Runs the safe orphan sweep asynchronously.
    /// - Parameter force: When `false`, throttled to at most once every 4 hours.
    ///   Pass `true` after a backup batch finishes or when triggered manually.
    func runOrphanSweepIfNeeded(force: Bool = false) {
        let now = Date().timeIntervalSince1970
        lock.lock()
        if isSweeping {
            lock.unlock()
            return
        }
        if !force {
            let lastRun = UserDefaults.standard.double(forKey: Self.lastSweepDefaultsKey)
            if lastRun > 0 && (now - lastRun) < Self.autoSweepThrottleSeconds {
                lock.unlock()
                return
            }
        }
        isSweeping = true
        lock.unlock()

        Task.detached(priority: .utility) { [weak self] in
            guard let self else { return }
            defer {
                UserDefaults.standard.set(Date().timeIntervalSince1970, forKey: Self.lastSweepDefaultsKey)
                self.lock.lock()
                self.isSweeping = false
                self.lock.unlock()
            }
            _ = await self.performOrphanSweep(
                tempMinAge: force ? 0 : Self.orphanTempMinAgeSeconds,
                stagingMinAge: Self.orphanStagingMinAgeSeconds
            )
        }
    }

    /// Sweeps orphaned temp exports/proxies and unreferenced staging files older than `stagingMinAge`,
    /// strictly preserving all active/queued/paused background upload tasks and active deferred proxy work.
    @discardableResult
    func performOrphanSweep(
        tempMinAge: TimeInterval = StorageCleanupService.orphanTempMinAgeSeconds,
        stagingMinAge: TimeInterval = StorageCleanupService.orphanStagingMinAgeSeconds
    ) async -> Int64 {
        // Ensure PhotoHubStaging is always excluded from iCloud Backup
        _ = Self.stagingDirectory

        // 1. Collect all protected paths FIRST (queries `backgroundSession.getAllTasks` + active/paused jobs)
        let protectedStaging = await BackgroundUploadTransport.shared.protectedStagingFilePaths()
        let activeDeferredWork = DeferredDeviceProxyQueue.shared.activeWorkFilePaths()
        let protectedAll = protectedStaging.union(activeDeferredWork)

        let fm = FileManager.default
        let now = Date()
        var reclaimedBytes: Int64 = 0

        // 2. Sweep `tmp/PhotoHubWork/`
        let workDir = Self.workTempDirectory
        if let items = try? fm.contentsOfDirectory(
            at: workDir,
            includingPropertiesForKeys: [.contentModificationDateKey, .isDirectoryKey],
            options: []
        ) {
            for item in items {
                let stdPath = item.standardizedFileURL.path
                if isPathProtected(stdPath, protectedPaths: protectedAll) { continue }
                let mtime = latestModificationDate(of: item)
                if tempMinAge <= 0 || now.timeIntervalSince(mtime) >= tempMinAge {
                    let bytes = itemSizeBytes(item)
                    if (try? fm.removeItem(at: item)) != nil {
                        reclaimedBytes += bytes
                    }
                }
            }
        }

        // 3. Sweep legacy flat temp files/directories directly inside `tmp/`
        let tmpRoot = fm.temporaryDirectory
        if let items = try? fm.contentsOfDirectory(
            at: tmpRoot,
            includingPropertiesForKeys: [.contentModificationDateKey, .isDirectoryKey],
            options: []
        ) {
            for item in items {
                let name = item.lastPathComponent
                if name == "PhotoHubWork" { continue }
                guard isManagedTempName(name) else { continue }
                let stdPath = item.standardizedFileURL.path
                if isPathProtected(stdPath, protectedPaths: protectedAll) { continue }
                let mtime = latestModificationDate(of: item)
                if tempMinAge <= 0 || now.timeIntervalSince(mtime) >= tempMinAge {
                    let bytes = itemSizeBytes(item)
                    if (try? fm.removeItem(at: item)) != nil {
                        reclaimedBytes += bytes
                    }
                }
            }
        }

        // 4. Sweep unreferenced files in `PhotoHubStaging/`, `PhotoHubNightStaging/`, and legacy `PhotoHubPendingBgUploads/`
        //    ONLY if older than `stagingMinAge` (default 2 hours) and NOT in `protectedStaging`.
        let allStagingDirs = [Self.stagingDirectory, NightBackupCoordinator.nightStagingDirectory] + Self.legacyStagingDirectories
        for dir in allStagingDirs where fm.fileExists(atPath: dir.path) {
            guard let items = try? fm.contentsOfDirectory(
                at: dir,
                includingPropertiesForKeys: [.isRegularFileKey, .contentModificationDateKey],
                options: [.skipsHiddenFiles]
            ) else { continue }
            for item in items {
                let stdPath = item.standardizedFileURL.path
                if protectedStaging.contains(stdPath) { continue }
                let mtime = latestModificationDate(of: item)
                if now.timeIntervalSince(mtime) >= stagingMinAge {
                    let bytes = itemSizeBytes(item)
                    if (try? fm.removeItem(at: item)) != nil {
                        reclaimedBytes += bytes
                    }
                }
            }
            // Remove empty legacy staging folders once drained
            if dir.lastPathComponent == "PhotoHubPendingBgUploads" {
                let remaining = (try? fm.contentsOfDirectory(atPath: dir.path)) ?? []
                if remaining.isEmpty {
                    try? fm.removeItem(at: dir)
                }
            }
        }

        // 5. Enforce LocalProxyStore LRU cache limits & remove legacy Application Support media folders
        LocalProxyStore.shared.enforceCacheLimit()

        // 6. Cap / rotate any on-disk `.log` files > 5 MB
        rotateOversizedLogsIfNeeded()

        if reclaimedBytes > 0 {
            DispatchQueue.main.async {
                NotificationCenter.default.post(name: .localProxyStoreDidChange, object: nil)
            }
        }
        return reclaimedBytes
    }

    // MARK: - Storage Breakdown & Manual Cleanup

    /// Computes exact byte totals for Settings > App Storage across the four buckets.
    func calculateStorageBreakdown() async -> AppStorageBreakdown {
        let protectedStaging = await BackgroundUploadTransport.shared.protectedStagingFilePaths()
        return await Task.detached(priority: .utility) { [self] in
            let fm = FileManager.default

            // Bucket 1: Temp / Orphaned Exports & Proxies
            var tempOrphanBytes: Int64 = 0
            tempOrphanBytes += self.directorySizeBytes(Self.workTempDirectory)

            let tmpRoot = fm.temporaryDirectory
            if let tmpItems = try? fm.contentsOfDirectory(at: tmpRoot, includingPropertiesForKeys: nil, options: []) {
                for item in tmpItems {
                    let name = item.lastPathComponent
                    if name == "PhotoHubWork" { continue }
                    if self.isManagedTempName(name) {
                        tempOrphanBytes += self.itemSizeBytes(item)
                    }
                }
            }

            // Bucket 2: Active Upload Staging (protected) vs Orphaned Staging (unreferenced -> Bucket 1)
            var activeStagingBytes: Int64 = 0
            var activeStagingFileCount = 0
            let allStagingDirs = [Self.stagingDirectory, NightBackupCoordinator.nightStagingDirectory] + Self.legacyStagingDirectories
            for dir in allStagingDirs where fm.fileExists(atPath: dir.path) {
                guard let items = try? fm.contentsOfDirectory(
                    at: dir,
                    includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey],
                    options: [.skipsHiddenFiles]
                ) else { continue }
                for item in items {
                    let sz = self.itemSizeBytes(item)
                    if protectedStaging.contains(item.standardizedFileURL.path) {
                        activeStagingBytes += sz
                        activeStagingFileCount += 1
                    } else {
                        tempOrphanBytes += sz
                    }
                }
            }

            // Legacy Application Support media folders count toward Temp / Orphaned
            if let appSupport = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first {
                let legacyRoot = appSupport.appendingPathComponent("PhotoHubLocalProxies", isDirectory: true)
                tempOrphanBytes += self.directorySizeBytes(legacyRoot.appendingPathComponent("previews", isDirectory: true))
                tempOrphanBytes += self.directorySizeBytes(legacyRoot.appendingPathComponent("videos", isDirectory: true))
            }

            // Bucket 3: Thumbnail / URLCache (bounded PhotoHubThumbCache + URLCache.shared + LocalProxyStore media cache + OriginalDownloadCache)
            var thumbAndCacheBytes: Int64 = 0
            thumbAndCacheBytes += self.directorySizeBytes(Self.thumbURLCacheDirectory)
            thumbAndCacheBytes += Int64(max(0, URLCache.shared.currentDiskUsage))
            thumbAndCacheBytes += LocalProxyStore.shared.mediaCacheDiskBytes()
            thumbAndCacheBytes += OriginalDownloadCache.shared.totalCacheBytes()

            // Bucket 4: Tracker Database & Logs (gallery JSON index + LocalProxyTracker metadata + any .log files)
            var trackerAndLogsBytes: Int64 = 0
            trackerAndLogsBytes += LocalProxyStore.shared.indexMetadataDiskBytes()
            trackerAndLogsBytes += self.estimatedTrackerDefaultsBytes()
            trackerAndLogsBytes += self.totalLogFilesBytes()

            return AppStorageBreakdown(
                tempOrphanBytes: tempOrphanBytes,
                activeStagingBytes: activeStagingBytes,
                activeStagingFileCount: activeStagingFileCount,
                thumbnailAndURLCacheBytes: thumbAndCacheBytes,
                trackerAndLogsBytes: trackerAndLogsBytes
            )
        }.value
    }

    /// Cleans all non-protected temp/orphan files and regenerable thumbnail/media caches.
    /// NEVER deletes active/paused upload staging files or `LocalProxyTracker` metadata.
    func cleanTempAndCache() async -> AppStorageBreakdown {
        // 1. Sweep all non-protected temp files immediately (`tempMinAge = 0`),
        //    while keeping `stagingMinAge = 2h` so just-created staging files can't race.
        _ = await performOrphanSweep(
            tempMinAge: 0,
            stagingMinAge: Self.orphanStagingMinAgeSeconds
        )

        // 2. Clear bounded thumbnail URLCache + shared URLCache
        PhotoHubAPIClient.clearThumbnailURLCache()

        // 3. Clear regenerable LocalProxyStore media cache & OriginalDownloadCache
        //    (does NOT touch LocalProxyTracker, auth tokens, Apple Photos, or JSON index)
        LocalProxyStore.shared.clearMediaCache()
        OriginalDownloadCache.shared.clearAll()

        let updated = await calculateStorageBreakdown()
        DispatchQueue.main.async {
            NotificationCenter.default.post(name: .localProxyStoreDidChange, object: nil)
        }
        return updated
    }

    // MARK: - Helpers

    private func isManagedTempName(_ name: String) -> Bool {
        if name.hasSuffix(".tmp") || name.hasSuffix(".part") { return true }
        for prefix in Self.managedTempPrefixes where name.hasPrefix(prefix) {
            return true
        }
        return false
    }

    private func isPathProtected(_ stdPath: String, protectedPaths: Set<String>) -> Bool {
        if protectedPaths.contains(stdPath) { return true }
        let prefix = stdPath.hasSuffix("/") ? stdPath : stdPath + "/"
        for p in protectedPaths where p.hasPrefix(prefix) {
            return true
        }
        return false
    }

    private func latestModificationDate(of url: URL) -> Date {
        let fm = FileManager.default
        if let vals = try? url.resourceValues(forKeys: [.isDirectoryKey, .contentModificationDateKey]),
           vals.isDirectory != true {
            return vals.contentModificationDate ?? .distantPast
        }
        var newest = (try? url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
        if let enumerator = fm.enumerator(
            at: url,
            includingPropertiesForKeys: [.contentModificationDateKey],
            options: []
        ) {
            for case let child as URL in enumerator {
                if let m = try? child.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate,
                   m > newest {
                    newest = m
                }
            }
        }
        return newest
    }

    private func itemSizeBytes(_ url: URL) -> Int64 {
        let fm = FileManager.default
        guard let vals = try? url.resourceValues(forKeys: [.isDirectoryKey, .isRegularFileKey, .fileSizeKey]) else {
            return 0
        }
        if vals.isDirectory == true {
            return directorySizeBytes(url)
        }
        return vals.isRegularFile == true ? Int64(vals.fileSize ?? 0) : 0
    }

    private func directorySizeBytes(_ dir: URL) -> Int64 {
        let fm = FileManager.default
        guard fm.fileExists(atPath: dir.path),
              let enumerator = fm.enumerator(
                  at: dir,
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

    private func estimatedTrackerDefaultsBytes() -> Int64 {
        let defaults = UserDefaults.standard
        let bundleId = Bundle.main.bundleIdentifier ?? "com.photohub.compressor"
        let fm = FileManager.default
        if let lib = fm.urls(for: .libraryDirectory, in: .userDomainMask).first {
            let plistURL = lib
                .appendingPathComponent("Preferences", isDirectory: true)
                .appendingPathComponent("\(bundleId).plist")
            if let vals = try? plistURL.resourceValues(forKeys: [.fileSizeKey]),
               let sz = vals.fileSize, sz > 0 {
                return Int64(sz)
            }
        }
        // Fallback estimate if Preferences plist is unreadable
        let dict = defaults.dictionaryRepresentation().filter { $0.key.hasPrefix("photohub") }
        if let data = try? PropertyListSerialization.data(fromPropertyList: dict, format: .binary, options: 0) {
            return Int64(data.count)
        }
        return 0
    }

    private func candidateLogDirectories() -> [URL] {
        let fm = FileManager.default
        var dirs: [URL] = []
        if let appSupport = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first {
            dirs.append(appSupport)
        }
        if let caches = fm.urls(for: .cachesDirectory, in: .userDomainMask).first {
            dirs.append(caches)
        }
        if let docs = fm.urls(for: .documentDirectory, in: .userDomainMask).first {
            dirs.append(docs)
        }
        return dirs
    }

    private func totalLogFilesBytes() -> Int64 {
        let fm = FileManager.default
        var total: Int64 = 0
        for dir in candidateLogDirectories() {
            guard let items = try? fm.contentsOfDirectory(
                at: dir,
                includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey],
                options: [.skipsHiddenFiles]
            ) else { continue }
            for item in items where item.pathExtension.lowercased() == "log" {
                if let vals = try? item.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
                   vals.isRegularFile == true,
                   let sz = vals.fileSize {
                    total += Int64(sz)
                }
            }
        }
        return total
    }

    private func rotateOversizedLogsIfNeeded() {
        let fm = FileManager.default
        for dir in candidateLogDirectories() {
            guard let items = try? fm.contentsOfDirectory(
                at: dir,
                includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey],
                options: [.skipsHiddenFiles]
            ) else { continue }
            for item in items where item.pathExtension.lowercased() == "log" {
                guard let vals = try? item.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
                      vals.isRegularFile == true,
                      let sz = vals.fileSize,
                      Int64(sz) > Self.maxLogFileBytes else { continue }
                guard let handle = try? FileHandle(forReadingFrom: item) else { continue }
                let seekOffset = UInt64(max(0, sz - Self.logRetainTailBytes))
                do {
                    try handle.seek(toOffset: seekOffset)
                    let tail = handle.readDataToEndOfFile()
                    try? handle.close()
                    try tail.write(to: item, options: .atomic)
                } catch {
                    try? handle.close()
                }
            }
        }
    }
}
