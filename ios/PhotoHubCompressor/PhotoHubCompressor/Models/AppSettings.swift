import Foundation
import SwiftUI

enum BackupStorageMode: String, CaseIterable, Identifiable, Sendable {
    case optimizeStorage = "optimize_storage"
    case backupOnly = "backup_only"

    var id: String { rawValue }

    var title: String {
        switch self {
        case .optimizeStorage: return "Free Up Phone Space"
        case .backupOnly: return "Backup Only"
        }
    }

    var shortTitle: String {
        switch self {
        case .optimizeStorage: return "Free Up Space"
        case .backupOnly: return "Backup Only"
        }
    }

    var subtitle: String {
        switch self {
        case .optimizeStorage:
            return "Saves a tiny compressed proxy to Apple Photos so originals can be deleted to free space."
        case .backupOnly:
            return "Backs up originals to your server and keeps them untouched in Apple Photos."
        }
    }
}

enum UploadMode: String, CaseIterable, Identifiable {
    case directVPS = "direct_vps"
    case s3Presigned = "s3_presigned"

    var id: String { rawValue }

    var displayName: String {
        switch self {
        case .directVPS: return "Direct"
        case .s3Presigned: return "S3"
        }
    }
}

enum ProxyFormat: String, CaseIterable, Identifiable {
    case heic = "heic"
    case jpeg = "jpeg"

    var id: String { rawValue }

    var displayName: String {
        switch self {
        case .heic: return "HEIC"
        case .jpeg: return "JPEG"
        }
    }
}

enum ProxyResolutionPreset: Int, CaseIterable, Identifiable {
    case autoSmart = 0
    case p480 = 854
    case p720 = 1280
    case p1080 = 1920
    case p1440 = 2560

    var id: Int { rawValue }

    var title: String {
        switch self {
        case .autoSmart: return "Auto"
        case .p480: return "480p"
        case .p720: return "720p"
        case .p1080: return "1080p"
        case .p1440: return "1440p"
        }
    }

    var resolutionHint: String {
        switch self {
        case .autoSmart: return "Auto · 720p"
        case .p480: return "480p · 854 px"
        case .p720: return "720p · 1280 px"
        case .p1080: return "1080p · 1920 px"
        case .p1440: return "1440p · 2560 px"
        }
    }

    static func fromStoredPixels(_ px: Int) -> ProxyResolutionPreset {
        if px <= 0 { return .autoSmart }
        if px <= 960 { return .p480 }
        if px <= 1440 { return .p720 }
        if px <= 2100 { return .p1080 }
        return .p1440
    }
}

enum ProxyDetailPreset: String, CaseIterable, Identifiable {
    case compact = "compact"
    case balanced = "balanced"
    case highDetail = "high"

    var id: String { rawValue }

    var title: String {
        switch self {
        case .compact: return "Smallest"
        case .balanced: return "Balance"
        case .highDetail: return "High"
        }
    }

    var qualityValue: Double {
        switch self {
        case .compact: return 0.50
        case .balanced: return 0.68
        case .highDetail: return 0.85
        }
    }

    static func fromStoredQuality(_ q: Double) -> ProxyDetailPreset {
        if q < 0.59 { return .compact }
        if q <= 0.77 { return .balanced }
        return .highDetail
    }
}

struct ServerStorageInfo: Codable, Equatable, Sendable {
    let usedBytes: Int64
    let mastersBytes: Int64?
    let proxiesBytes: Int64?
    let itemCount: Int?
    let quotaBytes: Int64?
    let remainingBytes: Int64?
    let diskTotalBytes: Int64?
    let diskFreeBytes: Int64?
    let proxiedItemCount: Int?
    let proxiedOriginalsBytes: Int64?
    let proxiedBytes: Int64?
    let spaceSavedBytes: Int64?
    let estimatedSpaceSavedBytes: Int64?

    var authoritativeSpaceSavedBytes: Int64? {
        spaceSavedBytes ?? estimatedSpaceSavedBytes
    }

