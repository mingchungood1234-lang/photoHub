import BackgroundTasks
import CryptoKit
import Foundation
import Network
import Photos
import UIKit

/// Centralized background task identifiers for Night Backup, resolved from the actual
/// `BGTaskSchedulerPermittedIdentifiers` array inside `Bundle.main`'s `Info.plist`.
///
/// - `BGProcessingTask` (`processing`): Does NOT require matching the active bundle ID prefix, so it
///   matches `<bundleID>.night-backup-processing` first and falls back to any exact `Info.plist`
///   entry ending in `.night-backup-processing` (handling SideStore team-ID bundle rewrites cleanly).
/// - `BGContinuedProcessingTask` (`continued`, iOS 26+): Apple requires an exact match starting with
///   `<bundleID>.`. If absent (e.g. SideStore issue #1475), `continued` resolves to `nil` and Night
///   Backup falls back cleanly to `BGProcessingTask` + Background `URLSession`.
enum NightBackupTaskIDs {
    struct Resolution: Equatable, Sendable {
        let bundleIdentifier: String
        let permittedIdentifiers: [String]
        let processingIdentifier: String?
        let continuedIdentifier: String?
        let diagnosticNote: String?

        var expectedContinuedIdentifier: String {
            "\(bundleIdentifier).night-backup"
        }

        var expectedProcessingIdentifier: String {
            "\(bundleIdentifier).night-backup-processing"
        }
    }

    static var bundleIdentifier: String {
        let raw = (Bundle.main.bundleIdentifier ?? "com.photohub.compressor")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return raw.isEmpty ? "com.photohub.compressor" : raw
    }

    static func permittedIdentifiersInInfoPlist() -> [String] {
        (Bundle.main.object(forInfoDictionaryKey: "BGTaskSchedulerPermittedIdentifiers") as? [String]) ?? []
    }

    /// Resolves exact task identifiers from `Info.plist` at runtime.
    static func resolve() -> Resolution {
        let bundleId = bundleIdentifier
        let permitted = permittedIdentifiersInInfoPlist()
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }

        let expectedProcessing = "\(bundleId).night-backup-processing"
        let expectedContinued = "\(bundleId).night-backup"

        // 1. BGProcessingTask does NOT require matching the active bundle ID prefix.
        let matchedProcessing: String? = {
            if permitted.contains(expectedProcessing) {
                return expectedProcessing
            }
            return permitted.first(where: { $0.hasSuffix(".night-backup-processing") })
        }()

        // 2. BGContinuedProcessingTask (iOS 26+) MUST start with `<bundleId>.` and match Info.plist exactly.
        let matchedContinued: String? = {
            if permitted.contains(where: { $0 == expectedContinued && $0.hasPrefix("\(bundleId).") }) {
                return expectedContinued
            }
            return nil
        }()

        var notes: [String] = []
        if matchedProcessing == nil {
            notes.append("No `.night-backup-processing` entry found in Info.plist `BGTaskSchedulerPermittedIdentifiers`.")
        }
        if matchedContinued == nil {
            let hasUnrewrittenContinued = permitted.contains(where: { $0.hasSuffix(".night-backup") })
            if hasUnrewrittenContinued {
                notes.append("iOS 26+ Continuous Background requires `\(expectedContinued)` in `BGTaskSchedulerPermittedIdentifiers` (SideStore issue #1475 leaves it unrewritten; using Background URLSession + BGProcessingTask instead, or add `\(expectedContinued)` to Info.plist for personal builds).")
            } else {
                notes.append("`\(expectedContinued)` missing from Info.plist `BGTaskSchedulerPermittedIdentifiers`.")
            }
        }

        let note = notes.isEmpty ? nil : notes.joined(separator: " ")
        if let note {
            NSLog("[NightBackup] BGTask resolution (bundle=%@ processing=%@ continued=%@): %@", bundleId, matchedProcessing ?? "nil", matchedContinued ?? "nil", note)
        }
        return Resolution(
            bundleIdentifier: bundleId,
            permittedIdentifiers: permitted,
            processingIdentifier: matchedProcessing,
            continuedIdentifier: matchedContinued,
            diagnosticNote: note
        )
    }

    /// Exact matched `BGContinuedProcessingTask` identifier from `Info.plist` (or `nil` if unpermitted for this bundle ID).
    static var continued: String? {
        resolve().continuedIdentifier
    }

    /// Exact matched `BGProcessingTask` identifier from `Info.plist` (or `nil` if absent).
    static var processing: String? {
        resolve().processingIdentifier
    }
}

struct NightBackupScope: Codable, Equatable, Sendable {
    var wifiOnly: Bool = true
    var requireCharging: Bool = true
    /// Rolling staging byte cap in MiB (clamped to `500...1024`, default `750`).
    var windowLimitMB: Int = 750
    /// When `false` (default), uploads start immediately at high priority (`isDiscretionary = false`).
    /// When `true`, enables battery-saver pacing (`earliestBeginDate` / lower priority).
    var batterySaverDiscretionary: Bool = false

    var clampedWindowLimitMB: Int {
        min(1024, max(500, windowLimitMB))
    }

    var windowLimitBytes: Int64 {
        Int64(clampedWindowLimitMB) * 1024 * 1024
    }
}

enum NightBackupPauseReason: String, Codable, Equatable, Sendable {
    case offlineHomeNode = "offline_home_node"
    case bufferFull = "buffer_full"
    case waitingWifi = "waiting_wifi"
    case waitingPower = "waiting_power"
    case lowDiskSpace = "low_disk_space"
    case expiredWaitingResume = "expired_waiting_resume"
    case userPaused = "user_paused"

    var displayTitle: String {
        switch self {
        case .offlineHomeNode:
            return "Home storage is offline."
        case .bufferFull:
            return "Upload queue is busy right now."
        case .waitingWifi:
            return "Waiting for Wi-Fi"
        case .waitingPower:
            return "Waiting to be plugged in"
        case .lowDiskSpace:
            return "Paused — low iPhone storage"
        case .expiredWaitingResume:
            return "Paused — resuming automatically"
        case .userPaused:
            return "Upload paused"
        }
    }

    var detailMessage: String {
        switch self {
        case .offlineHomeNode:
            return "Uploads are paused to keep your photos safe and will retry when it's back online."
        case .bufferFull:
            return "Wait a few minutes and try again."
        case .waitingWifi:
            return "Connect to Wi-Fi (or turn off Wi-Fi Only) to continue."
        case .waitingPower:
            return "Plug in your iPhone (or turn off Only While Plugged In) to continue."
        case .lowDiskSpace:
            return "PhotoHub keeps at least 2 GB free on your iPhone. Free space or wait for active uploads to finish."
        case .expiredWaitingResume:
            return "Your phone will continue uploading in scheduled bursts overnight."
        case .userPaused:
            return "Tap Resume to continue uploading remaining items."
        }
    }
}

enum NightBackupEngine: Equatable, Sendable {
    case idle
    case continuousBackgroundIOS26
    case backgroundSessionAndProcessing
    case foregroundFallback(reason: String)

    var badgeTitle: String {
        switch self {
        case .idle:
            return "Ready"
        case .continuousBackgroundIOS26:
            return "Runs While Locked"
        case .backgroundSessionAndProcessing:
            return "Runs in Background"
        case .foregroundFallback:
            return "Keep Screen Open"
        }
    }

    var helperSubtitle: String? {
        switch self {
        case .idle:
            return nil
        case .continuousBackgroundIOS26:
            return "You can lock your phone while uploads continue."
        case .backgroundSessionAndProcessing:
            return "Phone continues uploads in scheduled bursts."
        case .foregroundFallback:
            return "Automatic background uploads aren't enabled in this build. Keep this screen open to finish uploads."
        }
    }

    var fallbackReason: String? {
        if case .foregroundFallback(let reason) = self {
            return reason
        }
        return nil
    }
}

struct NightBackupStagedEntry: Codable, Equatable, Identifiable, Sendable {
    let entryId: String
    let localIdentifier: String
    /// `"primary"`, `"paired_video"`, or `nil` for standalone photo/video.
    let pairedRole: String?
    let serverHash: String
    let liveGroupId: String?
    let contentIdentifier: String?
    let filename: String
    let mimeType: String
    let creationDate: Date?
    let isFavorite: Bool
    let gpsLat: Double?
    let gpsLng: Double?
    let stagedFilePath: String
    let byteSize: Int64
    var taskIdentifier: Int?
    var attemptCount: Int
    let isVideo: Bool
    let isLivePhoto: Bool

    var id: String { entryId }
}

struct NightBackupCompletedLiveParts: Codable, Equatable, Sendable {
    var localIdentifier: String
    var primaryHash: String?
    var pairedVideoHash: String?
    var primarySafeToDelete: Bool = true
    var pairedSafeToDelete: Bool = true
}

struct NightBackupCheckpoint: Codable, Equatable, Sendable {
    var isActive: Bool = false
    var sessionStartedAt: Date? = nil
    var sessionFinishedAt: Date? = nil
    var targetScope: NightBackupScope = NightBackupScope()
    var totalCandidates: Int = 0
    var completedCount: Int = 0
    var skippedDuplicateCount: Int = 0
    var failedCount: Int = 0
    var bytesUploaded: Int64 = 0
    var bytesRemainingEstimate: Int64 = 0
    var pendingAssetIDs: [String] = []
    var stagedEntries: [NightBackupStagedEntry] = []
    var pauseReason: NightBackupPauseReason? = nil
    var lastErrorMessage: String? = nil
    var completedLivePartsByGroupId: [String: NightBackupCompletedLiveParts] = [:]

    var currentStagedBytes: Int64 {
        stagedEntries.reduce(into: Int64(0)) { $0 += max(0, $1.byteSize) }
    }

    var processedCount: Int {
        completedCount + skippedDuplicateCount + failedCount
    }

    var hasRemainingWork: Bool {
        !pendingAssetIDs.isEmpty || !stagedEntries.isEmpty
    }
}

struct NightBackupPreFlightSummary: Equatable, Sendable {
    let unbackedCount: Int
    let estimatedTotalBytes: Int64
    let orderedAssetIDs: [String]
    let breakdown: BackupReconciliationBreakdown

    static let empty = NightBackupPreFlightSummary(
        unbackedCount: 0,
        estimatedTotalBytes: 0,
        orderedAssetIDs: [],
        breakdown: .empty
    )
}

/// Overnight rolling-window backup engine that uploads multi-GB queues while the screen is locked
/// without exceeding a 500 MB–1 GB active staging window on disk.
///
/// Architecture:
/// - **iOS 26+ primary path:** `BGContinuedProcessingTask` (no GPU resource requirement) started from
///   foreground button tap, updating Live Activity progress monotonically and handing off cleanly on
///   `expirationHandler`.
/// - **Rolling file-backed staging:** Dedicated `Library/Application Support/PhotoHubNightStaging/`
///   directory marked `isExcludedFromBackup = true` and `.completeUntilFirstUserAuthentication`,
///   enforcing both the 500 MB–1 GB cap and a 2 GB free disk floor.
/// - **Single shared background `URLSession`:** Reuses `BackgroundUploadTransport.shared`'s single
///   background `URLSession` (`com.photohub.compressor.silentBgUpload`) via `"night:"` task routing
///   so `com.apple.nsurlsessiond` never leaks orphaned sessions.
/// - **iOS < 26 & resume fallback:** `BGProcessingTask` (`requiresExternalPower`, `requiresNetworkConnectivity`)
///   refills the rolling window overnight and resumes after `expirationHandler` or `503`/`507` pauses.
final class NightBackupCoordinator: ObservableObject, @unchecked Sendable {
    static let shared = NightBackupCoordinator()

