import Foundation
import Photos

extension Notification.Name {
    static let photoHubSpaceSavedDidChange = Notification.Name("photoHubSpaceSavedDidChange")
}

struct TrackedProxySizeEntry: Sendable {
    let masterHash: String
    let masterSizeBytes: Int64
    let localProxySizeBytes: Int64
    let isProtected: Bool
    let existsOnDevice: Bool
}

enum SpaceSavedCalculator {
    static func computeSpaceSavedBytes(_ entries: [TrackedProxySizeEntry]) -> Int64 {
        var total: Int64 = 0
        var seenMasters = Set<String>()
        for entry in entries {
            let norm = entry.masterHash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !norm.isEmpty, seenMasters.insert(norm).inserted else { continue }
            guard entry.existsOnDevice, !entry.isProtected, entry.masterSizeBytes > 0 else { continue }
            let saved = max(Int64(0), entry.masterSizeBytes - max(Int64(0), entry.localProxySizeBytes))
            total += saved
        }
        return total
    }

    static func resolveDisplaySavedBytes(
        reconciledLocalBytes: Int64?,
        serverEstimatedSavedBytes: Int64?,
        stagedSavedBytes: Int64 = 0
    ) -> Int64 {
        if let local = reconciledLocalBytes, local > 0 { return local }
        if let server = serverEstimatedSavedBytes, server > 0 { return server }
        return max(Int64(0), stagedSavedBytes)
    }
}

enum TrackedAssetOrigin: String, Codable, Sendable {
    case restoredOriginal = "restored_original"
    case backedUpOriginal = "backed_up_original"
    case generatedProxy = "generated_proxy"
}

/// Distinct scanner skip policies so auto-backup and auto-compress never touch restored originals,
/// while manual Compress and Proxy All (when opted in) allow intentional re-compression.
enum ScannerPolicy: Equatable, Sendable {
    /// Auto-backup / upload scanner: skips backedUpOriginal, restoredOriginal, and generatedProxy.
    case autoBackup
    /// Automatic / background compression: skips restoredOriginal and generatedProxy.
    case autoCompress
    /// Manual Compress / explicit Proxy All: always skips generatedProxy; includes restoredOriginal when opted in.
    case manualCompress(includeRestoredOriginals: Bool)
}

/// Persists locally compressed proxy identifiers, SHA-256 hashes, and master-hash mappings
/// so proxies and restored originals are never re-uploaded and can be resolved back to their server master.
final class LocalProxyTracker {
    static let shared = LocalProxyTracker()

    private let lock = NSLock()
    private let defaults = UserDefaults.standard
    private let assetIdsKey = "photohub_proxy_asset_ids"
    private let proxyHashesKey = "photohub_proxy_sha256_hashes"
    private let assetToMasterKey = "photohub_proxy_asset_to_master"
    private let assetToFilenameKey = "photohub_proxy_asset_to_filename"
    private let proxyHashToMasterKey = "photohub_proxy_hash_to_master"
    private let masterToAssetKey = "photohub_master_to_proxy_asset"
    private let autoHandledPhotosKey = "photohub_auto_handled_photos_masters"
    private let restoredAssetIdsKey = "photohub_restored_asset_ids"
    private let restoredMastersKey = "photohub_restored_master_hashes"
    private let restoredAssetToMasterKey = "photohub_restored_asset_to_master"
    private let uploadedOriginalMasterToAssetKey = "photohub_uploaded_original_master_to_asset"
    private let uploadedOriginalAssetToMasterKey = "photohub_uploaded_original_asset_to_master"
    private let pendingProtectionSyncKey = "photohub_pending_protection_sync_masters"
    private let masterSizeBytesKey = "photohub_proxy_master_size_bytes"
    private let proxySizeBytesKey = "photohub_proxy_local_size_bytes"
    private let reconciledSavedBytesKey = "photohub_reconciled_space_saved_bytes"
    private let syncedAppleFavoriteKey = "photohub_synced_apple_favorites"
    private let assetOriginByIdKey = "photohub_asset_origin_by_id"
    private let pairedVideoHashByMasterKey = "photohub_paired_video_hash_by_master"

    private var assetIds: Set<String>
    private var proxyHashes: Set<String>
    private var assetToMaster: [String: String]
    private var assetToFilename: [String: String]
    private var proxyHashToMaster: [String: String]
    private var masterToAssetId: [String: String]
    private var autoHandledPhotosMasters: Set<String>
    private var restoredAssetIds: Set<String>
    private var restoredMasterHashes: Set<String>
    private var restoredAssetToMaster: [String: String]
    private var restoredMasterToAssetIds: [String: [String]]
    private var uploadedOriginalMasterToAsset: [String: String]
    private var uploadedOriginalAssetToMaster: [String: String]
    private var uploadedOriginalAssetIds: Set<String>
    private var pendingProtectionSyncMasters: Set<String>
    private var masterSizeBytesByHash: [String: Int64]
    private var proxySizeBytesByAsset: [String: Int64]
    private var cachedReconciledSpaceSavedBytes: Int64
    private var syncedAppleFavoriteByMasterHash: [String: Bool]
    private var assetOriginById: [String: String]
    private var pairedVideoHashByMaster: [String: String]

    // In-memory race-window suppression while PHPhotoLibrary.performChanges is committing a restore
    private var inFlightRestoredLocalIDs = Set<String>()
    private var activeRestoreOperationsCount: Int = 0

    var reconciledSpaceSavedBytes: Int64 {
        lock.lock()
        defer { lock.unlock() }
        return cachedReconciledSpaceSavedBytes
    }

    private init() {
        self.assetIds = Set(defaults.stringArray(forKey: assetIdsKey) ?? [])
        self.proxyHashes = Set(defaults.stringArray(forKey: proxyHashesKey) ?? [])
        self.assetToMaster = defaults.dictionary(forKey: assetToMasterKey) as? [String: String] ?? [:]
        self.assetToFilename = defaults.dictionary(forKey: assetToFilenameKey) as? [String: String] ?? [:]
        self.proxyHashToMaster = defaults.dictionary(forKey: proxyHashToMasterKey) as? [String: String] ?? [:]
        self.masterToAssetId = defaults.dictionary(forKey: masterToAssetKey) as? [String: String] ?? [:]
        self.autoHandledPhotosMasters = Set(defaults.stringArray(forKey: autoHandledPhotosKey) ?? [])
        self.restoredAssetIds = Set(defaults.stringArray(forKey: restoredAssetIdsKey) ?? [])
        self.restoredMasterHashes = Set(defaults.stringArray(forKey: restoredMastersKey) ?? [])
        let restoredMap = defaults.dictionary(forKey: restoredAssetToMasterKey) as? [String: String] ?? [:]
        self.restoredAssetToMaster = restoredMap
        var reverseRestored: [String: [String]] = [:]
        reverseRestored.reserveCapacity(restoredMap.count)
        for (assetId, master) in restoredMap where !assetId.isEmpty && !master.isEmpty {
            reverseRestored[master.lowercased(), default: []].append(assetId)
        }
        self.restoredMasterToAssetIds = reverseRestored
        let uploadedMap = defaults.dictionary(forKey: uploadedOriginalMasterToAssetKey) as? [String: String] ?? [:]
        self.uploadedOriginalMasterToAsset = uploadedMap
        var uploadedByAsset = defaults.dictionary(forKey: uploadedOriginalAssetToMasterKey) as? [String: String] ?? [:]
        for (master, assetId) in uploadedMap where !master.isEmpty && !assetId.isEmpty {
            if uploadedByAsset[assetId] == nil {
                uploadedByAsset[assetId] = master.lowercased()
            }
        }
        self.uploadedOriginalAssetToMaster = uploadedByAsset
        self.uploadedOriginalAssetIds = Set(uploadedMap.values.filter { !$0.isEmpty }).union(uploadedByAsset.keys.filter { !$0.isEmpty })
        self.pendingProtectionSyncMasters = Set(defaults.stringArray(forKey: pendingProtectionSyncKey) ?? [])
        self.masterSizeBytesByHash = Self.loadInt64Map(defaults: defaults, key: masterSizeBytesKey)
        self.proxySizeBytesByAsset = Self.loadInt64Map(defaults: defaults, key: proxySizeBytesKey)
        self.cachedReconciledSpaceSavedBytes = Int64(defaults.object(forKey: reconciledSavedBytesKey) as? NSNumber ?? 0)
        self.syncedAppleFavoriteByMasterHash = defaults.dictionary(forKey: syncedAppleFavoriteKey) as? [String: Bool] ?? [:]
        self.assetOriginById = defaults.dictionary(forKey: assetOriginByIdKey) as? [String: String] ?? [:]
        self.pairedVideoHashByMaster = defaults.dictionary(forKey: pairedVideoHashByMasterKey) as? [String: String] ?? [:]
    }