    init(
        usedBytes: Int64,
        mastersBytes: Int64?,
        proxiesBytes: Int64?,
        itemCount: Int?,
        quotaBytes: Int64?,
        remainingBytes: Int64?,
        diskTotalBytes: Int64?,
        diskFreeBytes: Int64?,
        proxiedItemCount: Int? = nil,
        proxiedOriginalsBytes: Int64? = nil,
        proxiedBytes: Int64? = nil,
        spaceSavedBytes: Int64? = nil,
        estimatedSpaceSavedBytes: Int64? = nil
    ) {
        self.usedBytes = usedBytes
        self.mastersBytes = mastersBytes
        self.proxiesBytes = proxiesBytes
        self.itemCount = itemCount
        self.quotaBytes = quotaBytes
        self.remainingBytes = remainingBytes
        self.diskTotalBytes = diskTotalBytes
        self.diskFreeBytes = diskFreeBytes
        self.proxiedItemCount = proxiedItemCount
        self.proxiedOriginalsBytes = proxiedOriginalsBytes
        self.proxiedBytes = proxiedBytes
        self.spaceSavedBytes = spaceSavedBytes
        self.estimatedSpaceSavedBytes = estimatedSpaceSavedBytes
    }

    var effectiveLimitBytes: Int64? {
        if let quotaBytes, quotaBytes > 0 { return quotaBytes }
        if let diskTotalBytes, diskTotalBytes > 0 { return diskTotalBytes }
        return nil
    }

    var isFixedQuota: Bool {
        (quotaBytes ?? 0) > 0
    }

    var usageFraction: Double {
        guard let limit = effectiveLimitBytes, limit > 0 else { return 0 }
        return min(1.0, max(0.0, Double(usedBytes) / Double(limit)))
    }
}

final class AppSettings: ObservableObject {
    private enum SessionKeys {
        static let authToken = "sessionToken"
        static let assignedServerURL = "assignedServerURL"
        static let assignedNodeId = "assignedNodeId"
        static let userEmail = "userEmail"
        static let userName = "userName"
        static let userFolder = "userFolder"
        static let all = [authToken, assignedServerURL, assignedNodeId, userEmail, userName, userFolder]
    }