    static let taskDescriptionPrefix = "night:"
    static let minimumFreeDiskFloorBytes: Int64 = 2 * 1024 * 1024 * 1024 // 2 GB
    static let largeVideoThresholdBytes: Int64 = 50 * 1024 * 1024 // 50 MB
    static let maxPhotoConcurrency: Int = 4
    static let maxLargeVideoConcurrency: Int = 2

    // MARK: - Published UI State (updated on MainActor)

    @MainActor @Published private(set) var checkpoint: NightBackupCheckpoint = NightBackupCheckpoint()
    @MainActor @Published private(set) var preFlight: NightBackupPreFlightSummary = .empty
    @MainActor @Published private(set) var isScanningPreFlight: Bool = false
    @MainActor @Published private(set) var activeEngine: NightBackupEngine = .idle
    @MainActor @Published private(set) var currentStagingDiskBytes: Int64 = 0
    @MainActor @Published private(set) var statusBanner: String? = nil
    @MainActor @Published private(set) var schedulerDiagnosticNote: String? = nil
    @MainActor @Published private(set) var taskIdResolution: NightBackupTaskIDs.Resolution = NightBackupTaskIDs.resolve()
    @MainActor @Published private(set) var isOnWifi: Bool = true
    @MainActor @Published private(set) var isChargingOrFull: Bool = false

    // MARK: - Internal Synchronized State

    private let lock = NSLock()
    private var state: NightBackupCheckpoint
    private var responseDataByEntryId: [String: Data] = [:]
    private var inFlightBytesByEntryId: [String: Int64] = [:]
    private var isRefillingWindow: Bool = false
    private var shouldStopStagingNewFiles: Bool = false
    private var didRegisterBGTasks: Bool = false
    private var registeredProcessingTaskID: String? = nil
    private var registeredContinuedTaskID: String? = nil
    private var continuedTaskRegistered: Bool = false
    private var processingTaskRegistered: Bool = false
    private var registrationWarning: String? = nil
    private var consecutiveTransientBackoffCount: Int = 0
    private var retryBackoffWorkItem: DispatchWorkItem? = nil
    /// Coordinator-owned lifecycle task (never tied to SwiftUI modal sheet lifetime).
    private var lifecycleTask: Task<Void, Never>? = nil

    // Active BGTask handles & wake continuations
    #if compiler(>=6.2)
    private var activeContinuedTaskRef: AnyObject? = nil
    #endif
    private var activeContinuedContinuation: CheckedContinuation<Bool, Never>? = nil
    private var activeProcessingTask: BGProcessingTask? = nil
    private var activeProcessingContinuation: CheckedContinuation<Void, Never>? = nil
    private var activeForegroundBgTaskId: UIBackgroundTaskIdentifier = .invalid

    // Connectivity & charging monitors
    private let pathMonitor = NWPathMonitor()
    private let pathMonitorQueue = DispatchQueue(label: "photohub.nightBackup.net", qos: .utility)
    private var currentPathIsWifi: Bool = true
    private var currentPathIsSatisfied: Bool = true
    private var batteryObserver: NSObjectProtocol? = nil