    var hasActiveRestores: Bool {
        lock.lock()
        defer { lock.unlock() }
        return activeRestoreOperationsCount > 0 || !inFlightRestoredLocalIDs.isEmpty
    }

    func beginInFlightRestore() {
        lock.lock()
        activeRestoreOperationsCount += 1
        lock.unlock()
    }

    func trackInFlightRestoredLocalId(_ localId: String) {
        let clean = localId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        lock.lock()
        inFlightRestoredLocalIDs.insert(clean)
        lock.unlock()
    }

    func endInFlightRestore(localIdentifier: String? = nil) {
        lock.lock()
        activeRestoreOperationsCount = max(0, activeRestoreOperationsCount - 1)
        if let id = localIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty {
            inFlightRestoredLocalIDs.remove(id)
        }
        lock.unlock()
    }

    func endInFlightRestore(localIdentifiers: [String]) {
        lock.lock()
        activeRestoreOperationsCount = max(0, activeRestoreOperationsCount - 1)
        for raw in localIdentifiers {
            let id = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if !id.isEmpty {
                inFlightRestoredLocalIDs.remove(id)
            }
        }
        lock.unlock()
    }

    func isInFlightRestored(assetId: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return inFlightRestoredLocalIDs.contains(assetId)
    }

    func assetOrigin(forAssetId assetId: String) -> TrackedAssetOrigin? {
        lock.lock()
        defer { lock.unlock() }
        if let raw = assetOriginById[assetId], let parsed = TrackedAssetOrigin(rawValue: raw) {
            return parsed
        }
        if restoredAssetIds.contains(assetId) { return .restoredOriginal }
        if assetIds.contains(assetId) { return .generatedProxy }
        if uploadedOriginalAssetIds.contains(assetId) { return .backedUpOriginal }
        return nil
    }

    func shouldSkipAutoBackup(assetId: String, skipBackedUpOriginals: Bool = false) -> Bool {
        shouldSkipAsset(
            assetId: assetId,
            policy: skipBackedUpOriginals ? .autoBackup : .autoCompress,
            skipBackedUpOriginals: skipBackedUpOriginals
        )
    }