    // Build-time server gateway & TLS pins configured in project.yml / Info.plist / CI variables
    static let buildGatewayURLString: String = {
        let raw = (Bundle.main.object(forInfoDictionaryKey: "PhotoHubGatewayURL") as? String ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        return raw
    }()

    static let buildPinnedCertHashes: [String] = {
        let raw = Bundle.main.object(forInfoDictionaryKey: "PhotoHubPinnedCertSHA256") as? [String] ?? []
        return raw
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }()

    @AppStorage("backupStorageMode") var backupStorageModeRaw: String = BackupStorageMode.optimizeStorage.rawValue
    @AppStorage("hasCompletedOnboarding") var hasCompletedOnboarding: Bool = false
    @AppStorage("serverS3Enabled") var serverS3Enabled: Bool = false
    @AppStorage("userPlan") var userPlan: String = "free"
    @AppStorage("proxyFormat") var proxyFormatRaw: String = ProxyFormat.heic.rawValue
    @AppStorage("proxyMaxPixelSize") var proxyMaxPixelSize: Int = 0 // 0 = Auto for all resolutions
    @AppStorage("proxyQuality") var proxyQuality: Double = 0.72
    @AppStorage("keepLocalProxyInPhotos") var keepLocalProxyInPhotos: Bool = true
    @AppStorage("nightlyAutoBackupEnabled") var nightlyAutoBackupEnabled: Bool = true
    @AppStorage("wifiOnlyBackup") var wifiOnlyBackup: Bool = false
    @AppStorage("notifyWhenBackgroundUploadFinishes") var notifyWhenBackgroundUploadFinishes: Bool = true
    @AppStorage("candidateSortMode") var candidateSortModeRaw: String = CandidateSortMode.largestVideosFirst.rawValue
    @AppStorage("cachedServerProxiedCount") var cachedServerProxiedCount: Int = 0

    private static let cachedServerSpaceSavedKey = "cachedServerSpaceSavedBytes"
    private static let gatewayOverrideKey = "photohub_gateway_url_override"

    static let defaultGatewayHost: String? = {
        normalizeURL(buildGatewayURLString, defaultScheme: "https")?.host?.lowercased()
    }()

    @Published private(set) var customGatewayURLString: String

    @Published var cachedServerSpaceSavedBytes: Int64 {
        didSet {
            UserDefaults.standard.set(
                NSNumber(value: cachedServerSpaceSavedBytes),
                forKey: Self.cachedServerSpaceSavedKey
            )
        }
    }

    @Published private(set) var authToken: String
    @Published private(set) var assignedServerURLString: String
    @Published private(set) var assignedNodeId: String
    @Published private(set) var userEmail: String
    @Published private(set) var userName: String
    @Published private(set) var userFolder: String
    @Published var serverStorage: ServerStorageInfo?

    init() {
        self.customGatewayURLString = (UserDefaults.standard.string(forKey: Self.gatewayOverrideKey) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        self.cachedServerSpaceSavedBytes = max(
            0,
            (UserDefaults.standard.object(forKey: Self.cachedServerSpaceSavedKey) as? NSNumber)?.int64Value ?? 0
        )
        self.authToken = KeychainStore.get(SessionKeys.authToken) ?? ""
        self.assignedServerURLString = KeychainStore.get(SessionKeys.assignedServerURL) ?? ""
        self.assignedNodeId = KeychainStore.get(SessionKeys.assignedNodeId) ?? "primary"
        self.userEmail = KeychainStore.get(SessionKeys.userEmail) ?? ""
        self.userName = KeychainStore.get(SessionKeys.userName) ?? ""
        self.userFolder = KeychainStore.get(SessionKeys.userFolder) ?? ""
    }

    var isSignedIn: Bool {
        !authToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var backupStorageMode: BackupStorageMode {
        get { BackupStorageMode(rawValue: backupStorageModeRaw) ?? .optimizeStorage }
        set { backupStorageModeRaw = newValue.rawValue }
    }

    var isBackupOnlyMode: Bool {
        backupStorageMode == .backupOnly
    }

    @MainActor
    func applyBackupStorageMode(_ mode: BackupStorageMode) {
        backupStorageMode = mode
        keepLocalProxyInPhotos = (mode == .optimizeStorage)
        if mode == .backupOnly {
            BackgroundBackupManager.shared.clearAllStagedItems()
        }
    }

    @MainActor
    func completeOnboarding(with mode: BackupStorageMode) {
        applyBackupStorageMode(mode)
        hasCompletedOnboarding = true
    }

    var uploadMode: UploadMode {
        serverS3Enabled ? .s3Presigned : .directVPS
    }

    var effectiveSpaceSavedBytes: Int64 {
        if let serverBytes = serverStorage?.authoritativeSpaceSavedBytes {
            return max(0, serverBytes)
        }
        return max(0, cachedServerSpaceSavedBytes)
    }

    @MainActor
    func applyServerStorage(_ storage: ServerStorageInfo) {
        serverStorage = storage
        if let saved = storage.authoritativeSpaceSavedBytes {
            cachedServerSpaceSavedBytes = max(0, saved)
        }
        if let count = storage.proxiedItemCount {
            cachedServerProxiedCount = max(0, count)
        }
    }

    @MainActor
    func addIncrementalSpaceSavedBytes(_ deltaBytes: Int64) {
        guard deltaBytes > 0 else { return }
        cachedServerSpaceSavedBytes = max(0, cachedServerSpaceSavedBytes) + deltaBytes
        cachedServerProxiedCount = max(0, cachedServerProxiedCount) + 1
    }

    @MainActor
    func applyServerCapabilities(storage: ServerStorageInfo?, s3Enabled: Bool?, plan: String? = nil) {
        if let storage {
            applyServerStorage(storage)
        }
        if let s3Enabled {
            serverS3Enabled = s3Enabled
        }
        if let plan, !plan.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            userPlan = plan.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        }
    }

    var planDisplayName: String {
        switch userPlan.lowercased() {
        case "plus": return "Plus"
        case "pro": return "Pro"
        case "ultra": return "Ultra"
        case "payg": return "Pay-As-You-Go"
        case "custom", "unlimited": return "Custom"
        default: return "Free"
        }
    }

    var proxyFormat: ProxyFormat {
        get { ProxyFormat(rawValue: proxyFormatRaw) ?? .heic }
        set { proxyFormatRaw = newValue.rawValue }
    }

    var candidateSortMode: CandidateSortMode {
        get { CandidateSortMode(rawValue: candidateSortModeRaw) ?? .largestVideosFirst }
        set { candidateSortModeRaw = newValue.rawValue }
    }

    var gatewayURL: URL? {
        if let custom = Self.validateGatewayURL(customGatewayURLString) {
            return custom
        }
        return Self.normalizeURL(Self.buildGatewayURLString, defaultScheme: "https")
    }

    var hasCustomGatewayOverride: Bool {
        Self.validateGatewayURL(customGatewayURLString) != nil
    }

    var activeGatewayDisplayString: String {
        gatewayURL?.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            ?? Self.buildGatewayURLString
    }

    @MainActor
    @discardableResult
    func updateGatewayURL(_ raw: String, resetNodeIfChanged: Bool = true) -> URL? {
        guard let validated = Self.validateGatewayURL(raw) else {
            return nil
        }
        let normalized = validated.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let previousGateway = activeGatewayDisplayString
        let isSameAsDefault = !Self.buildGatewayURLString.isEmpty &&
            normalized.caseInsensitiveCompare(Self.buildGatewayURLString) == .orderedSame

        if isSameAsDefault {
            UserDefaults.standard.removeObject(forKey: Self.gatewayOverrideKey)
            customGatewayURLString = ""
        } else {
            UserDefaults.standard.set(normalized, forKey: Self.gatewayOverrideKey)
            customGatewayURLString = normalized
        }

        if resetNodeIfChanged && normalized.caseInsensitiveCompare(previousGateway) != .orderedSame {
            KeychainStore.set(normalized, forKey: SessionKeys.assignedServerURL)
            assignedServerURLString = normalized
            KeychainStore.set("primary", forKey: SessionKeys.assignedNodeId)
            assignedNodeId = "primary"
        }
        return validated
    }

    @MainActor
    func resetGatewayURLToDefault() {
        let oldCustom = customGatewayURLString
        UserDefaults.standard.removeObject(forKey: Self.gatewayOverrideKey)
        customGatewayURLString = ""
        let defaultStr = Self.buildGatewayURLString
        if !defaultStr.isEmpty &&
            (assignedServerURLString.isEmpty ||
             assignedServerURLString.caseInsensitiveCompare(oldCustom) == .orderedSame) {
            KeychainStore.set(defaultStr, forKey: SessionKeys.assignedServerURL)
            assignedServerURLString = defaultStr
        }
    }

    /// Automatic storage server endpoint assigned by the gateway after login (supports HTTP or HTTPS storage nodes).
    var normalizedBaseURL: URL? {
        Self.normalizeURL(assignedServerURLString, defaultScheme: "http") ?? gatewayURL
    }

    /// Stable account cache scope key (never stores the raw JWT inside filenames).
    var apiKey: String {
        if !userFolder.isEmpty { return userFolder }
        if !userEmail.isEmpty { return userEmail }
        return authToken
    }

    @MainActor
    func applyGoogleSession(
        token: String,
        serverUrl: String,
        nodeId: String?,
        email: String,
        name: String,
        folderName: String
    ) {
        let cleanToken = token.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanServer = serverUrl
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let cleanNode = (nodeId ?? "primary").trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanEmail = email.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanFolder = folderName.trimmingCharacters(in: .whitespacesAndNewlines)

        KeychainStore.set(cleanToken, forKey: SessionKeys.authToken)
        KeychainStore.set(cleanServer, forKey: SessionKeys.assignedServerURL)
        KeychainStore.set(cleanNode, forKey: SessionKeys.assignedNodeId)
        KeychainStore.set(cleanEmail, forKey: SessionKeys.userEmail)
        KeychainStore.set(cleanName, forKey: SessionKeys.userName)
        KeychainStore.set(cleanFolder, forKey: SessionKeys.userFolder)

        authToken = cleanToken
        assignedServerURLString = cleanServer
        assignedNodeId = cleanNode.isEmpty ? "primary" : cleanNode
        userEmail = cleanEmail
        userName = cleanName
        userFolder = cleanFolder
    }

    @MainActor
    func updateResolvedNode(
        serverUrl: String,
        nodeId: String?,
        folderName: String?,
        email: String?,
        name: String?,
        refreshedToken: String? = nil
    ) {
        if let refreshedToken {
            let cleanToken = refreshedToken.trimmingCharacters(in: .whitespacesAndNewlines)
            if !cleanToken.isEmpty && cleanToken != authToken {
                KeychainStore.set(cleanToken, forKey: SessionKeys.authToken)
                authToken = cleanToken
            }
        }
        let cleanServer = serverUrl
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        if !cleanServer.isEmpty && cleanServer != assignedServerURLString {
            KeychainStore.set(cleanServer, forKey: SessionKeys.assignedServerURL)
            assignedServerURLString = cleanServer
            cachedServerSpaceSavedBytes = 0
            cachedServerProxiedCount = 0
        }
        if let nodeId, !nodeId.isEmpty, nodeId != assignedNodeId {
            KeychainStore.set(nodeId, forKey: SessionKeys.assignedNodeId)
            assignedNodeId = nodeId
        }
        if let folderName, folderName != userFolder {
            KeychainStore.set(folderName, forKey: SessionKeys.userFolder)
            userFolder = folderName
            cachedServerSpaceSavedBytes = 0
            cachedServerProxiedCount = 0
        }
        if let email, !email.isEmpty, email != userEmail {
            KeychainStore.set(email, forKey: SessionKeys.userEmail)
            userEmail = email
            cachedServerSpaceSavedBytes = 0
            cachedServerProxiedCount = 0
        }
        if let name, !name.isEmpty, name != userName {
            KeychainStore.set(name, forKey: SessionKeys.userName)
            userName = name
        }
    }

    @MainActor
    func signOut() {
        KeychainStore.clearKeys(SessionKeys.all)
        authToken = ""
        assignedServerURLString = ""
        assignedNodeId = "primary"
        userEmail = ""
        userName = ""
        userFolder = ""
        serverStorage = nil
        userPlan = "free"
        cachedServerSpaceSavedBytes = 0
        cachedServerProxiedCount = 0
    }

    static func validateGatewayURL(_ raw: String) -> URL? {
        let trimmed = raw
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard !trimmed.isEmpty else { return nil }

        let lower = trimmed.lowercased()
        let candidateStr: String
        if lower.hasPrefix("https://") || lower.hasPrefix("http://") {
            candidateStr = trimmed
        } else {
            let hostPart = trimmed.split(separator: "/").first.map(String.init) ?? trimmed
            let hostOnly = hostPart.split(separator: ":").first.map(String.init)?.lowercased() ?? ""
            let isLocalHost = Self.isLocalOrLANHost(hostOnly)
            candidateStr = "\(isLocalHost ? "http" : "https")://\(trimmed)"
        }

        guard let url = URL(string: candidateStr),
              let scheme = url.scheme?.lowercased(),
              let host = url.host?.lowercased(),
              !host.isEmpty else {
            return nil
        }
        if scheme == "https" {
            return url
        }
        if scheme == "http" && Self.isLocalOrLANHost(host) {
            return url
        }
        return nil
    }

    private static func isLocalOrLANHost(_ host: String) -> Bool {
        if host == "localhost" || host == "127.0.0.1" || host.hasSuffix(".local") || host.hasSuffix(".lan") {
            return true
        }
        if host.hasPrefix("192.168.") || host.hasPrefix("10.") || host.hasPrefix("100.") {
            return true
        }
        if host.hasPrefix("172.") {
            let parts = host.split(separator: ".")
            if parts.count >= 2, let second = Int(parts[1]), (16...31).contains(second) {
                return true
            }
        }
        return false
    }

    private static func normalizeURL(_ raw: String, defaultScheme: String = "https") -> URL? {
        let trimmed = raw
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard !trimmed.isEmpty else { return nil }
        if trimmed.lowercased().hasPrefix("http://") || trimmed.lowercased().hasPrefix("https://") {
            return URL(string: trimmed)
        }
        return URL(string: "\(defaultScheme)://\(trimmed)")
    }
}