    private let isoFormatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withTimeZone]
        f.timeZone = TimeZone.current
        return f
    }()

    private init() {
        self.state = Self.loadCheckpointFromDisk() ?? NightBackupCheckpoint()
        startEnvironmentMonitors()
        let initialSnapshot = state
        let initialDisk = Self.computeStagingDirectoryBytes()
        Task { @MainActor [weak self] in
            guard let self else { return }
            self.checkpoint = initialSnapshot
            self.currentStagingDiskBytes = initialDisk
            if initialSnapshot.isActive {
                self.activeEngine = self.resolvedPassiveEngine()
            }
        }
    }

    // MARK: - Canonical Staging Directory & Checkpoint File

    /// Dedicated Night Backup rolling staging directory (`Library/Application Support/PhotoHubNightStaging/`),
    /// excluded from iCloud backup and readable while locked after first unlock.
    static var nightStagingDirectory: URL {
        let fm = FileManager.default
        let base = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? fm.urls(for: .documentDirectory, in: .userDomainMask).first
            ?? fm.temporaryDirectory
        var dir = base.appendingPathComponent("PhotoHubNightStaging", isDirectory: true)
        if !fm.fileExists(atPath: dir.path) {
            try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        }
        applyStagingProtectionAttributes(to: &dir)
        return dir
    }

    static var checkpointFileURL: URL {
        let fm = FileManager.default
        let base = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? fm.urls(for: .documentDirectory, in: .userDomainMask).first
            ?? fm.temporaryDirectory
        if !fm.fileExists(atPath: base.path) {
            try? fm.createDirectory(at: base, withIntermediateDirectories: true)
        }
        return base.appendingPathComponent("PhotoHubNightBackupState.json")
    }

    static func applyStagingProtectionAttributes(to url: inout URL) {
        var rv = URLResourceValues()
        rv.isExcludedFromBackup = true
        try? url.setResourceValues(rv)
        try? FileManager.default.setAttributes(
            [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
            ofItemAtPath: url.path
        )
    }

    private static func loadCheckpointFromDisk() -> NightBackupCheckpoint? {
        guard let data = try? Data(contentsOf: checkpointFileURL),
              !data.isEmpty else {
            return nil
        }
        return try? JSONDecoder().decode(NightBackupCheckpoint.self, from: data)
    }

    private func persistStateLocked() {
        var url = Self.checkpointFileURL
        do {
            let data = try JSONEncoder().encode(state)
            try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            var rv = URLResourceValues()
            rv.isExcludedFromBackup = true
            try? url.setResourceValues(rv)
        } catch {
            NSLog("[NightBackup] Failed to persist checkpoint: %@", error.localizedDescription)
        }
    }

    private static func computeStagingDirectoryBytes() -> Int64 {
        let fm = FileManager.default
        let dir = nightStagingDirectory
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

    /// Returns all staging file paths currently owned by active/paused Night Backup entries
    /// so `StorageCleanupService` never deletes live Night Backup files.
    func protectedStagingFilePaths() -> Set<String> {
        lock.lock()
        defer { lock.unlock() }
        return Set(state.stagedEntries.map { URL(fileURLWithPath: $0.stagedFilePath).standardizedFileURL.path })
    }

    func activeStagingFileCount() -> Int {
        lock.lock()
        defer { lock.unlock() }
        return state.stagedEntries.count
    }

    // MARK: - Part 1: BGTaskScheduler Registration (Called Before Launch Finishes)

    /// Registers both `BGContinuedProcessingTask` (iOS 26+) and `BGProcessingTask` handlers
    /// using the exact strings resolved from `Info.plist` before app launch finishes.
    /// Never crashes on registration errors (e.g. LiveContainer / SideStore).
    func registerBackgroundTasksOnce() {
        lock.lock()
        if didRegisterBGTasks {
            lock.unlock()
            return
        }
        didRegisterBGTasks = true
        lock.unlock()

        let resolution = NightBackupTaskIDs.resolve()
        var notes: [String] = []
        if let diag = resolution.diagnosticNote {
            notes.append(diag)
        }

        // 1. Register BGProcessingTask using exact matched Info.plist identifier
        //    (BGProcessingTask does NOT require matching the active CFBundleIdentifier prefix).
        var procOk = false
        var matchedProcId: String? = nil
        if let procId = resolution.processingIdentifier {
            procOk = BGTaskScheduler.shared.register(
                forTaskWithIdentifier: procId,
                using: nil
            ) { [weak self] task in
                guard let bgTask = task as? BGProcessingTask else {
                    task.setTaskCompleted(success: false)
                    return
                }
                self?.handleProcessingTaskWake(bgTask)
            }
            if procOk {
                matchedProcId = procId
            } else {
                let msg = "BGProcessingTask registration returned false for `\(procId)`."
                NSLog("[NightBackup] Warning: %@", msg)
                notes.append(msg)
            }
        }

        // 2. Register BGContinuedProcessingTask on iOS 26+ ONLY if exact `<bundleID>.night-backup` is in Info.plist
        var contOk = false
        var matchedContId: String? = nil
        #if compiler(>=6.2)
        if #available(iOS 26.0, *), let contId = resolution.continuedIdentifier {
            contOk = BGTaskScheduler.shared.register(
                forTaskWithIdentifier: contId,
                using: nil
            ) { [weak self] task in
                guard let continuedTask = task as? BGContinuedProcessingTask else {
                    task.setTaskCompleted(success: false)
                    return
                }
                self?.handleContinuedProcessingTaskLaunch(continuedTask)
            }
            if contOk {
                matchedContId = contId
            } else {
                let msg = "BGContinuedProcessingTask registration returned false for `\(contId)`."
                NSLog("[NightBackup] Warning: %@", msg)
                notes.append(msg)
            }
        }
        #endif

        let combinedNote = notes.isEmpty ? nil : notes.joined(separator: " ")
        lock.lock()
        processingTaskRegistered = procOk
        registeredProcessingTaskID = matchedProcId
        continuedTaskRegistered = contOk
        registeredContinuedTaskID = matchedContId
        registrationWarning = combinedNote
        lock.unlock()

        Task { @MainActor [weak self] in
            guard let self else { return }
            self.taskIdResolution = resolution
            self.schedulerDiagnosticNote = combinedNote
        }
    }

    // MARK: - Environment Monitors (Wi-Fi & Charging)

    private func startEnvironmentMonitors() {
        pathMonitor.pathUpdateHandler = { [weak self] path in
            guard let self else { return }
            let onWifi = path.usesInterfaceType(.wifi)
            let satisfied = (path.status == .satisfied)
            self.lock.lock()
            let wasWaitingWifi = (self.state.isActive && self.state.pauseReason == .waitingWifi)
            self.currentPathIsWifi = onWifi
            self.currentPathIsSatisfied = satisfied
            self.lock.unlock()

            Task { @MainActor [weak self] in
                self?.isOnWifi = onWifi
            }
            if wasWaitingWifi && onWifi && satisfied {
                self.resumeFromEnvironmentChangeIfNeeded()
            }
        }
        pathMonitor.start(queue: pathMonitorQueue)

        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            UIDevice.current.isBatteryMonitoringEnabled = true
            let charging = Self.readIsChargingOrFullOnMain()
            self.isChargingOrFull = charging
            self.batteryObserver = NotificationCenter.default.addObserver(
                forName: UIDevice.batteryStateDidChangeNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                guard let self else { return }
                let nowCharging = Self.readIsChargingOrFullOnMain()
                self.isChargingOrFull = nowCharging
                self.lock.lock()
                let wasWaitingPower = (self.state.isActive && self.state.pauseReason == .waitingPower)
                self.lock.unlock()
                if wasWaitingPower && nowCharging {
                    self.resumeFromEnvironmentChangeIfNeeded()
                }
            }
        }
    }

    @MainActor
    private static func readIsChargingOrFullOnMain() -> Bool {
        UIDevice.current.isBatteryMonitoringEnabled = true
        let state = UIDevice.current.batteryState
        return state == .charging || state == .full
    }

    private func checkConstraints(scope: NightBackupScope) async -> NightBackupPauseReason? {
        lock.lock()
        let onWifi = currentPathIsWifi
        let satisfied = currentPathIsSatisfied
        lock.unlock()

        if scope.wifiOnly && (!onWifi || !satisfied) {
            return .waitingWifi
        }
        if scope.requireCharging {
            let charging = await MainActor.run { Self.readIsChargingOrFullOnMain() }
            if !charging {
                return .waitingPower
            }
        }
        return nil
    }

    private func resumeFromEnvironmentChangeIfNeeded() {
        Task.detached(priority: .utility) { [weak self] in
            guard let self else { return }
            let scope: NightBackupScope? = {
                self.lock.lock()
                defer { self.lock.unlock() }
                guard self.state.isActive else { return nil }
                return self.state.targetScope
            }()
            guard let scope else { return }
            if await self.checkConstraints(scope: scope) == nil {
                self.lock.lock()
                self.state.pauseReason = nil
                self.shouldStopStagingNewFiles = false
                self.persistStateLocked()
                self.lock.unlock()
                await self.publishStateToMain()
                await self.resubmitPausedStagedEntriesIfNeeded()
                await self.refillRollingWindowIfNeeded()
            }
        }
    }

    // MARK: - Pre-Flight Scan (Skips backedUpOriginal, restoredOriginal, generatedProxy)

    /// Scans Apple Photos for unbacked-up items using `.autoBackup` scanner policy
    /// (strictly skipping `backedUpOriginal`, `restoredOriginal`, and `generatedProxy`).
    @discardableResult
    func refreshPreFlightSummary(settings: AppSettings) async -> NightBackupPreFlightSummary {
        await MainActor.run { isScanningPreFlight = true }
        let baseURL = settings.normalizedBaseURL
        let apiKey = settings.apiKey

        let summary = await Task.detached(priority: .userInitiated) { () -> NightBackupPreFlightSummary in
            let status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
            guard status == .authorized || status == .limited else {
                return .empty
            }
            let service = PhotoLibraryService()
            let cachedServer = LocalProxyStore.shared.cachedPhotos(baseURL: baseURL, apiKey: apiKey)
            let candidates = service.scanCandidates(
                tracker: LocalProxyTracker.shared,
                knownServerPhotos: cachedServer,
                maxResults: 100_000,
                maxInspect: 100_000,
                skipBackedUpOriginals: true,
                policy: .autoBackup
            )
            // Prioritize smaller items first or chronological oldest-first so progress ticks steadily;
            // keep deterministic oldest-first ordering.
            let ordered = candidates.sorted {
                let d1 = $0.creationDate ?? .distantPast
                let d2 = $1.creationDate ?? .distantPast
                if d1 != d2 { return d1 < d2 }
                return $0.id < $1.id
            }
            let totalBytes = ordered.reduce(into: Int64(0)) { $0 += max(0, $1.estimatedBytes) }
            let breakdown = service.buildBackupReconciliationBreakdown(
                tracker: LocalProxyTracker.shared,
                knownServerPhotos: cachedServer,
                failedCount: 0
            )
            return NightBackupPreFlightSummary(
                unbackedCount: ordered.count,
                estimatedTotalBytes: totalBytes,
                orderedAssetIDs: ordered.map { $0.id },
                breakdown: breakdown
            )
        }.value

        await MainActor.run {
            self.preFlight = summary
            self.isScanningPreFlight = false
        }
        return summary
    }

    // MARK: - Singleton-Owned Sheet Triggers (Immune to View Dismissal Cancellation)

    @MainActor
    func triggerPreFlightRefresh(settings: AppSettings) {
        Task.detached(priority: .userInitiated) { [weak self] in
            _ = await self?.refreshPreFlightSummary(settings: settings)
        }
    }

    /// Batches all locally tracked `backedUpOriginal` / `restoredOriginal` server hashes through
    /// `POST /api/check`, clears stale backed-up marks for missing/trashed items, refreshes pre-flight,
    /// and returns a plain-language summary string for the UI.
    func reverifyAgainstCloud(settings: AppSettings) async -> String {
        let (isSignedIn, baseURL, apiClient) = await MainActor.run { () -> (Bool, URL?, PhotoHubAPIClient) in
            (settings.isSignedIn, settings.normalizedBaseURL, PhotoHubAPIClient(settings: settings))
        }
        guard isSignedIn, baseURL != nil else {
            return "Sign in to PhotoHub Cloud first."
        }

        let tracker = LocalProxyTracker.shared
        let mappings = tracker.allBackedUpAndRestoredAssetMappings()
        guard !mappings.isEmpty else {
            _ = await refreshPreFlightSummary(settings: settings)
            return "No tracked backups to re-verify yet."
        }

        let uniqueHashes = Array(Set(mappings.map { $0.serverHash }))
        var results: [String: CheckResponse] = [:]
        do {
            var idx = 0
            while idx < uniqueHashes.count {
                let end = min(uniqueHashes.count, idx + 100)
                let batch = Array(uniqueHashes[idx..<end])
                let res = try await apiClient.checkHashesBatch(batch)
                for (k, v) in res {
                    results[k.lowercased()] = v
                }
                idx = end
            }
        } catch {
            return PlainLanguageErrorMapper.format(error.localizedDescription).title
        }

        let missingIds = mappings.compactMap { row -> String? in
            guard let resp = results[row.serverHash] else { return row.assetId }
            return (!resp.exists || resp.inTrash == true) ? row.assetId : nil
        }
        if !missingIds.isEmpty {
            tracker.clearStaleBackupMarks(assetIds: missingIds)
        }
        _ = await refreshPreFlightSummary(settings: settings)
        return missingIds.isEmpty
            ? "All \(mappings.count) tracked items confirmed in Cloud."
            : "Found \(missingIds.count) item\(missingIds.count == 1 ? "" : "s") missing from Cloud — added back to queue."
    }

    @MainActor
    func triggerStart(settings: AppSettings, scope: NightBackupScope) {
        lock.lock()
        lifecycleTask = Task.detached(priority: .userInitiated) { [weak self] in
            await self?.startNightBackup(settings: settings, scope: scope)
        }
        lock.unlock()
    }

    @MainActor
    func triggerPause() {
        lock.lock()
        lifecycleTask = Task.detached(priority: .userInitiated) { [weak self] in
            await self?.pauseNightBackup()
        }
        lock.unlock()
    }

    @MainActor
    func triggerResume(settings: AppSettings) {
        lock.lock()
        lifecycleTask = Task.detached(priority: .userInitiated) { [weak self] in
            await self?.resumeNightBackup(settings: settings)
        }
        lock.unlock()
    }

    @MainActor
    func triggerCancelAndCleanStaging() {
        lock.lock()
        lifecycleTask = Task.detached(priority: .userInitiated) { [weak self] in
            await self?.cancelAndCleanStaging()
        }
        lock.unlock()
    }

    // MARK: - Foreground Start, Pause, Resume, Cancel

    /// Starts an overnight Night Backup session from the user's foreground button tap.
    func startNightBackup(settings: AppSettings, scope: NightBackupScope) async {
        guard settings.isSignedIn, settings.normalizedBaseURL != nil else {
            await MainActor.run {
                statusBanner = "Sign in to your photoHub server before starting Night Backup."
            }
            return
        }

        // Persist user's chosen defaults
        await MainActor.run {
            settings.nightBackupWifiOnly = scope.wifiOnly
            settings.nightBackupRequireCharging = scope.requireCharging
            settings.nightBackupWindowLimitMB = scope.clampedWindowLimitMB
            settings.nightBackupBatterySaverDiscretionary = scope.batterySaverDiscretionary
            statusBanner = nil
        }

        let summary = await refreshPreFlightSummary(settings: settings)
        guard summary.unbackedCount > 0 else {
            await MainActor.run {
                statusBanner = "All photos and videos are already backed up."
            }
            return
        }

        var normalizedScope = scope
        normalizedScope.windowLimitMB = scope.clampedWindowLimitMB

        // Initialize fresh checkpoint
        lock.lock()
        cancelRetryBackoffLocked()
        shouldStopStagingNewFiles = false
        consecutiveTransientBackoffCount = 0
        state = NightBackupCheckpoint(
            isActive: true,
            sessionStartedAt: Date(),
            sessionFinishedAt: nil,
            targetScope: normalizedScope,
            totalCandidates: summary.unbackedCount,
            completedCount: 0,
            skippedDuplicateCount: 0,
            failedCount: 0,
            bytesUploaded: 0,
            bytesRemainingEstimate: summary.estimatedTotalBytes,
            pendingAssetIDs: summary.orderedAssetIDs,
            stagedEntries: [],
            pauseReason: nil,
            lastErrorMessage: nil,
            completedLivePartsByGroupId: [:]
        )
        persistStateLocked()
        lock.unlock()

        await publishStateToMain()

        // Ensure dedicated staging folder exists with backup exclusion + lock-screen accessibility
        _ = Self.nightStagingDirectory

        // Check Wi-Fi / charging preconditions right away
        if let unmetReason = await checkConstraints(scope: normalizedScope) {
            lock.lock()
            state.pauseReason = unmetReason
            persistStateLocked()
            lock.unlock()
            scheduleProcessingWake(scope: normalizedScope, earliestSeconds: 5 * 60)
            await publishStateToMain()
            await MainActor.run {
                activeEngine = resolvedPassiveEngine()
                statusBanner = unmetReason.detailMessage
            }
            return
        }

        // Start primary execution engine (iOS 26+ BGContinuedProcessingTask -> iOS < 26 BGProcessingTask + URLSession -> Foreground Fallback)
        await launchPrimaryExecutionEngine(scope: normalizedScope, totalCount: summary.unbackedCount)
    }

    func pauseNightBackup() async {
        let taskIDs = currentRegisteredTaskIDs()
        lock.lock()
        cancelRetryBackoffLocked()
        shouldStopStagingNewFiles = true
        state.pauseReason = .userPaused
        state.lastErrorMessage = nil
        persistStateLocked()
        lock.unlock()

        // Cancel only active BGTask requests; keep already-staged files intact so Resume continues immediately
        if let procId = taskIDs.processing {
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: procId)
        }
        #if compiler(>=6.2)
        if #available(iOS 26.0, *) {
            if let contId = taskIDs.continued {
                BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: contId)
            }
            finishActiveContinuedTask(success: false)
        }
        #endif
        finishActiveProcessingTask(success: true)
        endForegroundBackgroundTask()

        await publishStateToMain()
        await MainActor.run {
            statusBanner = "Overnight Backup paused. Tap Resume anytime to continue."
        }
    }

    func resumeNightBackup(settings: AppSettings) async {
        let snapshot: NightBackupCheckpoint = {
            lock.lock()
            defer { lock.unlock() }
            return state
        }()
        guard snapshot.isActive, snapshot.hasRemainingWork else {
            await startNightBackup(
                settings: settings,
                scope: NightBackupScope(
                    wifiOnly: settings.nightBackupWifiOnly,
                    requireCharging: settings.nightBackupRequireCharging,
                    windowLimitMB: settings.nightBackupWindowLimitMB,
                    batterySaverDiscretionary: settings.nightBackupBatterySaverDiscretionary
                )
            )
            return
        }

        if let unmetReason = await checkConstraints(scope: snapshot.targetScope) {
            lock.lock()
            state.pauseReason = unmetReason
            persistStateLocked()
            lock.unlock()
            scheduleProcessingWake(scope: snapshot.targetScope, earliestSeconds: 5 * 60)
            await publishStateToMain()
            await MainActor.run { statusBanner = unmetReason.detailMessage }
            return
        }

        lock.lock()
        cancelRetryBackoffLocked()
        shouldStopStagingNewFiles = false
        consecutiveTransientBackoffCount = 0
        state.pauseReason = nil
        persistStateLocked()
        lock.unlock()

        await publishStateToMain()
        await launchPrimaryExecutionEngine(
            scope: snapshot.targetScope,
            totalCount: max(1, snapshot.totalCandidates)
        )
    }

    /// Cancels an active Night Backup session, cancels its in-flight URLSession tasks,
    /// and deletes all staged files in `PhotoHubNightStaging/` without touching `LocalProxyTracker`.
    func cancelAndCleanStaging() async {
        let taskIDs = currentRegisteredTaskIDs()
        let entriesToCancel: [NightBackupStagedEntry] = {
            lock.lock()
            defer { lock.unlock() }
            cancelRetryBackoffLocked()
            shouldStopStagingNewFiles = true
            let list = state.stagedEntries
            state.isActive = false
            state.sessionFinishedAt = Date()
            state.pendingAssetIDs = []
            state.stagedEntries = []
            state.pauseReason = nil
            state.lastErrorMessage = nil
            state.bytesRemainingEstimate = 0
            responseDataByEntryId.removeAll()
            inFlightBytesByEntryId.removeAll()
            persistStateLocked()
            return list
        }()

        // Cancel scheduled BGTasks
        if let procId = taskIDs.processing {
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: procId)
        }
        #if compiler(>=6.2)
        if #available(iOS 26.0, *) {
            if let contId = taskIDs.continued {
                BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: contId)
            }
            finishActiveContinuedTask(success: false)
        }
        #endif
        finishActiveProcessingTask(success: false)
        endForegroundBackgroundTask()

        // Cancel in-flight URLSession tasks belonging to Night Backup
        let entryIds = Set(entriesToCancel.map { $0.entryId })
        BackgroundUploadTransport.shared.cancelNightBackupTasks(entryIds: entryIds)

        // Delete staged files & sweep directory cleanly
        for entry in entriesToCancel {
            try? FileManager.default.removeItem(at: URL(fileURLWithPath: entry.stagedFilePath))
        }
        await sweepOrphanedNightStagingFiles(minAgeSeconds: 0)

        await MainActor.run {
            activeEngine = .idle
            statusBanner = "Overnight Backup stopped and temporary files cleared."
        }
        await publishStateToMain()
    }

    /// Called on app foreground `.active` resume to reconcile finished tasks, check environment,
    /// and sweep orphaned files left by abrupt termination.
    func onAppBecameActive() {
        Task.detached(priority: .utility) { [weak self] in
            guard let self else { return }
            await self.reconcileStagedEntriesWithLiveSession()
            await self.sweepOrphanedNightStagingFiles(minAgeSeconds: 2 * 3600)

            let snapshot: NightBackupCheckpoint = {
                self.lock.lock()
                defer { self.lock.unlock() }
                return self.state
            }()

            if snapshot.isActive && snapshot.hasRemainingWork && snapshot.pauseReason != .userPaused {
                if await self.checkConstraints(scope: snapshot.targetScope) == nil {
                    self.lock.lock()
                    self.shouldStopStagingNewFiles = false
                    if self.state.pauseReason == .waitingWifi
                        || self.state.pauseReason == .waitingPower
                        || self.state.pauseReason == .expiredWaitingResume {
                        self.state.pauseReason = nil
                        self.persistStateLocked()
                    }
                    self.lock.unlock()
                    await self.resubmitPausedStagedEntriesIfNeeded()
                    await self.refillRollingWindowIfNeeded()
                }
            }
            await self.publishStateToMain()
        }
    }

    // MARK: - Part 3: Engine Launch, BGContinuedProcessingTask (iOS 26+) & BGProcessingTask

    private func currentRegisteredTaskIDs() -> (processing: String?, continued: String?) {
        lock.lock()
        defer { lock.unlock() }
        return (registeredProcessingTaskID, registeredContinuedTaskID)
    }

    private func resolvedPassiveEngine() -> NightBackupEngine {
        lock.lock()
        let procOk = processingTaskRegistered
        let warn = registrationWarning
        lock.unlock()

        if !procOk {
            return .foregroundFallback(reason: warn ?? "BGProcessingTask unavailable in this build.")
        }
        return .backgroundSessionAndProcessing
    }

    private func launchPrimaryExecutionEngine(scope: NightBackupScope, totalCount: Int) async {
        // 1. iOS 26+ primary path: BGContinuedProcessingTask (strictly submitted from foreground tap)
        #if compiler(>=6.2)
        if #available(iOS 26.0, *) {
            lock.lock()
            let canUseContinued = continuedTaskRegistered
            let contId = registeredContinuedTaskID
            lock.unlock()

            if canUseContinued, let contId {
                let request = BGContinuedProcessingTaskRequest(
                    identifier: contId,
                    title: "Night Backup",
                    subtitle: "Preparing \(totalCount) items..."
                )
                request.strategy = .queue
                // Explicitly do NOT request GPU resources (upload workload only).
                do {
                    try BGTaskScheduler.shared.submit(request)
                    scheduleProcessingWake(scope: scope, earliestSeconds: 15 * 60)
                    await MainActor.run {
                        activeEngine = .continuousBackgroundIOS26
                        statusBanner = nil
                    }
                    // Also kick off initial window refill immediately while system launches the task
                    await resubmitPausedStagedEntriesIfNeeded()
                    await refillRollingWindowIfNeeded()
                    return
                } catch {
                    let msg = "BGContinuedProcessingTask submit failed (\(error.localizedDescription)); using Background URLSession + BGProcessingTask."
                    NSLog("[NightBackup] %@", msg)
                    await MainActor.run {
                        schedulerDiagnosticNote = msg
                    }
                }
            }
        }
        #endif

        // 2. iOS < 26 (or when iOS 26+ continued ID wasn't rewritten by SideStore):
        //    Background URLSession + BGProcessingTask (matched directly from Info.plist)
        let scheduleError = scheduleProcessingWake(scope: scope, earliestSeconds: 15 * 60)
        await MainActor.run {
            if let scheduleError {
                activeEngine = .foregroundFallback(reason: scheduleError)
                schedulerDiagnosticNote = scheduleError
                // Never duplicate the scheduler warning into the bottom statusBanner
                statusBanner = nil
            } else {
                activeEngine = .backgroundSessionAndProcessing
                statusBanner = nil
            }
        }

        beginForegroundBackgroundTask()
        await resubmitPausedStagedEntriesIfNeeded()
        await refillRollingWindowIfNeeded()
    }

    /// Schedules a `BGProcessingTaskRequest` wake (`requiresExternalPower`, `requiresNetworkConnectivity`)
    /// to refill the rolling window overnight or recover from `expirationHandler` / transient pauses.
    @discardableResult
    func scheduleProcessingWake(scope: NightBackupScope, earliestSeconds: TimeInterval) -> String? {
        lock.lock()
        let procOk = processingTaskRegistered
        let procId = registeredProcessingTaskID
        let warn = registrationWarning
        lock.unlock()

        guard procOk, let procId else {
            return warn ?? "BGProcessingTask not registered."
        }

        let request = BGProcessingTaskRequest(identifier: procId)
        request.requiresExternalPower = scope.requireCharging
        request.requiresNetworkConnectivity = true
        request.earliestBeginDate = Date(timeIntervalSinceNow: max(60, earliestSeconds))
        do {
            try BGTaskScheduler.shared.submit(request)
            return nil
        } catch {
            let msg = "BGProcessingTask submit failed for `\(procId)`: \(error.localizedDescription)"
            NSLog("[NightBackup] %@", msg)
            return msg
        }
    }

    #if compiler(>=6.2)
    @available(iOS 26.0, *)
    private func handleContinuedProcessingTaskLaunch(_ task: BGContinuedProcessingTask) {
        lock.lock()
        activeContinuedTaskRef = task
        shouldStopStagingNewFiles = false
        let initialTotal = max(Int64(state.totalCandidates), 1)
        let initialBytes = max(state.bytesUploaded + state.bytesRemainingEstimate, initialTotal)
        let useByteProgress = (state.bytesUploaded + state.bytesRemainingEstimate) > 0
        task.progress.totalUnitCount = useByteProgress ? initialBytes : initialTotal
        task.progress.completedUnitCount = useByteProgress ? state.bytesUploaded : Int64(state.processedCount)
        lock.unlock()

        Task { @MainActor [weak self] in
            self?.activeEngine = .continuousBackgroundIOS26
        }

        task.expirationHandler = { [weak self] in
            guard let self else {
                task.setTaskCompleted(success: false)
                return
            }
            self.lock.lock()
            self.shouldStopStagingNewFiles = true
            if self.state.isActive && self.state.hasRemainingWork {
                self.state.pauseReason = .expiredWaitingResume
                self.persistStateLocked()
            }
            let remaining = self.state.hasRemainingWork
            let curScope = self.state.targetScope
            let cont = self.activeContinuedContinuation
            self.activeContinuedContinuation = nil
            self.activeContinuedTaskRef = nil
            self.lock.unlock()

            // Leave already-submitted URLSession tasks running in nsurlsessiond; schedule BGProcessingTask resume wake.
            if remaining {
                self.scheduleProcessingWake(scope: curScope, earliestSeconds: 5 * 60)
            }
            cont?.resume(returning: false)
            task.setTaskCompleted(success: false)
            Task { await self.publishStateToMain() }
        }

        Task.detached(priority: .userInitiated) { [weak self] in
            guard let self else {
                task.setTaskCompleted(success: false)
                return
            }
            await self.reconcileStagedEntriesWithLiveSession()
            await self.resubmitPausedStagedEntriesIfNeeded()
            await self.refillRollingWindowIfNeeded()
            self.updateContinuedTaskProgressLockedOrUnlocked()

            // Wait until Night Backup drains completely, is paused, or expires
            let succeeded = await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
                self.lock.lock()
                if !self.state.isActive || !self.state.hasRemainingWork {
                    let ok = (self.state.failedCount == 0)
                    self.lock.unlock()
                    continuation.resume(returning: ok)
                    return
                }
                self.activeContinuedContinuation = continuation
                self.lock.unlock()
            }

            self.finishActiveContinuedTask(success: succeeded)
        }
    }

    @available(iOS 26.0, *)
    private func finishActiveContinuedTask(success: Bool) {
        lock.lock()
        let task = activeContinuedTaskRef as? BGContinuedProcessingTask
        activeContinuedTaskRef = nil
        let cont = activeContinuedContinuation
        activeContinuedContinuation = nil
        lock.unlock()

        cont?.resume(returning: success)
        task?.setTaskCompleted(success: success)
    }
    #endif

    private func updateContinuedTaskProgressLockedOrUnlocked() {
        #if compiler(>=6.2)
        if #available(iOS 26.0, *) {
            lock.lock()
            let task = activeContinuedTaskRef as? BGContinuedProcessingTask
            let totalItems = max(1, state.totalCandidates)
            let doneItems = min(totalItems, state.processedCount)
            let uploaded = state.bytesUploaded
            let estTotalBytes = uploaded + state.bytesRemainingEstimate
            lock.unlock()

            guard let task else { return }
            if estTotalBytes > 0 {
                task.progress.totalUnitCount = max(estTotalBytes, uploaded, 1)
                task.progress.completedUnitCount = min(task.progress.totalUnitCount, uploaded)
            } else {
                task.progress.totalUnitCount = Int64(totalItems)
                task.progress.completedUnitCount = Int64(doneItems)
            }
            let uploadedStr = ByteCountFormatter.string(fromByteCount: uploaded, countStyle: .file)
            task.updateTitle("Night Backup", subtitle: "\(doneItems)/\(totalItems) • \(uploadedStr)")
        }
        #endif
    }

    private func handleProcessingTaskWake(_ task: BGProcessingTask) {
        lock.lock()
        activeProcessingTask = task
        let snapshot = state
        lock.unlock()

        guard snapshot.isActive, snapshot.hasRemainingWork, snapshot.pauseReason != .userPaused else {
            finishActiveProcessingTask(success: true)
            return
        }

        task.expirationHandler = { [weak self] in
            guard let self else {
                task.setTaskCompleted(success: false)
                return
            }
            self.lock.lock()
            self.shouldStopStagingNewFiles = true
            if self.state.isActive && self.state.hasRemainingWork {
                self.state.pauseReason = .expiredWaitingResume
                self.persistStateLocked()
            }
            let remaining = self.state.hasRemainingWork
            let curScope = self.state.targetScope
            let cont = self.activeProcessingContinuation
            self.activeProcessingContinuation = nil
            self.activeProcessingTask = nil
            self.lock.unlock()

            if remaining {
                self.scheduleProcessingWake(scope: curScope, earliestSeconds: 5 * 60)
            }
            cont?.resume()
            task.setTaskCompleted(success: false)
            Task { await self.publishStateToMain() }
        }

        Task.detached(priority: .utility) { [weak self] in
            guard let self else {
                task.setTaskCompleted(success: false)
                return
            }
            if let unmet = await self.checkConstraints(scope: snapshot.targetScope) {
                self.lock.lock()
                self.state.pauseReason = unmet
                self.persistStateLocked()
                self.lock.unlock()
                self.scheduleProcessingWake(scope: snapshot.targetScope, earliestSeconds: 15 * 60)
                await self.publishStateToMain()
                self.finishActiveProcessingTask(success: true)
                return
            }

            self.lock.lock()
            self.shouldStopStagingNewFiles = false
            self.state.pauseReason = nil
            self.persistStateLocked()
            self.lock.unlock()

            await self.reconcileStagedEntriesWithLiveSession()
            await self.resubmitPausedStagedEntriesIfNeeded()
            await self.refillRollingWindowIfNeeded()

            // Stay alive cleanly within the wake window while active uploads drain & trigger refills
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                self.lock.lock()
                if !self.state.isActive || !self.state.hasRemainingWork || self.state.pauseReason != nil {
                    self.lock.unlock()
                    continuation.resume()
                    return
                }
                self.activeProcessingContinuation = continuation
                self.lock.unlock()

                // Hand off cleanly to URLSession after 90s if still transferring huge files so iOS doesn't force-expire
                DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 90.0) { [weak self] in
                    guard let self else { return }
                    self.lock.lock()
                    let pendingCont = self.activeProcessingContinuation
                    self.activeProcessingContinuation = nil
                    let stillHasWork = self.state.isActive && self.state.hasRemainingWork
                    let curScope = self.state.targetScope
                    self.lock.unlock()
                    if stillHasWork {
                        self.scheduleProcessingWake(scope: curScope, earliestSeconds: 5 * 60)
                    }
                    pendingCont?.resume()
                }
            }

            self.finishActiveProcessingTask(success: true)
        }
    }

    private func finishActiveProcessingTask(success: Bool) {
        lock.lock()
        let task = activeProcessingTask
        activeProcessingTask = nil
        let cont = activeProcessingContinuation
        activeProcessingContinuation = nil
        lock.unlock()

        cont?.resume()
        task?.setTaskCompleted(success: success)
    }

    private func beginForegroundBackgroundTask() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.endForegroundBackgroundTask()
            let id = UIApplication.shared.beginBackgroundTask(withName: "PhotoHubNightBackupFeeder") { [weak self] in
                guard let self else { return }
                self.lock.lock()
                self.shouldStopStagingNewFiles = true
                let hasWork = self.state.isActive && self.state.hasRemainingWork
                let curScope = self.state.targetScope
                if hasWork && self.state.pauseReason == nil {
                    self.state.pauseReason = .expiredWaitingResume
                    self.persistStateLocked()
                }
                self.lock.unlock()
                if hasWork {
                    self.scheduleProcessingWake(scope: curScope, earliestSeconds: 5 * 60)
                }
                self.endForegroundBackgroundTask()
            }
            self.lock.lock()
            self.activeForegroundBgTaskId = id
            self.lock.unlock()
        }
    }

    private func endForegroundBackgroundTask() {
        lock.lock()
        let id = activeForegroundBgTaskId
        activeForegroundBgTaskId = .invalid
        lock.unlock()
        guard id != .invalid else { return }
        DispatchQueue.main.async {
            UIApplication.shared.endBackgroundTask(id)
        }
    }

    // MARK: - Part 2: Rolling Window Feeder (500 MB–1 GB Cap + 2 GB Free Floor + Live Photo Atomicity)

    private func hasEnoughFreeDiskSpace(forIncomingBytes incomingBytes: Int64) -> Bool {
        let dir = Self.nightStagingDirectory
        let vals = try? dir.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey, .volumeAvailableCapacityKey])
        let available: Int64
        if let imp = vals?.volumeAvailableCapacityForImportantUsage, imp > 0 {
            available = imp
        } else if let basic = vals?.volumeAvailableCapacity, basic > 0 {
            available = Int64(basic)
        } else {
            return true
        }
        return (available - max(0, incomingBytes)) >= Self.minimumFreeDiskFloorBytes
    }

    private func maxAllowedInFlightTasksLocked() -> Int {
        let hasLargeVideo = state.stagedEntries.contains { $0.byteSize >= Self.largeVideoThresholdBytes }
        return hasLargeVideo ? Self.maxLargeVideoConcurrency : Self.maxPhotoConcurrency
    }

    /// Feeds the rolling staging window up to `targetScope.windowLimitBytes` (default 750 MB)
    /// and submits tasks to the shared background `URLSession`.
    func refillRollingWindowIfNeeded() async {
        lock.lock()
        if isRefillingWindow {
            lock.unlock()
            return
        }
        guard state.isActive, !shouldStopStagingNewFiles else {
            lock.unlock()
            return
        }
        if let reason = state.pauseReason,
           reason == .userPaused || reason == .offlineHomeNode || reason == .bufferFull || reason == .lowDiskSpace {
            lock.unlock()
            return
        }
        isRefillingWindow = true
        let scope = state.targetScope
        lock.unlock()

        defer {
            lock.lock()
            isRefillingWindow = false
            lock.unlock()
        }

        // Verify Wi-Fi / charging constraints before exporting any new assets
        if let unmet = await checkConstraints(scope: scope) {
            lock.lock()
            state.pauseReason = unmet
            persistStateLocked()
            lock.unlock()
            scheduleProcessingWake(scope: scope, earliestSeconds: 5 * 60)
            await publishStateToMain()
            return
        }

        let (authToken, baseURL, apiClient) = await MainActor.run { () -> (String, URL?, PhotoHubAPIClient) in
            let s = AppSettings()
            return (
                s.authToken.trimmingCharacters(in: .whitespacesAndNewlines),
                s.normalizedBaseURL,
                PhotoHubAPIClient(settings: s)
            )
        }
        guard !authToken.isEmpty, let baseURL else {
            lock.lock()
            state.lastErrorMessage = "Missing sign-in session."
            state.pauseReason = .userPaused
            persistStateLocked()
            lock.unlock()
            await publishStateToMain()
            return
        }

        // 1. Batch pre-check upcoming window slice (up to 64 cached small images) via POST /api/check
        await batchPrecheckUpcomingSlice(apiClient: apiClient)

        let photoService = PhotoLibraryService()
        let tracker = LocalProxyTracker.shared
        let windowCapBytes = scope.windowLimitBytes

        while true {
            let nextAssetId: String? = {
                lock.lock()
                defer { lock.unlock() }
                guard state.isActive, !shouldStopStagingNewFiles, state.pauseReason == nil else {
                    return nil
                }
                let activeTaskCount = state.stagedEntries.filter { $0.taskIdentifier != nil }.count
                let maxConc = maxAllowedInFlightTasksLocked()
                if activeTaskCount >= maxConc {
                    return nil
                }
                let currentStaged = state.currentStagedBytes
                if currentStaged >= windowCapBytes && !state.stagedEntries.isEmpty {
                    return nil
                }
                return state.pendingAssetIDs.first
            }()

            guard let assetId = nextAssetId else { break }

            // Fetch PHAsset (skip deleted/missing or already-tracked assets)
            guard let asset = PHAsset.fetchAssets(withLocalIdentifiers: [assetId], options: nil).firstObject else {
                removePendingAsset(assetId)
                continue
            }

            if tracker.shouldSkipAsset(assetId: assetId, policy: .autoBackup) {
                removePendingAsset(assetId)
                incrementSkippedDuplicate(estimatedBytes: PhotoLibraryService.estimateBytes(for: asset))
                continue
            }

            // Pre-check disk floor using estimated size before even exporting
            let estBytes = PhotoLibraryService.estimateBytes(for: asset)
            let isStagedEmptyNow: Bool = {
                lock.lock()
                defer { lock.unlock() }
                return state.stagedEntries.isEmpty
            }()
            let currentStagedNow: Int64 = {
                lock.lock()
                defer { lock.unlock() }
                return state.currentStagedBytes
            }()

            // If this asset would overflow the rolling window AND other files are already staged, stop refilling for now
            if !isStagedEmptyNow && estBytes > 0 && (currentStagedNow + estBytes) > windowCapBytes {
                break
            }

            if !hasEnoughFreeDiskSpace(forIncomingBytes: max(estBytes, 32 * 1024 * 1024)) {
                lock.lock()
                state.pauseReason = .lowDiskSpace
                state.lastErrorMessage = "Less than 2 GB free on iPhone. Waiting for space before staging more files."
                persistStateLocked()
                lock.unlock()
                await publishStateToMain()
                break
            }

            // Export original master (with `isNetworkAccessAllowed = true`)
            let master: ExportedMaster
            do {
                master = try await photoService.exportOriginalMasterAsync(for: asset)
            } catch {
                NSLog("[NightBackup] Export failed for %@: %@", assetId, error.localizedDescription)
                removePendingAsset(assetId)
                incrementFailed(
                    estimatedBytes: estBytes,
                    message: "Export failed: \(error.localizedDescription)"
                )
                continue
            }

            var keepMasterTemp = false
            defer {
                if !keepMasterTemp {
                    try? FileManager.default.removeItem(at: master.fileURL)
                }
            }

            // Never upload an iCloud-synced proxy
            if let embeddedMasterHash = await ProxyGenerator.extractEmbeddedProxyMasterHash(
                fromFileURL: master.fileURL,
                isVideo: asset.mediaType == .video
            ) {
                tracker.markAsProxy(
                    assetId: assetId,
                    proxySha256: master.sha256,
                    masterHash: embeddedMasterHash,
                    originalName: master.filename
                )
                removePendingAsset(assetId)
                incrementSkippedDuplicate(estimatedBytes: master.sizeBytes)
                continue
            }

            // Verify against `/api/check` (also detects partial Live Photo pairs missing `.mov`)
            let check: CheckResponse
            do {
                check = try await apiClient.checkHash(master.sha256)
            } catch let apiErr as APIClientError where apiErr.isTransientPauseableStorageError {
                handleTransientStoragePause(error: apiErr)
                break
            } catch {
                // Never surface spurious `-999` (`NSURLErrorCancelled`) errors or fail the asset on cancellation
                if Self.isURLCancelledError(error) {
                    break
                }
                // Network hiccup: leave asset in `pendingAssetIDs` and pause briefly with backoff
                scheduleTransientBackoffRetry(message: error.localizedDescription)
                break
            }

            if check.isProxy == true {
                tracker.markAsProxy(
                    assetId: assetId,
                    proxySha256: master.sha256,
                    masterHash: check.masterHash,
                    originalName: master.filename
                )
                removePendingAsset(assetId)
                incrementSkippedDuplicate(estimatedBytes: master.sizeBytes)
                continue
            }

            let isLivePhoto = asset.mediaSubtypes.contains(.photoLive)
            let serverHasStill = check.exists && check.inTrash != true
            let serverHasPairedMov = !(check.pairedVideoHash ?? "").isEmpty

            if serverHasStill && (!isLivePhoto || serverHasPairedMov) {
                let resolvedHash = check.masterHash ?? master.sha256
                tracker.markUploadedOriginal(assetId: assetId, masterHash: resolvedHash)
                if let pHash = check.pairedVideoHash, !pHash.isEmpty {
                    tracker.recordSyncedAppleFavorite(masterHash: resolvedHash, isFavorite: asset.isFavorite)
                }
                removePendingAsset(assetId)
                incrementSkippedDuplicate(estimatedBytes: master.sizeBytes)
                continue
            }

            // Export Live Photo paired `.mov` atomically BEFORE staging either file
            var pairedVideo: ExportedLivePairedVideo? = nil
            var keepPairedTemp = false
            defer {
                if !keepPairedTemp, let pURL = pairedVideo?.fileURL {
                    try? FileManager.default.removeItem(at: pURL)
                }
            }

            if isLivePhoto && !serverHasPairedMov {
                pairedVideo = await photoService.exportLivePhotoPairedVideoAsync(
                    for: asset,
                    primaryImageURL: master.fileURL
                )
            }

            let needsStillUpload = !serverHasStill
            let needsPairedUpload = (pairedVideo != nil && !serverHasPairedMov)
            // Only mark this staged entry as a Live Photo pair if a paired `.mov` is actually
            // present on the server or being uploaded right now; otherwise treat the still as
            // standalone so `handleVerifiedUploadSuccess` never stalls waiting for a missing `.mov`.
            let hasPairedMotion = isLivePhoto && (needsPairedUpload || serverHasPairedMov)
            let combinedBytes = (needsStillUpload ? master.sizeBytes : 0) + (needsPairedUpload ? (pairedVideo?.sizeBytes ?? 0) : 0)

            // Re-check disk floor & rolling window with exact exported byte sizes
            if !hasEnoughFreeDiskSpace(forIncomingBytes: combinedBytes) {
                lock.lock()
                state.pauseReason = .lowDiskSpace
                state.lastErrorMessage = "Less than 2 GB free on iPhone."
                persistStateLocked()
                lock.unlock()
                await publishStateToMain()
                break
            }

            let canFitWindow: Bool = {
                lock.lock()
                defer { lock.unlock() }
                if state.stagedEntries.isEmpty {
                    // Single huge file (or single Live Photo pair) exception: allow when staging is empty
                    return true
                }
                return (state.currentStagedBytes + combinedBytes) <= windowCapBytes
            }()
            if !canFitWindow {
                // Keep asset at front of `pendingAssetIDs` until active uploads drain space
                break
            }

            // Atomically move files into `PhotoHubNightStaging/` and enqueue onto shared background `URLSession`
            let liveGroupId: String? = hasPairedMotion
                ? (check.liveGroupId ?? pairedVideo?.liveGroupId ?? assetId)
                : nil
            let contentId: String? = hasPairedMotion
                ? (check.contentIdentifier ?? pairedVideo?.contentIdentifier)
                : nil

            // If this is a partial Live Photo heal (still already exists on server), seed primary part as already confirmed
            if hasPairedMotion, serverHasStill, let gid = liveGroupId {
                lock.lock()
                var parts = state.completedLivePartsByGroupId[gid] ?? NightBackupCompletedLiveParts(localIdentifier: assetId)
                parts.primaryHash = (check.masterHash ?? master.sha256).lowercased()
                parts.primarySafeToDelete = (check.safeToDeleteLocal != false)
                state.completedLivePartsByGroupId[gid] = parts
                lock.unlock()
            }

            var newEntries: [NightBackupStagedEntry] = []
            do {
                if needsStillUpload {
                    let stagedStillURL = try moveToNightStaging(
                        from: master.fileURL,
                        sha256: master.sha256,
                        filename: master.filename
                    )
                    keepMasterTemp = true
                    let entry = NightBackupStagedEntry(
                        entryId: UUID().uuidString,
                        localIdentifier: assetId,
                        pairedRole: hasPairedMotion ? "primary" : nil,
                        serverHash: master.sha256.lowercased(),
                        liveGroupId: liveGroupId,
                        contentIdentifier: contentId,
                        filename: master.filename,
                        mimeType: master.mimeType,
                        creationDate: asset.creationDate,
                        isFavorite: asset.isFavorite,
                        gpsLat: asset.location?.coordinate.latitude,
                        gpsLng: asset.location?.coordinate.longitude,
                        stagedFilePath: stagedStillURL.path,
                        byteSize: master.sizeBytes,
                        taskIdentifier: nil,
                        attemptCount: 1,
                        isVideo: asset.mediaType == .video,
                        isLivePhoto: hasPairedMotion
                    )
                    newEntries.append(entry)
                }

                if needsPairedUpload, let paired = pairedVideo {
                    let stagedMovURL = try moveToNightStaging(
                        from: paired.fileURL,
                        sha256: paired.sha256,
                        filename: paired.filename
                    )
                    keepPairedTemp = true
                    let movEntry = NightBackupStagedEntry(
                        entryId: UUID().uuidString,
                        localIdentifier: assetId,
                        pairedRole: "paired_video",
                        serverHash: paired.sha256.lowercased(),
                        liveGroupId: liveGroupId ?? paired.liveGroupId,
                        contentIdentifier: contentId ?? paired.contentIdentifier,
                        filename: paired.filename,
                        mimeType: paired.mimeType,
                        creationDate: asset.creationDate,
                        isFavorite: asset.isFavorite,
                        gpsLat: asset.location?.coordinate.latitude,
                        gpsLng: asset.location?.coordinate.longitude,
                        stagedFilePath: stagedMovURL.path,
                        byteSize: paired.sizeBytes,
                        taskIdentifier: nil,
                        attemptCount: 1,
                        isVideo: true,
                        isLivePhoto: true
                    )
                    newEntries.append(movEntry)
                }
            } catch {
                // Roll back any moved file on staging error
                for e in newEntries {
                    try? FileManager.default.removeItem(at: URL(fileURLWithPath: e.stagedFilePath))
                }
                removePendingAsset(assetId)
                incrementFailed(estimatedBytes: combinedBytes, message: "Staging failed: \(error.localizedDescription)")
                continue
            }

            // Commit staged entries + pop from `pendingAssetIDs`, then submit to shared background URLSession
            lock.lock()
            state.pendingAssetIDs.removeAll { $0 == assetId }
            for i in 0..<newEntries.count {
                let entry = newEntries[i]
                let taskId = submitStagedEntryToSharedSession(
                    entry: entry,
                    authToken: authToken,
                    baseURL: baseURL,
                    scope: scope
                )
                var mutable = entry
                mutable.taskIdentifier = taskId
                state.stagedEntries.append(mutable)
            }
            persistStateLocked()
            lock.unlock()

            await publishStateToMain()
        }

        await checkAndFinalizeIfDrained()
    }

    private func batchPrecheckUpcomingSlice(apiClient: PhotoHubAPIClient) async {
        let sliceIds: [String] = {
            lock.lock()
            defer { lock.unlock() }
            return Array(state.pendingAssetIDs.prefix(64))
        }()
        guard !sliceIds.isEmpty else { return }

        var hashToAsset: [(assetId: String, hash: String, isLive: Bool, estBytes: Int64)] = []
        let assets = PHAsset.fetchAssets(withLocalIdentifiers: sliceIds, options: nil)
        assets.enumerateObjects { asset, _, _ in
            guard asset.mediaType == .image else { return }
            let est = PhotoLibraryService.estimateBytes(for: asset)
            guard est > 0, est <= 16 * 1024 * 1024 else { return }
            let sha: String? = autoreleasepool {
                guard let data = PhotoLibraryService.readLocalImageDataIfCached(
                    for: asset,
                    maxBytes: 16 * 1024 * 1024
                ) else { return nil }
                return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
            }
            if let sha {
                hashToAsset.append((asset.localIdentifier, sha, asset.mediaSubtypes.contains(.photoLive), est))
            }
        }
        guard !hashToAsset.isEmpty else { return }

        guard let responses = try? await apiClient.checkHashesBatch(hashToAsset.map { $0.hash }) else {
            return
        }

        let tracker = LocalProxyTracker.shared
        var skippedIds = Set<String>()
        var skippedBytes: Int64 = 0
        for item in hashToAsset {
            guard let resp = responses[item.hash], resp.exists, resp.inTrash != true else { continue }
            if item.isLive && (resp.pairedVideoHash ?? "").isEmpty {
                // Incomplete Live Photo pair — keep in queue so feeder uploads the missing `.mov`
                continue
            }
            tracker.markUploadedOriginal(assetId: item.assetId, masterHash: resp.masterHash ?? item.hash)
            skippedIds.insert(item.assetId)
            skippedBytes += item.estBytes
        }

        guard !skippedIds.isEmpty else { return }
        lock.lock()
        state.pendingAssetIDs.removeAll { skippedIds.contains($0) }
        state.skippedDuplicateCount += skippedIds.count
        state.bytesRemainingEstimate = max(0, state.bytesRemainingEstimate - skippedBytes)
        persistStateLocked()
        lock.unlock()
        updateContinuedTaskProgressLockedOrUnlocked()
        await publishStateToMain()
    }

    private func moveToNightStaging(from sourceURL: URL, sha256: String, filename: String) throws -> URL {
        let fm = FileManager.default
        let dir = Self.nightStagingDirectory
        let ext = URL(fileURLWithPath: filename).pathExtension
        let safeExt = ext.isEmpty ? sourceURL.pathExtension : ext
        let suffix = safeExt.isEmpty ? "" : ".\(safeExt)"
        var dest = dir.appendingPathComponent("\(sha256.prefix(16))_\(UUID().uuidString.prefix(8))\(suffix)")
        try? fm.removeItem(at: dest)
        try fm.moveItem(at: sourceURL, to: dest)
        Self.applyStagingProtectionAttributes(to: &dest)
        return dest
    }

    private func buildUploadRequest(
        entry: NightBackupStagedEntry,
        authToken: String,
        baseURL: URL,
        scope: NightBackupScope
    ) -> URLRequest {
        let uploadURL = baseURL.appendingPathComponent("api/upload")
        var request = URLRequest(url: uploadURL)
        request.httpMethod = "POST"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.allowsCellularAccess = !scope.wifiOnly
        request.allowsExpensiveNetworkAccess = !scope.wifiOnly
        request.setValue("Bearer \(authToken)", forHTTPHeaderField: "Authorization")
        request.setValue(entry.mimeType, forHTTPHeaderField: "Content-Type")
        request.setValue(
            entry.filename.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? entry.filename,
            forHTTPHeaderField: "X-File-Name"
        )
        request.setValue(entry.serverHash, forHTTPHeaderField: "X-File-Sha256")
        request.setValue("strict", forHTTPHeaderField: "X-Verify-Checksum")
        if let creationDate = entry.creationDate {
            request.setValue(isoFormatter.string(from: creationDate), forHTTPHeaderField: "X-Photo-Date")
            let utcFmt = ISO8601DateFormatter()
            utcFmt.timeZone = TimeZone(secondsFromGMT: 0)
            utcFmt.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            request.setValue(utcFmt.string(from: creationDate), forHTTPHeaderField: "X-Photo-Created-At")
        }
        if entry.isFavorite {
            request.setValue("1", forHTTPHeaderField: "X-Photo-Favorite")
        }
        if let gpsLat = entry.gpsLat, let gpsLng = entry.gpsLng {
            request.setValue(String(gpsLat), forHTTPHeaderField: "X-GPS-Lat")
            request.setValue(String(gpsLng), forHTTPHeaderField: "X-GPS-Lng")
        }
        if let liveGroupId = entry.liveGroupId, !liveGroupId.isEmpty {
            request.setValue(liveGroupId, forHTTPHeaderField: "X-Live-Group-Id")
            request.setValue(entry.pairedRole ?? "primary", forHTTPHeaderField: "X-Asset-Role")
        }
        if let contentId = entry.contentIdentifier, !contentId.isEmpty {
            request.setValue(contentId, forHTTPHeaderField: "X-Content-Identifier")
        }
        return request
    }

    private func submitStagedEntryToSharedSession(
        entry: NightBackupStagedEntry,
        authToken: String,
        baseURL: URL,
        scope: NightBackupScope
    ) -> Int {
        let req = buildUploadRequest(entry: entry, authToken: authToken, baseURL: baseURL, scope: scope)
        let stagedURL = URL(fileURLWithPath: entry.stagedFilePath)
        return BackgroundUploadTransport.shared.submitNightBackupUploadTask(
            request: req,
            stagedURL: stagedURL,
            entryId: entry.entryId,
            batterySaverDiscretionary: scope.batterySaverDiscretionary
        )
    }

    /// Re-submits any staged entries whose `taskIdentifier == nil` (e.g. kept intact across a `503`/`507` pause)
    /// without re-exporting from PhotoKit.
    private func resubmitPausedStagedEntriesIfNeeded() async {
        let (authToken, baseURL) = await MainActor.run { () -> (String, URL?) in
            let s = AppSettings()
            return (s.authToken.trimmingCharacters(in: .whitespacesAndNewlines), s.normalizedBaseURL)
        }
        guard !authToken.isEmpty, let baseURL else { return }

        lock.lock()
        guard state.isActive, !shouldStopStagingNewFiles, state.pauseReason == nil else {
            lock.unlock()
            return
        }
        let scope = state.targetScope
        var indicesToRemove: [Int] = []
        for idx in 0..<state.stagedEntries.count {
            let entry = state.stagedEntries[idx]
            guard entry.taskIdentifier == nil else { continue }
            guard FileManager.default.fileExists(atPath: entry.stagedFilePath) else {
                // Missing staged file — re-queue localIdentifier so it exports cleanly
                if !state.pendingAssetIDs.contains(entry.localIdentifier) {
                    state.pendingAssetIDs.insert(entry.localIdentifier, at: 0)
                }
                indicesToRemove.append(idx)
                continue
            }
            let newTaskId = submitStagedEntryToSharedSession(
                entry: entry,
                authToken: authToken,
                baseURL: baseURL,
                scope: scope
            )
            state.stagedEntries[idx].taskIdentifier = newTaskId
            state.stagedEntries[idx].attemptCount += 1
        }
        for idx in indicesToRemove.reversed() {
            state.stagedEntries.remove(at: idx)
        }
        persistStateLocked()
        lock.unlock()

        await publishStateToMain()
    }

    // MARK: - Shared Background URLSession Delegate Callbacks

    func handleBackgroundUploadData(entryId: String, data: Data) {
        lock.lock()
        var existing = responseDataByEntryId[entryId] ?? Data()
        existing.append(data)
        responseDataByEntryId[entryId] = existing
        lock.unlock()
    }

    func handleBackgroundUploadProgress(entryId: String, totalBytesSent: Int64) {
        lock.lock()
        inFlightBytesByEntryId[entryId] = max(0, totalBytesSent)
        lock.unlock()
    }

    private static func isURLCancelledError(_ error: Error) -> Bool {
        if error is CancellationError { return true }
        let nsErr = error as NSError
        return nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled
    }

    private static func backgroundCancelReason(from error: Error) -> Int? {
        let nsErr = error as NSError
        guard nsErr.domain == NSURLErrorDomain, nsErr.code == NSURLErrorCancelled else { return nil }
        return nsErr.userInfo[NSURLErrorBackgroundTaskCancelledReasonKey] as? Int
    }

    func handleBackgroundUploadCompleted(
        entryId: String,
        response: URLResponse?,
        error: Error?
    ) {
        lock.lock()
        let respData = responseDataByEntryId.removeValue(forKey: entryId)
        inFlightBytesByEntryId.removeValue(forKey: entryId)
        guard let idx = state.stagedEntries.firstIndex(where: { $0.entryId == entryId }) else {
            lock.unlock()
            return
        }
        let entry = state.stagedEntries[idx]
        let sessionIsActive = state.isActive
        let currentPauseReason = state.pauseReason
        let scope = state.targetScope
        lock.unlock()

        let stagedURL = URL(fileURLWithPath: entry.stagedFilePath)
        let http = response as? HTTPURLResponse
        let statusCode = http?.statusCode ?? 0

        // 0. Handle NSURLErrorCancelled (-999) cleanly: NEVER increment failedCount, NEVER delete staged files
        //    (unless user explicitly tapped Cancel & Clean Staging, which already cleared stagedEntries),
        //    and NEVER show raw "NSURLErrorDomain error -999" in red.
        if let error, Self.isURLCancelledError(error) {
            let cancelReason = Self.backgroundCancelReason(from: error)
            NSLog("[NightBackup] Task cancelled (-999) for %@ (bgReason=%@, active=%d)", entry.filename, cancelReason.map(String.init) ?? "none", sessionIsActive ? 1 : 0)

            guard sessionIsActive, currentPauseReason != .userPaused else {
                // Cancelled due to Pause or Cancel: leave staged file intact if paused, clear red error
                lock.lock()
                if let curIdx = state.stagedEntries.firstIndex(where: { $0.entryId == entryId }) {
                    state.stagedEntries[curIdx].taskIdentifier = nil
                }
                state.lastErrorMessage = nil
                persistStateLocked()
                lock.unlock()
                Task { await self.publishStateToMain() }
                return
            }

            // Requeue entry cleanly without burning retry attempts or deleting staged file
            lock.lock()
            if let curIdx = state.stagedEntries.firstIndex(where: { $0.entryId == entryId }) {
                state.stagedEntries[curIdx].taskIdentifier = nil
                state.stagedEntries[curIdx].attemptCount = max(0, state.stagedEntries[curIdx].attemptCount - 1)
            }
            if let reasonCode = cancelReason {
                switch reasonCode {
                case NSURLErrorCancelledReasonUserForceQuitApplication: // 0: app force-quit
                    state.pauseReason = .expiredWaitingResume
                    state.lastErrorMessage = nil
                case NSURLErrorCancelledReasonBackgroundUpdatesDisabled: // 1: Background App Refresh disabled
                    state.pauseReason = .expiredWaitingResume
                    state.lastErrorMessage = "Upload paused — turn on Background App Refresh in Settings → General, then tap Resume. [NSURLErrorDomain -999 reason=1]"
                case NSURLErrorCancelledReasonInsufficientSystemResources: // 2: low system resources
                    state.pauseReason = .expiredWaitingResume
                    state.lastErrorMessage = "Upload paused by iOS to save system resources — resuming automatically. [NSURLErrorDomain -999 reason=2]"
                default:
                    state.pauseReason = .expiredWaitingResume
                    state.lastErrorMessage = "Upload paused — tap Resume to continue. [NSURLErrorDomain -999 reason=\(reasonCode)]"
                }
            } else {
                // Routine cancellation (duplicate skip, handover, view dismissal, network switch): silent requeue
                state.lastErrorMessage = nil
            }
            persistStateLocked()
            lock.unlock()

            if cancelReason != nil {
                scheduleProcessingWake(scope: scope, earliestSeconds: 5 * 60)
                Task { await self.publishStateToMain() }
            } else {
                Task {
                    await self.publishStateToMain()
                    await self.resubmitPausedStagedEntriesIfNeeded()
                    await self.refillRollingWindowIfNeeded()
                }
            }
            return
        }

        // 1. Check 503 HOME_NODE_OFFLINE / 507 STAGING_BUFFER_FULL -> keep staged file intact, pause with backoff
        if statusCode == 503 || statusCode == 507 {
            let pauseMsg = (statusCode == 503)
                ? "HTTP 503 HOME_NODE_OFFLINE"
                : "HTTP 507 STAGING_BUFFER_FULL"
            lock.lock()
            if let curIdx = state.stagedEntries.firstIndex(where: { $0.entryId == entryId }) {
                state.stagedEntries[curIdx].taskIdentifier = nil
            }
            state.pauseReason = (statusCode == 503) ? .offlineHomeNode : .bufferFull
            state.lastErrorMessage = pauseMsg
            persistStateLocked()
            lock.unlock()

            scheduleTransientBackoffRetry(message: pauseMsg)
            Task { await self.publishStateToMain() }
            return
        }

        // 2. Check 200/201 verified success
        if error == nil,
           (200...299).contains(statusCode),
           let respData,
           let confirm = try? JSONDecoder().decode(UploadConfirmResponse.self, from: respData) {
            let confirmedHash = (confirm.serverSha256 ?? confirm.hash)?.lowercased()
            let verified = (confirm.checksumVerified == true) || (confirm.canDelete == true) || confirm.success
            if confirm.success, verified, confirmedHash == entry.serverHash.lowercased() {
                handleVerifiedUploadSuccess(entry: entry, stagedURL: stagedURL, confirm: confirm)
                return
            }
        }

        // 3. Non-retryable 4xx -> delete staged file immediately so dead files never clog the 750 MB cap
        if (400...499).contains(statusCode) && statusCode != 408 && statusCode != 429 {
            try? FileManager.default.removeItem(at: stagedURL)
            let serverMsg = respData.flatMap { String(data: $0, encoding: .utf8) } ?? "HTTP \(statusCode)"
            lock.lock()
            state.stagedEntries.removeAll { $0.entryId == entryId }
            state.failedCount += 1
            state.bytesRemainingEstimate = max(0, state.bytesRemainingEstimate - entry.byteSize)
            state.lastErrorMessage = "Failed \(entry.filename): \(serverMsg)"
            persistStateLocked()
            lock.unlock()

            updateContinuedTaskProgressLockedOrUnlocked()
            Task {
                await self.publishStateToMain()
                await self.refillRollingWindowIfNeeded()
            }
            return
        }

        // 4. Transient network / 5xx error -> keep staged file up to 4 attempts, otherwise fail & delete
        if entry.attemptCount < 4 && FileManager.default.fileExists(atPath: stagedURL.path) {
            lock.lock()
            if let curIdx = state.stagedEntries.firstIndex(where: { $0.entryId == entryId }) {
                state.stagedEntries[curIdx].taskIdentifier = nil
            }
            state.lastErrorMessage = error?.localizedDescription ?? "HTTP \(statusCode) — retrying"
            persistStateLocked()
            lock.unlock()
            scheduleTransientBackoffRetry(message: error?.localizedDescription ?? "HTTP \(statusCode)")
            Task { await self.publishStateToMain() }
        } else {
            try? FileManager.default.removeItem(at: stagedURL)
            lock.lock()
            state.stagedEntries.removeAll { $0.entryId == entryId }
            state.failedCount += 1
            state.bytesRemainingEstimate = max(0, state.bytesRemainingEstimate - entry.byteSize)
            state.lastErrorMessage = "Failed \(entry.filename) after retries."
            persistStateLocked()
            lock.unlock()

            updateContinuedTaskProgressLockedOrUnlocked()
            Task {
                await self.publishStateToMain()
                await self.refillRollingWindowIfNeeded()
            }
        }
    }

    private func handleVerifiedUploadSuccess(
        entry: NightBackupStagedEntry,
        stagedURL: URL,
        confirm: UploadConfirmResponse
    ) {
        // Immediately delete the staged file so disk stays bounded!
        try? FileManager.default.removeItem(at: stagedURL)

        let safeToDelete = (confirm.canDelete == true) && (confirm.safeToDeleteLocal != false)
        let tracker = LocalProxyTracker.shared
        var countAsCompletedAsset = true

        lock.lock()
        consecutiveTransientBackoffCount = 0
        state.lastErrorMessage = nil
        state.stagedEntries.removeAll { $0.entryId == entry.entryId }
        state.bytesUploaded += max(0, entry.byteSize)
        state.bytesRemainingEstimate = max(0, state.bytesRemainingEstimate - max(0, entry.byteSize))

        if entry.isLivePhoto, let gid = entry.liveGroupId, !gid.isEmpty {
            var parts = state.completedLivePartsByGroupId[gid] ?? NightBackupCompletedLiveParts(localIdentifier: entry.localIdentifier)
            if entry.pairedRole == "paired_video" {
                parts.pairedVideoHash = entry.serverHash
                parts.pairedSafeToDelete = safeToDelete
            } else {
                parts.primaryHash = entry.serverHash
                parts.primarySafeToDelete = safeToDelete
            }
            state.completedLivePartsByGroupId[gid] = parts

            // Only count the Live Photo asset completed & mark `.backedUpOriginal` once BOTH still + `.mov` are confirmed!
            if let primaryHash = parts.primaryHash, let pairedHash = parts.pairedVideoHash {
                state.completedLivePartsByGroupId.removeValue(forKey: gid)
                state.completedCount += 1
                tracker.markUploadedOriginal(assetId: entry.localIdentifier, masterHash: primaryHash)
                if parts.primarySafeToDelete && parts.pairedSafeToDelete {
                    tracker.markMasterHandledForPhotos(primaryHash)
                }
                tracker.recordSyncedAppleFavorite(masterHash: primaryHash, isFavorite: entry.isFavorite)
                _ = pairedHash
            } else {
                countAsCompletedAsset = false
            }
        } else {
            state.completedCount += 1
            tracker.markUploadedOriginal(assetId: entry.localIdentifier, masterHash: entry.serverHash)
            if safeToDelete {
                tracker.markMasterHandledForPhotos(entry.serverHash)
            }
            tracker.recordSyncedAppleFavorite(masterHash: entry.serverHash, isFavorite: entry.isFavorite)
        }
        persistStateLocked()
        lock.unlock()

        // Ingest standalone or primary still into Cloud gallery cache so Cloud tab updates immediately
        if entry.pairedRole != "paired_video" {
            let nowISO = isoFormatter.string(from: Date())
            let ymd = DateFormatter()
            ymd.locale = Locale(identifier: "en_US_POSIX")
            ymd.timeZone = TimeZone.current
            ymd.dateFormat = "yyyy-MM-dd"
            let dayStr = entry.creationDate.map { ymd.string(from: $0) } ?? ""
            let takenISO = entry.creationDate.map { isoFormatter.string(from: $0) }
            Task { @MainActor in
                let s = AppSettings()
                LocalProxySyncManager.shared.ingestConfirmedUpload(
                    photo: ServerPhoto(
                        hash: entry.serverHash,
                        originalName: entry.filename,
                        size: entry.byteSize,
                        photoDate: dayStr,
                        takenAt: takenISO,
                        uploadedAt: nowISO,
                        savedPath: confirm.savedPath ?? entry.filename,
                        hasProxy: false,
                        hasPreview: false,
                        proxyHash: nil,
                        proxySize: nil,
                        hasVideoProxy: false,
                        videoProxySize: nil,
                        keepOriginalOnDevice: true,
                        isFavorite: entry.isFavorite,
                        gpsLat: entry.gpsLat,
                        gpsLng: entry.gpsLng,
                        isLivePhoto: entry.isLivePhoto
                    ),
                    settings: s,
                    baseURL: s.normalizedBaseURL,
                    apiKey: s.apiKey
                )
            }
        }

        if countAsCompletedAsset {
            updateContinuedTaskProgressLockedOrUnlocked()
        }

        Task {
            await self.publishStateToMain()
            await self.refillRollingWindowIfNeeded()
        }
    }

    func handleBackgroundSessionDidFinishEvents() {
        Task.detached(priority: .utility) { [weak self] in
            guard let self else { return }
            await self.refillRollingWindowIfNeeded()
            await self.checkAndFinalizeIfDrained()
        }
    }

    // MARK: - Backoff, Reconciliation, Finalization & Cleanup

    private func handleTransientStoragePause(error: APIClientError) {
        let is503: Bool = {
            if case .homeNodeOffline = error { return true }
            if case .httpError(503, _) = error { return true }
            return false
        }()
        lock.lock()
        state.pauseReason = is503 ? .offlineHomeNode : .bufferFull
        state.lastErrorMessage = error.localizedDescription
        persistStateLocked()
        lock.unlock()
        scheduleTransientBackoffRetry(message: error.localizedDescription)
        Task { await self.publishStateToMain() }
    }

    private func scheduleTransientBackoffRetry(message: String) {
        lock.lock()
        cancelRetryBackoffLocked()
        consecutiveTransientBackoffCount += 1
        let attempt = consecutiveTransientBackoffCount
        let delaySeconds = min(300.0, 15.0 * pow(2.0, Double(max(0, attempt - 1))))
        let scope = state.targetScope
        let item = DispatchWorkItem { [weak self] in
            guard let self else { return }
            Task.detached(priority: .utility) {
                self.lock.lock()
                guard self.state.isActive, self.state.pauseReason != .userPaused else {
                    self.lock.unlock()
                    return
                }
                if self.state.pauseReason == .offlineHomeNode || self.state.pauseReason == .bufferFull {
                    self.state.pauseReason = nil
                    self.persistStateLocked()
                }
                self.lock.unlock()
                await self.resubmitPausedStagedEntriesIfNeeded()
                await self.refillRollingWindowIfNeeded()
            }
        }
        retryBackoffWorkItem = item
        lock.unlock()

        // Also schedule BGProcessingTask wake in case app suspends before the timer fires
        scheduleProcessingWake(scope: scope, earliestSeconds: max(300, delaySeconds))
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + delaySeconds, execute: item)
    }

    private func cancelRetryBackoffLocked() {
        retryBackoffWorkItem?.cancel()
        retryBackoffWorkItem = nil
    }

    private func removePendingAsset(_ assetId: String) {
        lock.lock()
        state.pendingAssetIDs.removeAll { $0 == assetId }
        persistStateLocked()
        lock.unlock()
    }

    private func incrementSkippedDuplicate(estimatedBytes: Int64) {
        lock.lock()
        state.skippedDuplicateCount += 1
        state.bytesRemainingEstimate = max(0, state.bytesRemainingEstimate - max(0, estimatedBytes))
        persistStateLocked()
        lock.unlock()
        updateContinuedTaskProgressLockedOrUnlocked()
    }

    private func incrementFailed(estimatedBytes: Int64, message: String) {
        lock.lock()
        state.failedCount += 1
        state.bytesRemainingEstimate = max(0, state.bytesRemainingEstimate - max(0, estimatedBytes))
        state.lastErrorMessage = message
        persistStateLocked()
        lock.unlock()
        updateContinuedTaskProgressLockedOrUnlocked()
    }

    private func checkAndFinalizeIfDrained() async {
        let shouldFinalize: (done: Bool, allSucceeded: Bool) = {
            lock.lock()
            defer { lock.unlock() }
            guard state.isActive, !state.hasRemainingWork else {
                return (false, false)
            }
            state.isActive = false
            state.sessionFinishedAt = Date()
            state.pauseReason = nil
            state.bytesRemainingEstimate = 0
            persistStateLocked()
            return (true, state.failedCount == 0)
        }()

        guard shouldFinalize.done else { return }

        await sweepOrphanedNightStagingFiles(minAgeSeconds: 0)
        StorageCleanupService.shared.runOrphanSweepIfNeeded(force: true)

        #if compiler(>=6.2)
        if #available(iOS 26.0, *) {
            finishActiveContinuedTask(success: shouldFinalize.allSucceeded)
        }
        #endif
        finishActiveProcessingTask(success: shouldFinalize.allSucceeded)
        endForegroundBackgroundTask()

        await MainActor.run {
            activeEngine = .idle
            statusBanner = nil
        }
        await publishStateToMain()
    }

    private func reconcileStagedEntriesWithLiveSession() async {
        let liveNightEntryIds = await BackgroundUploadTransport.shared.liveNightBackupEntryIds()
        lock.lock()
        var changed = false
        for i in 0..<state.stagedEntries.count {
            let entry = state.stagedEntries[i]
            if entry.taskIdentifier != nil && !liveNightEntryIds.contains(entry.entryId) {
                state.stagedEntries[i].taskIdentifier = nil
                changed = true
            }
        }
        if changed {
            persistStateLocked()
        }
        lock.unlock()
    }

    /// Sweeps any unreferenced files in `PhotoHubNightStaging/` older than `minAgeSeconds`,
    /// strictly preserving files referenced by `state.stagedEntries` or live `backgroundSession` tasks.
    func sweepOrphanedNightStagingFiles(minAgeSeconds: TimeInterval) async {
        let liveSessionPaths = await BackgroundUploadTransport.shared.protectedStagingFilePaths()
        let protectedNightPaths = protectedStagingFilePaths().union(liveSessionPaths)
        let fm = FileManager.default
        let dir = Self.nightStagingDirectory
        guard let items = try? fm.contentsOfDirectory(
            at: dir,
            includingPropertiesForKeys: [.isRegularFileKey, .contentModificationDateKey],
            options: [.skipsHiddenFiles]
        ) else { return }

        let cutoff = Date().addingTimeInterval(-max(0, minAgeSeconds))
        for item in items {
            let stdPath = item.standardizedFileURL.path
            if protectedNightPaths.contains(stdPath) { continue }
            let mtime = (try? item.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            if minAgeSeconds <= 0 || mtime < cutoff {
                try? fm.removeItem(at: item)
            }
        }
    }

    private func publishStateToMain() async {
        let snapshot: NightBackupCheckpoint = {
            lock.lock()
            defer { lock.unlock() }
            return state
        }()
        let diskBytes = Self.computeStagingDirectoryBytes()
        await MainActor.run {
            self.checkpoint = snapshot
            self.currentStagingDiskBytes = diskBytes
        }
    }
}