    func shouldSkipAsset(
        assetId: String,
        policy: ScannerPolicy,
        skipBackedUpOriginals: Bool = false
    ) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if inFlightRestoredLocalIDs.contains(assetId) { return true }
        let origin: TrackedAssetOrigin? = {
            if let raw = assetOriginById[assetId], let parsed = TrackedAssetOrigin(rawValue: raw) {
                return parsed
            }
            if restoredAssetIds.contains(assetId) { return .restoredOriginal }
            if assetIds.contains(assetId) { return .generatedProxy }
            if uploadedOriginalAssetIds.contains(assetId) { return .backedUpOriginal }
            return nil
        }()
        switch policy {
        case .autoBackup:
            switch origin {
            case .restoredOriginal, .generatedProxy, .backedUpOriginal:
                return true
            case nil:
                return false
            }
        case .autoCompress:
            switch origin {
            case .restoredOriginal, .generatedProxy:
                return true
            case .backedUpOriginal:
                return skipBackedUpOriginals
            case nil:
                return false
            }
        case .manualCompress(let includeRestoredOriginals):
            switch origin {
            case .generatedProxy:
                return true
            case .restoredOriginal:
                return !includeRestoredOriginals
            case .backedUpOriginal:
                return skipBackedUpOriginals
            case nil:
                return false
            }
        }
    }

    /// Counts live restored original `PHAsset`s currently present in Apple Photos so Proxy All can display the count.
    func countLiveRestoredOriginals() -> Int {
        lock.lock()
        let ids = Array(restoredAssetIds)
        lock.unlock()
        guard !ids.isEmpty else { return 0 }
        let fetched = PHAsset.fetchAssets(withLocalIdentifiers: ids, options: nil)
        return fetched.count
    }

    /// Removes a specific deleted restored original `localIdentifier` from restored tracking
    /// after the user confirms deleting it in Review & Free Space (preserving the newly saved proxy row).
    func clearRestoredAsset(assetId: String) {
        let clean = assetId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        lock.lock()
        restoredAssetIds.remove(clean)
        if let master = restoredAssetToMaster.removeValue(forKey: clean) {
            let norm = master.lowercased()
            if var list = restoredMasterToAssetIds[norm] {
                list.removeAll { $0 == clean }
                if list.isEmpty {
                    restoredMasterToAssetIds.removeValue(forKey: norm)
                    restoredMasterHashes.remove(norm)
                } else {
                    restoredMasterToAssetIds[norm] = list
                }
            }
        }
        if assetOriginById[clean] == TrackedAssetOrigin.restoredOriginal.rawValue {
            assetOriginById.removeValue(forKey: clean)
        }
        defaults.set(Array(restoredAssetIds), forKey: restoredAssetIdsKey)
        defaults.set(Array(restoredMasterHashes), forKey: restoredMastersKey)
        defaults.set(restoredAssetToMaster, forKey: restoredAssetToMasterKey)
        defaults.set(assetOriginById, forKey: assetOriginByIdKey)
        lock.unlock()
    }

    func isKnownSyncedServerHash(_ hash: String) -> Bool {
        let norm = hash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !norm.isEmpty else { return false }
        lock.lock()
        defer { lock.unlock() }
        return restoredMasterHashes.contains(norm)
            || masterToAssetId[norm] != nil
            || uploadedOriginalMasterToAsset[norm] != nil
            || pairedVideoHashByMaster.values.contains(norm)
    }

    private static func loadInt64Map(defaults: UserDefaults, key: String) -> [String: Int64] {
        guard let raw = defaults.dictionary(forKey: key) else { return [:] }
        var out: [String: Int64] = [:]
        out.reserveCapacity(raw.count)
        for (k, v) in raw {
            if let num = v as? NSNumber {
                let iv = num.int64Value
                if iv >= 0 { out[k] = iv }
            }
        }
        return out
    }

    func isKnownProxy(assetId: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return assetIds.contains(assetId)
    }

    func isKnownProxy(sha256: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return proxyHashes.contains(sha256.lowercased())
    }

    func masterLookup(forAssetId assetId: String) -> (masterHash: String, originalName: String?)? {
        lock.lock()
        defer { lock.unlock() }
        guard let master = assetToMaster[assetId], !master.isEmpty else {
            return nil
        }
        return (master, assetToFilename[assetId])
    }

    func restoredMasterHash(forAssetId assetId: String) -> String? {
        lock.lock()
        defer { lock.unlock() }
        guard let master = restoredAssetToMaster[assetId], !master.isEmpty else {
            return nil
        }
        return master
    }

    func anyMasterLookup(forAssetId assetId: String) -> (masterHash: String, originalName: String?)? {
        lock.lock()
        defer { lock.unlock() }
        if let master = assetToMaster[assetId], !master.isEmpty {
            return (master, assetToFilename[assetId])
        }
        if let restored = restoredAssetToMaster[assetId], !restored.isEmpty {
            return (restored, nil)
        }
        if let uploadedMaster = uploadedOriginalAssetToMaster[assetId], !uploadedMaster.isEmpty {
            return (uploadedMaster, nil)
        }
        if uploadedOriginalAssetIds.contains(assetId) {
            for (master, mappedId) in uploadedOriginalMasterToAsset where mappedId == assetId {
                return (master, nil)
            }
        }
        return nil
    }

    func masterHash(forProxySha256 sha256: String) -> String? {
        lock.lock()
        defer { lock.unlock() }
        return proxyHashToMaster[sha256.lowercased()]
    }

    func isMasterHandledForPhotos(_ masterHash: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return autoHandledPhotosMasters.contains(masterHash.lowercased())
    }

    func markMasterHandledForPhotos(_ masterHash: String) {
        let normMaster = masterHash.lowercased()
        guard !normMaster.isEmpty else { return }
        lock.lock()
        autoHandledPhotosMasters.insert(normMaster)
        defaults.set(Array(autoHandledPhotosMasters), forKey: autoHandledPhotosKey)
        lock.unlock()
    }

    /// Returns all known local `PHAsset.localIdentifier` values grouped by lowercased `masterHash`
    /// (covering proxies, restored originals, and uploaded originals) for fast wipe-recovery diffing.
    func allTrackedLocalAssetIdsByMaster() -> [String: [String]] {
        lock.lock()
        defer { lock.unlock() }
        var map: [String: [String]] = [:]
        for (master, assetId) in masterToAssetId where !master.isEmpty && !assetId.isEmpty {
            map[master.lowercased(), default: []].append(assetId)
        }
        for (master, ids) in restoredMasterToAssetIds where !master.isEmpty {
            let valid = ids.filter { !$0.isEmpty }
            if !valid.isEmpty {
                map[master.lowercased(), default: []].append(contentsOf: valid)
            }
        }
        for (master, assetId) in uploadedOriginalMasterToAsset where !master.isEmpty && !assetId.isEmpty {
            map[master.lowercased(), default: []].append(assetId)
        }
        return map
    }

    /// Returns the local `PHAsset.localIdentifier` if a proxy for `masterHash` still physically exists in Apple Photos.
    func liveProxyAssetId(forMasterHash masterHash: String) -> String? {
        lock.lock()
        let savedId = masterToAssetId[masterHash.lowercased()]
        lock.unlock()
        guard let savedId, !savedId.isEmpty else { return nil }
        let fetched = PHAsset.fetchAssets(withLocalIdentifiers: [savedId], options: nil)
        return fetched.firstObject?.localIdentifier
    }

    func markAsProxy(
        assetId: String,
        proxySha256: String,
        masterHash: String? = nil,
        originalName: String? = nil,
        masterSizeBytes: Int64? = nil,
        localProxySizeBytes: Int64? = nil
    ) {
        lock.lock()

        let normProxy = proxySha256.lowercased()
        assetIds.insert(assetId)
        defaults.set(Array(assetIds), forKey: assetIdsKey)
        assetOriginById[assetId] = TrackedAssetOrigin.generatedProxy.rawValue
        defaults.set(assetOriginById, forKey: assetOriginByIdKey)

        if !normProxy.isEmpty {
            proxyHashes.insert(normProxy)
            defaults.set(Array(proxyHashes), forKey: proxyHashesKey)
        }

        if let masterHash, !masterHash.isEmpty {
            let normMaster = masterHash.lowercased()
            assetToMaster[assetId] = normMaster
            masterToAssetId[normMaster] = assetId
            autoHandledPhotosMasters.insert(normMaster)
            defaults.set(assetToMaster, forKey: assetToMasterKey)
            defaults.set(masterToAssetId, forKey: masterToAssetKey)
            defaults.set(Array(autoHandledPhotosMasters), forKey: autoHandledPhotosKey)
            if !normProxy.isEmpty {
                proxyHashToMaster[normProxy] = normMaster
                defaults.set(proxyHashToMaster, forKey: proxyHashToMasterKey)
            }
            if let masterSizeBytes, masterSizeBytes > 0 {
                masterSizeBytesByHash[normMaster] = masterSizeBytes
                defaults.set(masterSizeBytesByHash.mapValues { NSNumber(value: $0) }, forKey: masterSizeBytesKey)
            }
        }

        if let localProxySizeBytes, localProxySizeBytes >= 0 {
            proxySizeBytesByAsset[assetId] = localProxySizeBytes
            defaults.set(proxySizeBytesByAsset.mapValues { NSNumber(value: $0) }, forKey: proxySizeBytesKey)
        }

        if let originalName, !originalName.isEmpty {
            assetToFilename[assetId] = originalName
            defaults.set(assetToFilename, forKey: assetToFilenameKey)
        }

        recomputeCachedSpaceSavedLocked()
        lock.unlock()
        postSpaceSavedNotification()
    }

    /// Returns all tracked local compressed proxy `PHAsset.localIdentifier`s for the given master hashes,
    /// excluding any asset ID recorded as a restored full-resolution original.
    func trackedProxyAssetIds(forMasterHashes hashes: Set<String>) -> [String] {
        let normHashes = Set(
            hashes.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
                .filter { !$0.isEmpty }
        )
        guard !normHashes.isEmpty else { return [] }
        lock.lock()
        var result = Set<String>()
        for h in normHashes {
            if let direct = masterToAssetId[h], !direct.isEmpty, !restoredAssetIds.contains(direct) {
                result.insert(direct)
            }
        }
        for (assetId, mappedMaster) in assetToMaster {
            if normMastersContains(normHashes, master: mappedMaster), !restoredAssetIds.contains(assetId) {
                result.insert(assetId)
            }
        }
        lock.unlock()
        return Array(result)
    }

    private func normMastersContains(_ normHashes: Set<String>, master: String) -> Bool {
        normHashes.contains(master.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
    }

    /// Removes deleted compressed proxy asset IDs from proxy tracking while preserving restored-original protection.
    func clearProxyMappings(assetIds deletedIds: [String]) {
        let idSet = Set(deletedIds.filter { !$0.isEmpty })
        guard !idSet.isEmpty else { return }

        lock.lock()
        for id in idSet {
            assetIds.remove(id)
            assetToMaster.removeValue(forKey: id)
            assetToFilename.removeValue(forKey: id)
        }
        for (master, mappedId) in Array(masterToAssetId) where idSet.contains(mappedId) {
            masterToAssetId.removeValue(forKey: master)
        }
        defaults.set(Array(assetIds), forKey: assetIdsKey)
        defaults.set(assetToMaster, forKey: assetToMasterKey)
        defaults.set(assetToFilename, forKey: assetToFilenameKey)
        defaults.set(masterToAssetId, forKey: masterToAssetKey)
        lock.unlock()
    }

    func isRestoredOriginal(assetId: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return restoredAssetIds.contains(assetId)
    }

    func isRestoredMasterHash(_ masterHash: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return restoredMasterHashes.contains(masterHash.lowercased())
    }

    /// Returns a live `PHAsset.localIdentifier` of a locally restored original if it still exists in Photos.
    func liveRestoredAssetId(forMasterHash masterHash: String) -> String? {
        let normMaster = masterHash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !normMaster.isEmpty else { return nil }
        lock.lock()
        let candidateIds = restoredMasterToAssetIds[normMaster] ?? []
        lock.unlock()
        guard !candidateIds.isEmpty else { return nil }
        let fetched = PHAsset.fetchAssets(withLocalIdentifiers: candidateIds, options: nil)
        return fetched.firstObject?.localIdentifier
    }

    func markRestoredOriginal(assetId: String?, masterHash: String, pairedVideoHash: String? = nil) {
        let normMaster = masterHash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let normPaired = pairedVideoHash?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        lock.lock()
        if let assetId, !assetId.isEmpty {
            restoredAssetIds.insert(assetId)
            defaults.set(Array(restoredAssetIds), forKey: restoredAssetIdsKey)
            assetOriginById[assetId] = TrackedAssetOrigin.restoredOriginal.rawValue
            defaults.set(assetOriginById, forKey: assetOriginByIdKey)
            if !normMaster.isEmpty {
                restoredAssetToMaster[assetId] = normMaster
                var list = restoredMasterToAssetIds[normMaster] ?? []
                if !list.contains(assetId) {
                    list.append(assetId)
                    restoredMasterToAssetIds[normMaster] = list
                }
                defaults.set(restoredAssetToMaster, forKey: restoredAssetToMasterKey)
            }
        }
        if !normMaster.isEmpty {
            restoredMasterHashes.insert(normMaster)
            if !normPaired.isEmpty {
                pairedVideoHashByMaster[normMaster] = normPaired
                defaults.set(pairedVideoHashByMaster, forKey: pairedVideoHashByMasterKey)
                restoredMasterHashes.insert(normPaired)
            }
            defaults.set(Array(restoredMasterHashes), forKey: restoredMastersKey)
        }
        recomputeCachedSpaceSavedLocked()
        lock.unlock()
        postSpaceSavedNotification()
    }

    func clearRestoredProtection(masterHash: String) {
        let normMaster = masterHash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !normMaster.isEmpty else { return }
        lock.lock()
        restoredMasterHashes.remove(normMaster)
        pendingProtectionSyncMasters.remove(normMaster)
        let matchingAssetIds = restoredMasterToAssetIds.removeValue(forKey: normMaster) ?? restoredAssetToMaster
            .filter { $0.value == normMaster }
            .map(\.key)
        var dirtyUploaded = false
        for assetId in matchingAssetIds {
            restoredAssetIds.remove(assetId)
            restoredAssetToMaster.removeValue(forKey: assetId)
            // Keep asset linked as uploaded original so Cloud browsing remains zero-download while Optimize can re-proxy it.
            if !assetId.isEmpty && !assetIds.contains(assetId) && uploadedOriginalMasterToAsset[normMaster] == nil {
                uploadedOriginalMasterToAsset[normMaster] = assetId
                uploadedOriginalAssetIds.insert(assetId)
                dirtyUploaded = true
            }
        }
        defaults.set(Array(restoredMasterHashes), forKey: restoredMastersKey)
        defaults.set(Array(restoredAssetIds), forKey: restoredAssetIdsKey)
        defaults.set(restoredAssetToMaster, forKey: restoredAssetToMasterKey)
        defaults.set(Array(pendingProtectionSyncMasters), forKey: pendingProtectionSyncKey)
        if dirtyUploaded {
            defaults.set(uploadedOriginalMasterToAsset, forKey: uploadedOriginalMasterToAssetKey)
        }
        lock.unlock()
    }

    func markPendingProtectionSync(masterHashes: [String]) {
        let cleaned = masterHashes.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }.filter { !$0.isEmpty }
        guard !cleaned.isEmpty else { return }
        lock.lock()
        var dirty = false
        for h in cleaned {
            if pendingProtectionSyncMasters.insert(h).inserted { dirty = true }
        }
        if dirty {
            defaults.set(Array(pendingProtectionSyncMasters), forKey: pendingProtectionSyncKey)
        }
        lock.unlock()
    }

    func clearPendingProtectionSync(masterHashes: [String]) {
        let cleaned = masterHashes.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }.filter { !$0.isEmpty }
        guard !cleaned.isEmpty else { return }
        lock.lock()
        var dirty = false
        for h in cleaned {
            if pendingProtectionSyncMasters.remove(h) != nil { dirty = true }
        }
        if dirty {
            defaults.set(Array(pendingProtectionSyncMasters), forKey: pendingProtectionSyncKey)
        }
        lock.unlock()
    }

    func isPendingProtectionSync(masterHash: String) -> Bool {
        let norm = masterHash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !norm.isEmpty else { return false }
        lock.lock()
        defer { lock.unlock() }
        return pendingProtectionSyncMasters.contains(norm)
    }

    func pendingProtectionSyncHashes() -> [String] {
        lock.lock()
        defer { lock.unlock() }
        return Array(pendingProtectionSyncMasters)
    }

    /// Reconciles local restored-original locks with the server's authoritative `keepOriginalOnDevice` set:
    /// - Items unlocked on the webpage (`keepOriginalOnDevice == false`) are unlocked locally so they disappear
    ///   from Protected and become immediately eligible for re-proxying in Backup/Compress.
    /// - Items protected on the webpage (`keepOriginalOnDevice == true`) are protected locally too.
    @discardableResult
    func syncProtectedMasterHashesFromServer(
        _ serverProtectedHashes: Set<String>,
        scopedToHashes: Set<String>? = nil
    ) -> Bool {
        let normalizedProtected = Set(
            serverProtectedHashes
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
                .filter { !$0.isEmpty }
        )
        lock.lock()
        defer { lock.unlock() }

        var dirtyRestoredMasters = false
        var dirtyRestoredAssets = false
        var dirtyRestoredMap = false
        var dirtyUploaded = false

        // 1. Unlock locally protected items that the server says are NO LONGER protected (e.g. Allow Re-Proxy on webpage)
        let currentLocalProtected = Array(restoredMasterHashes)
        for h in currentLocalProtected {
            if let scopedToHashes, !scopedToHashes.contains(h) { continue }
            if pendingProtectionSyncMasters.contains(h) { continue }
            if !normalizedProtected.contains(h) {
                restoredMasterHashes.remove(h)
                dirtyRestoredMasters = true
                let linkedIds = restoredMasterToAssetIds.removeValue(forKey: h) ?? restoredAssetToMaster
                    .filter { $0.value == h }
                    .map(\.key)
                for assetId in linkedIds {
                    if restoredAssetIds.remove(assetId) != nil { dirtyRestoredAssets = true }
                    if restoredAssetToMaster.removeValue(forKey: assetId) != nil { dirtyRestoredMap = true }
                    if !assetId.isEmpty && !assetIds.contains(assetId) && uploadedOriginalMasterToAsset[h] == nil {
                        uploadedOriginalMasterToAsset[h] = assetId
                        uploadedOriginalAssetIds.insert(assetId)
                        dirtyUploaded = true
                    }
                }
            }
        }

        // Also sweep any orphaned restoredAssetToMaster entries whose master was unlocked on server
        for (assetId, mappedMaster) in Array(restoredAssetToMaster) {
            let norm = mappedMaster.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if let scopedToHashes, !scopedToHashes.contains(norm) { continue }
            if pendingProtectionSyncMasters.contains(norm) { continue }
            if !normalizedProtected.contains(norm) {
                restoredAssetToMaster.removeValue(forKey: assetId)
                restoredMasterToAssetIds[norm]?.removeAll { $0 == assetId }
                if restoredMasterToAssetIds[norm]?.isEmpty == true {
                    restoredMasterToAssetIds.removeValue(forKey: norm)
                }
                if restoredAssetIds.remove(assetId) != nil { dirtyRestoredAssets = true }
                dirtyRestoredMap = true
                if !assetId.isEmpty && !assetIds.contains(assetId) && uploadedOriginalMasterToAsset[norm] == nil {
                    uploadedOriginalMasterToAsset[norm] = assetId
                    uploadedOriginalAssetIds.insert(assetId)
                    dirtyUploaded = true
                }
            }
        }

        // 2. Protect locally any items marked protected on the server (e.g. protected from webpage or another device)
        for h in normalizedProtected {
            if restoredMasterHashes.insert(h).inserted {
                dirtyRestoredMasters = true
            }
            if let knownOrigAsset = uploadedOriginalMasterToAsset[h],
               !knownOrigAsset.isEmpty,
               !assetIds.contains(knownOrigAsset) {
                if restoredAssetIds.insert(knownOrigAsset).inserted { dirtyRestoredAssets = true }
                if restoredAssetToMaster[knownOrigAsset] != h {
                    restoredAssetToMaster[knownOrigAsset] = h
                    dirtyRestoredMap = true
                }
                var list = restoredMasterToAssetIds[h] ?? []
                if !list.contains(knownOrigAsset) {
                    list.append(knownOrigAsset)
                    restoredMasterToAssetIds[h] = list
                }
            }
        }

        if dirtyRestoredMasters { defaults.set(Array(restoredMasterHashes), forKey: restoredMastersKey) }
        if dirtyRestoredAssets { defaults.set(Array(restoredAssetIds), forKey: restoredAssetIdsKey) }
        if dirtyRestoredMap { defaults.set(restoredAssetToMaster, forKey: restoredAssetToMasterKey) }
        if dirtyUploaded { defaults.set(uploadedOriginalMasterToAsset, forKey: uploadedOriginalMasterToAssetKey) }

        return dirtyRestoredMasters || dirtyRestoredAssets || dirtyRestoredMap
    }

    @discardableResult
    func syncProtectionStateFromServer(photos: [ServerPhoto]) -> Bool {
        var serverProtected = Set<String>()
        var allServerHashes = Set<String>()
        allServerHashes.reserveCapacity(photos.count)
        for photo in photos {
            let norm = photo.hash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !norm.isEmpty else { continue }
            allServerHashes.insert(norm)
            if photo.isProtectedOriginal {
                serverProtected.insert(norm)
            }
        }
        return syncProtectedMasterHashesFromServer(serverProtected, scopedToHashes: allServerHashes)
    }

    /// Records a live original `PHAsset.localIdentifier` that was verified/uploaded to the server,
    /// allowing Cloud browsing to fetch thumbnails/playback directly from Apple Photos without duplicating media.
    func markUploadedOriginal(assetId: String, masterHash: String) {
        let normMaster = masterHash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let cleanId = assetId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !normMaster.isEmpty, !cleanId.isEmpty else { return }
        lock.lock()
        uploadedOriginalAssetIds.insert(cleanId)
        if uploadedOriginalAssetToMaster[cleanId] != normMaster {
            uploadedOriginalAssetToMaster[cleanId] = normMaster
            defaults.set(uploadedOriginalAssetToMaster, forKey: uploadedOriginalAssetToMasterKey)
        }
        if assetOriginById[cleanId] == nil {
            assetOriginById[cleanId] = TrackedAssetOrigin.backedUpOriginal.rawValue
            defaults.set(assetOriginById, forKey: assetOriginByIdKey)
        }
        if uploadedOriginalMasterToAsset[normMaster] != cleanId {
            uploadedOriginalMasterToAsset[normMaster] = cleanId
            defaults.set(uploadedOriginalMasterToAsset, forKey: uploadedOriginalMasterToAssetKey)
        }
        lock.unlock()
    }

    /// Returns all locally tracked `backedUpOriginal` and `restoredOriginal` asset->serverHash mappings
    /// so "Re-verify Against Cloud" can batch-check them against `POST /api/check`.
    func allBackedUpAndRestoredAssetMappings() -> [(assetId: String, serverHash: String, origin: TrackedAssetOrigin)] {
        lock.lock()
        defer { lock.unlock() }
        var out: [(assetId: String, serverHash: String, origin: TrackedAssetOrigin)] = []
        var seen = Set<String>()

        for (assetId, rawMaster) in restoredAssetToMaster {
            let cleanId = assetId.trimmingCharacters(in: .whitespacesAndNewlines)
            let norm = rawMaster.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !cleanId.isEmpty, !norm.isEmpty, seen.insert(cleanId).inserted else { continue }
            out.append((cleanId, norm, .restoredOriginal))
        }
        for (assetId, rawMaster) in uploadedOriginalAssetToMaster {
            let cleanId = assetId.trimmingCharacters(in: .whitespacesAndNewlines)
            let norm = rawMaster.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !cleanId.isEmpty, !norm.isEmpty, seen.insert(cleanId).inserted else { continue }
            out.append((cleanId, norm, .backedUpOriginal))
        }
        for (rawMaster, assetId) in uploadedOriginalMasterToAsset {
            let cleanId = assetId.trimmingCharacters(in: .whitespacesAndNewlines)
            let norm = rawMaster.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !cleanId.isEmpty, !norm.isEmpty, seen.insert(cleanId).inserted else { continue }
            out.append((cleanId, norm, .backedUpOriginal))
        }
        return out
    }

    /// Safely clears stale local `backedUpOriginal` / `restoredOriginal` marks for items confirmed missing
    /// on the server during "Re-verify Against Cloud", without touching local files or `generatedProxy` entries.
    func clearStaleBackupMarks(assetIds targetIds: [String]) {
        let idSet = Set(targetIds.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty })
        guard !idSet.isEmpty else { return }
        lock.lock()
        var dirtyUploadedMap = false
        var dirtyUploadedAssetMap = false
        var dirtyRestoredIds = false
        var dirtyRestoredMap = false
        var dirtyRestoredMasters = false
        var dirtyOrigins = false
        var dirtyHandled = false

        for id in idSet {
            // Never unmark a generated compressed proxy (would re-upload tiny proxy as an original)
            if assetIds.contains(id) { continue }

            uploadedOriginalAssetIds.remove(id)
            if let oldMaster = uploadedOriginalAssetToMaster.removeValue(forKey: id) {
                dirtyUploadedAssetMap = true
                if autoHandledPhotosMasters.remove(oldMaster.lowercased()) != nil {
                    dirtyHandled = true
                }
            }
            if restoredAssetIds.remove(id) != nil {
                dirtyRestoredIds = true
            }
            if let restoredMaster = restoredAssetToMaster.removeValue(forKey: id) {
                dirtyRestoredMap = true
                let norm = restoredMaster.lowercased()
                if var list = restoredMasterToAssetIds[norm] {
                    list.removeAll { $0 == id }
                    if list.isEmpty {
                        restoredMasterToAssetIds.removeValue(forKey: norm)
                        if restoredMasterHashes.remove(norm) != nil {
                            dirtyRestoredMasters = true
                        }
                    } else {
                        restoredMasterToAssetIds[norm] = list
                    }
                }
            }
            if let origin = assetOriginById[id], origin != TrackedAssetOrigin.generatedProxy.rawValue {
                assetOriginById.removeValue(forKey: id)
                dirtyOrigins = true
            }
        }

        for (master, mappedId) in Array(uploadedOriginalMasterToAsset) where idSet.contains(mappedId) {
            uploadedOriginalMasterToAsset.removeValue(forKey: master)
            dirtyUploadedMap = true
            if autoHandledPhotosMasters.remove(master.lowercased()) != nil {
                dirtyHandled = true
            }
        }

        if dirtyUploadedMap { defaults.set(uploadedOriginalMasterToAsset, forKey: uploadedOriginalMasterToAssetKey) }
        if dirtyUploadedAssetMap { defaults.set(uploadedOriginalAssetToMaster, forKey: uploadedOriginalAssetToMasterKey) }
        if dirtyRestoredIds { defaults.set(Array(restoredAssetIds), forKey: restoredAssetIdsKey) }
        if dirtyRestoredMap { defaults.set(restoredAssetToMaster, forKey: restoredAssetToMasterKey) }
        if dirtyRestoredMasters { defaults.set(Array(restoredMasterHashes), forKey: restoredMastersKey) }
        if dirtyOrigins { defaults.set(assetOriginById, forKey: assetOriginByIdKey) }
        if dirtyHandled { defaults.set(Array(autoHandledPhotosMasters), forKey: autoHandledPhotosKey) }
        lock.unlock()
    }

    /// Returns `true` if `assetId` is a full-resolution original already verified/uploaded to the server.
    /// Used in Backup Only mode so originals kept on the phone are not repeatedly queued for upload.
    func isUploadedOriginal(assetId: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return uploadedOriginalAssetIds.contains(assetId)
    }

    /// Returns a live `PHAsset.localIdentifier` of an uploaded original still present in Apple Photos.
    func liveUploadedOriginalAssetId(forMasterHash masterHash: String) -> String? {
        let normMaster = masterHash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !normMaster.isEmpty else { return nil }
        lock.lock()
        let savedId = uploadedOriginalMasterToAsset[normMaster]
        lock.unlock()
        guard let savedId, !savedId.isEmpty else { return nil }
        let fetched = PHAsset.fetchAssets(withLocalIdentifiers: [savedId], options: nil)
        return fetched.firstObject?.localIdentifier
    }

    /// Pure in-memory O(1) lookup of candidate Apple Photos localIdentifiers for `masterHash`,
    /// ordered by priority: restored original -> still-present uploaded original -> local compressed proxy.
    func candidateGalleryAssetIds(forMasterHash masterHash: String) -> [String] {
        let normMaster = masterHash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !normMaster.isEmpty else { return [] }
        lock.lock()
        let ids = candidateGalleryAssetIdsLocked(normMaster: normMaster)
        lock.unlock()
        return ids
    }

    private func candidateGalleryAssetIdsLocked(normMaster: String) -> [String] {
        var orderedIds: [String] = []
        if let restoredIds = restoredMasterToAssetIds[normMaster] {
            for assetId in restoredIds where !assetId.isEmpty {
                orderedIds.append(assetId)
            }
        }
        if let origId = uploadedOriginalMasterToAsset[normMaster], !origId.isEmpty, !orderedIds.contains(origId) {
            orderedIds.append(origId)
        }
        if let proxyId = masterToAssetId[normMaster], !proxyId.isEmpty, !orderedIds.contains(proxyId) {
            orderedIds.append(proxyId)
        }
        return orderedIds
    }

    /// Resolves live `PHAsset`s for many `masterHashes` in ONE batched PhotoKit fetch
    /// instead of N separate XPC round-trips.
    func batchResolveLiveGalleryAssets(forMasterHashes masterHashes: [String]) -> [String: PHAsset] {
        let auth = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard auth == .authorized || auth == .limited, !masterHashes.isEmpty else { return [:] }

        var candidatesByHash: [String: [String]] = [:]
        candidatesByHash.reserveCapacity(masterHashes.count)
        var allUniqueIds = Set<String>()
        allUniqueIds.reserveCapacity(masterHashes.count)

        lock.lock()
        for rawHash in masterHashes {
            let norm = rawHash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !norm.isEmpty, candidatesByHash[norm] == nil else { continue }
            let ids = candidateGalleryAssetIdsLocked(normMaster: norm)
            if !ids.isEmpty {
                candidatesByHash[norm] = ids
                for id in ids {
                    allUniqueIds.insert(id)
                }
            }
        }
        lock.unlock()

        guard !allUniqueIds.isEmpty else { return [:] }

        let fetched = PHAsset.fetchAssets(withLocalIdentifiers: Array(allUniqueIds), options: nil)
        guard fetched.count > 0 else { return [:] }

        var assetsById: [String: PHAsset] = [:]
        assetsById.reserveCapacity(fetched.count)
        for i in 0..<fetched.count {
            let asset = fetched.object(at: i)
            assetsById[asset.localIdentifier] = asset
        }

        var resolved: [String: PHAsset] = [:]
        resolved.reserveCapacity(candidatesByHash.count)
        for (normHash, orderedIds) in candidatesByHash {
            for candidateId in orderedIds {
                if let asset = assetsById[candidateId] {
                    resolved[normHash] = asset
                    break
                }
            }
        }
        return resolved
    }

    /// Batch-commits reconciled proxy and uploaded-original mappings with a SINGLE UserDefaults flush
    /// instead of writing UserDefaults per item inside a large library loop.
    func batchRecordReconciledLinks(
        proxies: [(assetId: String, proxySha256: String, masterHash: String, originalName: String)],
        uploadedOriginals: [(assetId: String, masterHash: String)]
    ) {
        guard !proxies.isEmpty || !uploadedOriginals.isEmpty else { return }
        lock.lock()
        defer { lock.unlock() }

        var dirtyAssetIds = false
        var dirtyProxyHashes = false
        var dirtyAssetToMaster = false
        var dirtyMasterToAsset = false
        var dirtyAutoHandled = false
        var dirtyProxyHashToMaster = false
        var dirtyAssetToFilename = false
        var dirtyUploadedOriginals = false

        for item in proxies {
            let cleanId = item.assetId.trimmingCharacters(in: .whitespacesAndNewlines)
            let normMaster = item.masterHash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let normProxy = item.proxySha256.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !cleanId.isEmpty else { continue }

            if assetIds.insert(cleanId).inserted { dirtyAssetIds = true }
            if !normProxy.isEmpty && proxyHashes.insert(normProxy).inserted { dirtyProxyHashes = true }
            if !normMaster.isEmpty {
                if assetToMaster[cleanId] != normMaster {
                    assetToMaster[cleanId] = normMaster
                    dirtyAssetToMaster = true
                }
                if masterToAssetId[normMaster] != cleanId {
                    masterToAssetId[normMaster] = cleanId
                    dirtyMasterToAsset = true
                }
                if autoHandledPhotosMasters.insert(normMaster).inserted { dirtyAutoHandled = true }
                if !normProxy.isEmpty && proxyHashToMaster[normProxy] != normMaster {
                    proxyHashToMaster[normProxy] = normMaster
                    dirtyProxyHashToMaster = true
                }
            }
            if !item.originalName.isEmpty && assetToFilename[cleanId] != item.originalName {
                assetToFilename[cleanId] = item.originalName
                dirtyAssetToFilename = true
            }
        }

        var dirtyUploadedAssetMap = false
        for item in uploadedOriginals {
            let cleanId = item.assetId.trimmingCharacters(in: .whitespacesAndNewlines)
            let normMaster = item.masterHash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !cleanId.isEmpty, !normMaster.isEmpty else { continue }
            uploadedOriginalAssetIds.insert(cleanId)
            if uploadedOriginalAssetToMaster[cleanId] != normMaster {
                uploadedOriginalAssetToMaster[cleanId] = normMaster
                dirtyUploadedAssetMap = true
            }
            if uploadedOriginalMasterToAsset[normMaster] != cleanId {
                uploadedOriginalMasterToAsset[normMaster] = cleanId
                dirtyUploadedOriginals = true
            }
        }

        if dirtyAssetIds { defaults.set(Array(assetIds), forKey: assetIdsKey) }
        if dirtyProxyHashes { defaults.set(Array(proxyHashes), forKey: proxyHashesKey) }
        if dirtyAssetToMaster { defaults.set(assetToMaster, forKey: assetToMasterKey) }
        if dirtyMasterToAsset { defaults.set(masterToAssetId, forKey: masterToAssetKey) }
        if dirtyAutoHandled { defaults.set(Array(autoHandledPhotosMasters), forKey: autoHandledPhotosKey) }
        if dirtyProxyHashToMaster { defaults.set(proxyHashToMaster, forKey: proxyHashToMasterKey) }
        if dirtyAssetToFilename { defaults.set(assetToFilename, forKey: assetToFilenameKey) }
        if dirtyUploadedOriginals { defaults.set(uploadedOriginalMasterToAsset, forKey: uploadedOriginalMasterToAssetKey) }
        if dirtyUploadedAssetMap { defaults.set(uploadedOriginalAssetToMaster, forKey: uploadedOriginalAssetToMasterKey) }
    }

    /// Unified local `PHAsset` resolver for `masterHash`, checking:
    /// 1) restored/live original in Apple Photos, 2) still-live uploaded original, 3) compressed proxy in Apple Photos.
    /// Verifies existence via `PHAsset.fetchAssets(withLocalIdentifiers:options:)` and lazily prunes stale IDs
    /// when a user deletes an item from Apple Photos.
    func resolveLocalAsset(forMasterHash masterHash: String) -> PHAsset? {
        liveGalleryAsset(forMasterHash: masterHash)
    }

    /// Returns the best live `PHAsset` currently in Apple Photos for `masterHash`,
    /// preferring restored original -> still-present uploaded original -> local compressed proxy.
    func liveGalleryAsset(forMasterHash masterHash: String) -> PHAsset? {
        let auth = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard auth == .authorized || auth == .limited else { return nil }
        let orderedIds = candidateGalleryAssetIds(forMasterHash: masterHash)
        guard !orderedIds.isEmpty else { return nil }
        let fetched = PHAsset.fetchAssets(withLocalIdentifiers: orderedIds, options: nil)
        var byId: [String: PHAsset] = [:]
        for i in 0..<fetched.count {
            let a = fetched.object(at: i)
            byId[a.localIdentifier] = a
        }
        // Lazily prune any candidate IDs that no longer exist in Apple Photos
        let missingIds = orderedIds.filter { byId[$0] == nil }
        if !missingIds.isEmpty {
            pruneStaleAssetIds(missingIds, forMasterHash: masterHash)
        }
        guard !byId.isEmpty else { return nil }
        for candidateId in orderedIds {
            if let asset = byId[candidateId] {
                return asset
            }
        }
        return fetched.firstObject
    }

    private func pruneStaleAssetIds(_ staleIds: [String], forMasterHash masterHash: String) {
        let normMaster = masterHash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let staleSet = Set(staleIds)
        guard !staleSet.isEmpty else { return }

        lock.lock()
        var dirtyAssets = false
        var dirtyAssetToMaster = false
        var dirtyMasterToAsset = false
        var dirtyUploaded = false

        for id in staleSet {
            if assetIds.remove(id) != nil { dirtyAssets = true }
            if assetToMaster.removeValue(forKey: id) != nil { dirtyAssetToMaster = true }
            proxySizeBytesByAsset.removeValue(forKey: id)
            uploadedOriginalAssetIds.remove(id)
            if uploadedOriginalAssetToMaster.removeValue(forKey: id) != nil { dirtyUploaded = true }
        }
        if !normMaster.isEmpty {
            if let mappedProxy = masterToAssetId[normMaster], staleSet.contains(mappedProxy) {
                masterToAssetId.removeValue(forKey: normMaster)
                dirtyMasterToAsset = true
            }
            if let mappedOrig = uploadedOriginalMasterToAsset[normMaster], staleSet.contains(mappedOrig) {
                uploadedOriginalMasterToAsset.removeValue(forKey: normMaster)
                dirtyUploaded = true
            }
        }

        if dirtyAssets { defaults.set(Array(assetIds), forKey: assetIdsKey) }
        if dirtyAssetToMaster { defaults.set(assetToMaster, forKey: assetToMasterKey) }
        if dirtyMasterToAsset { defaults.set(masterToAssetId, forKey: masterToAssetKey) }
        if dirtyUploaded {
            defaults.set(uploadedOriginalMasterToAsset, forKey: uploadedOriginalMasterToAssetKey)
            defaults.set(uploadedOriginalAssetToMaster, forKey: uploadedOriginalAssetToMasterKey)
        }
        if dirtyAssets || dirtyAssetToMaster || dirtyMasterToAsset {
            recomputeCachedSpaceSavedLocked()
        }
        lock.unlock()
    }

    func hasAnyLiveGalleryAsset(forMasterHash masterHash: String) -> Bool {
        liveGalleryAsset(forMasterHash: masterHash) != nil
    }

    private func postSpaceSavedNotification() {
        DispatchQueue.main.async {
            NotificationCenter.default.post(name: .photoHubSpaceSavedDidChange, object: nil)
        }
    }

    private func recomputeCachedSpaceSavedLocked() {
        var entries: [TrackedProxySizeEntry] = []
        entries.reserveCapacity(assetToMaster.count)
        for (assetId, rawMaster) in assetToMaster {
            let normMaster = rawMaster.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !normMaster.isEmpty else { continue }
            let isProtected = restoredMasterHashes.contains(normMaster) || restoredAssetIds.contains(assetId)
            entries.append(
                TrackedProxySizeEntry(
                    masterHash: normMaster,
                    masterSizeBytes: masterSizeBytesByHash[normMaster] ?? 0,
                    localProxySizeBytes: proxySizeBytesByAsset[assetId] ?? 0,
                    isProtected: isProtected,
                    existsOnDevice: true
                )
            )
        }
        let total = SpaceSavedCalculator.computeSpaceSavedBytes(entries)
        cachedReconciledSpaceSavedBytes = total
        defaults.set(NSNumber(value: total), forKey: reconciledSavedBytesKey)
    }

    /// Reconciles on-device space saved using storage-node original sizes minus live `PHAsset`
    /// local proxy byte sizes, excluding restored/protected items and self-healing missing master sizes.
    @discardableResult
    func reconcileSpaceSaved(withServerPhotos serverPhotos: [ServerPhoto]) -> Int64 {
        var serverByHash: [String: ServerPhoto] = [:]
        serverByHash.reserveCapacity(serverPhotos.count)
        for photo in serverPhotos {
            let norm = photo.hash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if !norm.isEmpty { serverByHash[norm] = photo }
        }

        lock.lock()
        let trackedSnapshot = Array(assetToMaster)
        lock.unlock()

        let trackedIds = trackedSnapshot.map(\.key)
        var liveSizeByAsset: [String: Int64] = [:]
        if !trackedIds.isEmpty {
            let auth = PHPhotoLibrary.authorizationStatus(for: .readWrite)
            if auth == .authorized || auth == .limited {
                let fetched = PHAsset.fetchAssets(withLocalIdentifiers: trackedIds, options: nil)
                for i in 0..<fetched.count {
                    let asset = fetched.object(at: i)
                    let resources = PHAssetResource.assetResources(for: asset)
                    var sizeBytes: Int64 = 0
                    for res in resources {
                        if let sz = (res.value(forKey: "fileSize") as? NSNumber)?.int64Value, sz > 0 {
                            sizeBytes += sz
                        }
                    }
                    liveSizeByAsset[asset.localIdentifier] = sizeBytes
                }
            }
        }

        lock.lock()
        var masterDirty = false
        var proxyDirty = false
        var entries: [TrackedProxySizeEntry] = []
        entries.reserveCapacity(trackedSnapshot.count)

        for (assetId, rawMaster) in trackedSnapshot {
            let normMaster = rawMaster.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !normMaster.isEmpty else { continue }
            let serverPhoto = serverByHash[normMaster]
            if let serverPhoto, serverPhoto.size > 0, masterSizeBytesByHash[normMaster] != serverPhoto.size {
                masterSizeBytesByHash[normMaster] = serverPhoto.size
                masterDirty = true
            }
            let liveSize = liveSizeByAsset[assetId]
            let existsOnDevice = liveSize != nil
            if let liveSize, liveSize >= 0, proxySizeBytesByAsset[assetId] != liveSize {
                proxySizeBytesByAsset[assetId] = liveSize
                proxyDirty = true
            }
            let isProtected = restoredMasterHashes.contains(normMaster)
                || restoredAssetIds.contains(assetId)
                || (serverPhoto?.keepOriginalOnDevice == true)
            let masterBytes = masterSizeBytesByHash[normMaster] ?? serverPhoto?.size ?? 0
            let proxyBytes = liveSize ?? proxySizeBytesByAsset[assetId] ?? 0
            entries.append(
                TrackedProxySizeEntry(
                    masterHash: normMaster,
                    masterSizeBytes: masterBytes,
                    localProxySizeBytes: proxyBytes,
                    isProtected: isProtected,
                    existsOnDevice: existsOnDevice
                )
            )
        }

        if masterDirty {
            defaults.set(masterSizeBytesByHash.mapValues { NSNumber(value: $0) }, forKey: masterSizeBytesKey)
        }
        if proxyDirty {
            defaults.set(proxySizeBytesByAsset.mapValues { NSNumber(value: $0) }, forKey: proxySizeBytesKey)
        }

        let total = SpaceSavedCalculator.computeSpaceSavedBytes(entries)
        cachedReconciledSpaceSavedBytes = total
        defaults.set(NSNumber(value: total), forKey: reconciledSavedBytesKey)
        lock.unlock()

        postSpaceSavedNotification()
        return total
    }

    // MARK: - Apple Photos Native Favorites Sync State

    func syncedAppleFavoriteState(forMasterHash masterHash: String) -> Bool? {
        let norm = masterHash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !norm.isEmpty else { return nil }
        lock.lock()
        defer { lock.unlock() }
        return syncedAppleFavoriteByMasterHash[norm]
    }

    func recordSyncedAppleFavorite(masterHash: String, isFavorite: Bool) {
        let norm = masterHash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !norm.isEmpty else { return }
        lock.lock()
        if syncedAppleFavoriteByMasterHash[norm] != isFavorite {
            syncedAppleFavoriteByMasterHash[norm] = isFavorite
            defaults.set(syncedAppleFavoriteByMasterHash, forKey: syncedAppleFavoriteKey)
        }
        lock.unlock()
    }

    func recordSyncedAppleFavorites(_ updates: [(masterHash: String, isFavorite: Bool)]) {
        guard !updates.isEmpty else { return }
        lock.lock()
        var dirty = false
        for (masterHash, isFavorite) in updates {
            let norm = masterHash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !norm.isEmpty else { continue }
            if syncedAppleFavoriteByMasterHash[norm] != isFavorite {
                syncedAppleFavoriteByMasterHash[norm] = isFavorite
                dirty = true
            }
        }
        if dirty {
            defaults.set(syncedAppleFavoriteByMasterHash, forKey: syncedAppleFavoriteKey)
        }
        lock.unlock()
    }

    /// Returns all tracked master hashes mapped to their known Apple Photos `PHAsset.localIdentifier`s
    /// (covering compressed proxies, uploaded originals, and restored originals).
    func allTrackedMasterToAssetIds() -> [String: [String]] {
        lock.lock()
        defer { lock.unlock() }
        var out: [String: [String]] = [:]
        func append(_ id: String, for master: String) {
            let normMaster = master.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !normMaster.isEmpty, !id.isEmpty else { return }
            var list = out[normMaster] ?? []
            if !list.contains(id) {
                list.append(id)
                out[normMaster] = list
            }
        }
        for (master, assetId) in masterToAssetId {
            append(assetId, for: master)
        }
        for (assetId, master) in assetToMaster {
            append(assetId, for: master)
        }
        for (master, assetId) in uploadedOriginalMasterToAsset {
            append(assetId, for: master)
        }
        for (master, ids) in restoredMasterToAssetIds {
            for id in ids {
                append(id, for: master)
            }
        }
        return out
    }

    func clearAll() {
        lock.lock()
        defer { lock.unlock() }
        assetIds.removeAll()
        proxyHashes.removeAll()
        assetToMaster.removeAll()
        assetToFilename.removeAll()
        proxyHashToMaster.removeAll()
        masterToAssetId.removeAll()
        autoHandledPhotosMasters.removeAll()
        restoredAssetIds.removeAll()
        restoredMasterHashes.removeAll()
        restoredAssetToMaster.removeAll()
        restoredMasterToAssetIds.removeAll()
        uploadedOriginalMasterToAsset.removeAll()
        uploadedOriginalAssetIds.removeAll()
        pendingProtectionSyncMasters.removeAll()
        masterSizeBytesByHash.removeAll()
        proxySizeBytesByAsset.removeAll()
        cachedReconciledSpaceSavedBytes = 0
        syncedAppleFavoriteByMasterHash.removeAll()
        defaults.removeObject(forKey: assetIdsKey)
        defaults.removeObject(forKey: proxyHashesKey)
        defaults.removeObject(forKey: assetToMasterKey)
        defaults.removeObject(forKey: assetToFilenameKey)
        defaults.removeObject(forKey: proxyHashToMasterKey)
        defaults.removeObject(forKey: masterToAssetKey)
        defaults.removeObject(forKey: autoHandledPhotosKey)
        defaults.removeObject(forKey: restoredAssetIdsKey)
        defaults.removeObject(forKey: restoredMastersKey)
        defaults.removeObject(forKey: restoredAssetToMasterKey)
        defaults.removeObject(forKey: uploadedOriginalMasterToAssetKey)
        defaults.removeObject(forKey: pendingProtectionSyncKey)
        defaults.removeObject(forKey: masterSizeBytesKey)
        defaults.removeObject(forKey: proxySizeBytesKey)
        defaults.removeObject(forKey: reconciledSavedBytesKey)
        defaults.removeObject(forKey: syncedAppleFavoriteKey)
    }
}
