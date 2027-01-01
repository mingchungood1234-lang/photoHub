import CryptoKit
import Darwin
import Foundation
import Security

enum APIClientError: LocalizedError {
    case invalidServerURL
    case httpError(Int, String)
    case homeNodeOffline(String)
    case stagingBufferFull(String)
    case checksumNotConfirmed(String)
    case invalidResponse

    var isTransientPauseableStorageError: Bool {
        switch self {
        case .homeNodeOffline, .stagingBufferFull:
            return true
        case .httpError(let code, _):
            return code == 503 || code == 507
        default:
            return false
        }
    }

    var errorDescription: String? {
        switch self {
        case .invalidServerURL:
            return "Cloud connection isn't configured in this build."
        case .httpError(let code, let message):
            if code == 413 {
                return "This file is too large for this connection. Connect via your direct home/Tailscale route or split into smaller parts."
            }
            if code == 503 {
                return "Home storage is offline. Uploads are paused to keep your photos safe and will retry when it's back online."
            }
            if code == 507 {
                return "Upload queue is busy right now. Wait a few minutes and try again."
            }
            return "Server returned HTTP \(code): \(message)"
        case .homeNodeOffline:
            return "Home storage is offline. Uploads are paused to keep your photos safe and will retry when it's back online."
        case .stagingBufferFull:
            return "Upload queue is busy right now. Wait a few minutes and try again."
        case .checksumNotConfirmed(let detail):
            return "Cloud couldn't verify the uploaded file (\(detail))."
        case .invalidResponse:
            return "Unexpected response from photoHub Cloud."
        }
    }
}

struct HealthResponse: Decodable {
    let success: Bool
    let status: String
    let indexedPhotos: Int
    let s3Enabled: Bool?
}

struct AuthUserProfile: Decodable {
    let email: String
    let name: String
    let folderName: String
}

struct ClientConfigResponse: Decodable, Sendable {
    let success: Bool
    let gatewayUrl: String?
    let fallbackGatewayUrls: [String]?
    let serverUrl: String?
    let s3Enabled: Bool?
}

struct GoogleExchangeResponse: Decodable {
    let success: Bool
    let token: String
    let gatewayUrl: String?
    let serverUrl: String
    let nodeId: String?
    let user: AuthUserProfile
}

struct AuthResolveUser: Decodable {
    let email: String?
    let name: String?
    let folderName: String?
}

struct AuthResolveResponse: Decodable {
    let success: Bool
    let gatewayUrl: String?
    let serverUrl: String
    let nodeId: String?
    let refreshedToken: String?
    let user: AuthResolveUser?
}

struct WhoAmIResponse: Decodable {
    let success: Bool
    let userFolder: String?
    let email: String?
    let name: String?
    let nodeId: String?
    let gatewayUrl: String?
    let serverUrl: String?
    let indexedPhotos: Int
    let s3Enabled: Bool?
    let plan: String?
    let storage: ServerStorageInfo?
}

struct ServerPhoto: Codable, Identifiable, Hashable, Sendable {
    let hash: String
    let originalName: String
    let size: Int64
    let photoDate: String
    let takenAt: String?
    let uploadedAt: String
    let savedPath: String
    let hasProxy: Bool?
    let hasPreview: Bool?
    let proxyHash: String?
    let proxySize: Int64?
    let hasVideoProxy: Bool?
    let videoProxySize: Int64?
    let keepOriginalOnDevice: Bool?
    var isFavorite: Bool? = nil
    var deletedAt: String? = nil
    var daysRemaining: Int? = nil
    var cameraModel: String? = nil
    var gpsLat: Double? = nil
    var gpsLng: Double? = nil
    var locationLabel: String? = nil
    var albumIds: [String]? = nil
    var hasOriginal: Bool? = nil
    var isProxiedOnDevice: Bool? = nil
    var createdAt: String? = nil
    var hasDeviceProxy: Bool? = nil
    var deviceProxySize: Int64? = nil
    var deviceProxyMime: String? = nil
    var mediaType: String? = nil
    var originalFilename: String? = nil
    var isLivePhoto: Bool? = nil
    var pairedVideoHash: String? = nil
    var pairedVideoSize: Int64? = nil
    var isMotionPhoto: Bool? = nil
    var motionPhotoFormat: String? = nil
    var storageState: String? = nil
    var safeToDeleteLocal: Bool? = nil

    private enum CodingKeys: String, CodingKey {
        case hash, originalName, originalFilename, mediaType, size, photoDate, takenAt, uploadedAt, savedPath
        case hasProxy, hasPreview, proxyHash, proxySize, hasVideoProxy, videoProxySize
        case keepOriginalOnDevice, isFavorite, deletedAt, daysRemaining
        case cameraModel, gpsLat, gpsLng, locationLabel, albumIds
        case hasOriginal, isProxiedOnDevice, createdAt
        case hasDeviceProxy, deviceProxySize, deviceProxyMime, isLivePhoto, pairedVideoHash, pairedVideoSize
        case isMotionPhoto, motionPhotoFormat, storageState, safeToDeleteLocal
    }

    init(
        hash: String,
        originalName: String,
        size: Int64,
        photoDate: String,
        takenAt: String?,
        uploadedAt: String,
        savedPath: String,
        hasProxy: Bool?,
        hasPreview: Bool?,
        proxyHash: String?,
        proxySize: Int64?,
        hasVideoProxy: Bool?,
        videoProxySize: Int64?,
        keepOriginalOnDevice: Bool?,
        isFavorite: Bool? = nil,
        deletedAt: String? = nil,
        daysRemaining: Int? = nil,
        cameraModel: String? = nil,
        gpsLat: Double? = nil,
        gpsLng: Double? = nil,
        locationLabel: String? = nil,
        albumIds: [String]? = nil,
        hasOriginal: Bool? = nil,
        isProxiedOnDevice: Bool? = nil,
        createdAt: String? = nil,
        hasDeviceProxy: Bool? = nil,
        deviceProxySize: Int64? = nil,
        deviceProxyMime: String? = nil,
        mediaType: String? = nil,
        originalFilename: String? = nil,
        isLivePhoto: Bool? = nil,
        pairedVideoHash: String? = nil,
        pairedVideoSize: Int64? = nil,
        isMotionPhoto: Bool? = nil,
        motionPhotoFormat: String? = nil,
        storageState: String? = nil,
        safeToDeleteLocal: Bool? = nil
    ) {
        self.hash = hash
        self.originalName = originalName
        self.size = size
        self.photoDate = photoDate
        self.takenAt = takenAt
        self.uploadedAt = uploadedAt
        self.savedPath = savedPath
        self.hasProxy = hasProxy
        self.hasPreview = hasPreview
        self.proxyHash = proxyHash
        self.proxySize = proxySize
        self.hasVideoProxy = hasVideoProxy
        self.videoProxySize = videoProxySize
        self.keepOriginalOnDevice = keepOriginalOnDevice
        self.isFavorite = isFavorite
        self.deletedAt = deletedAt
        self.daysRemaining = daysRemaining
        self.cameraModel = cameraModel
        self.gpsLat = gpsLat
        self.gpsLng = gpsLng
        self.locationLabel = locationLabel
        self.albumIds = albumIds
        self.hasOriginal = hasOriginal
        self.isProxiedOnDevice = isProxiedOnDevice
        self.createdAt = createdAt
        self.hasDeviceProxy = hasDeviceProxy
        self.deviceProxySize = deviceProxySize
        self.deviceProxyMime = deviceProxyMime
        self.mediaType = mediaType
        self.originalFilename = originalFilename
        self.isLivePhoto = isLivePhoto
        self.pairedVideoHash = pairedVideoHash
        self.pairedVideoSize = pairedVideoSize
        self.isMotionPhoto = isMotionPhoto
        self.motionPhotoFormat = motionPhotoFormat
        self.storageState = storageState
        self.safeToDeleteLocal = safeToDeleteLocal
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rawHash = (try? c.decodeIfPresent(String.self, forKey: .hash))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !rawHash.isEmpty else {
            throw DecodingError.dataCorruptedError(forKey: .hash, in: c, debugDescription: "Missing or empty ServerPhoto.hash")
        }
        self.hash = rawHash
        self.originalName = (try? c.decodeIfPresent(String.self, forKey: .originalName)) ?? ""
        if let v = try? c.decodeIfPresent(Int64.self, forKey: .size) {
            self.size = v
        } else if let v = try? c.decodeIfPresent(Double.self, forKey: .size) {
            self.size = Int64(v)
        } else if let s = try? c.decodeIfPresent(String.self, forKey: .size), let v = Int64(s) {
            self.size = v
        } else {
            self.size = 0
        }
        self.photoDate = (try? c.decodeIfPresent(String.self, forKey: .photoDate)) ?? ""
        self.takenAt = try? c.decodeIfPresent(String.self, forKey: .takenAt)
        self.uploadedAt = (try? c.decodeIfPresent(String.self, forKey: .uploadedAt)) ?? ""
        self.savedPath = (try? c.decodeIfPresent(String.self, forKey: .savedPath)) ?? ""
        self.hasProxy = try? c.decodeIfPresent(Bool.self, forKey: .hasProxy)
        self.hasPreview = try? c.decodeIfPresent(Bool.self, forKey: .hasPreview)
        self.proxyHash = try? c.decodeIfPresent(String.self, forKey: .proxyHash)
        self.proxySize = try? c.decodeIfPresent(Int64.self, forKey: .proxySize)
        self.hasVideoProxy = try? c.decodeIfPresent(Bool.self, forKey: .hasVideoProxy)
        self.videoProxySize = try? c.decodeIfPresent(Int64.self, forKey: .videoProxySize)
        self.keepOriginalOnDevice = try? c.decodeIfPresent(Bool.self, forKey: .keepOriginalOnDevice)
        self.isFavorite = try? c.decodeIfPresent(Bool.self, forKey: .isFavorite)
        self.deletedAt = try? c.decodeIfPresent(String.self, forKey: .deletedAt)
        self.daysRemaining = try? c.decodeIfPresent(Int.self, forKey: .daysRemaining)
        self.cameraModel = try? c.decodeIfPresent(String.self, forKey: .cameraModel)
        self.gpsLat = try? c.decodeIfPresent(Double.self, forKey: .gpsLat)
        self.gpsLng = try? c.decodeIfPresent(Double.self, forKey: .gpsLng)
        self.locationLabel = try? c.decodeIfPresent(String.self, forKey: .locationLabel)
        self.albumIds = try? c.decodeIfPresent([String].self, forKey: .albumIds)
        self.hasOriginal = try? c.decodeIfPresent(Bool.self, forKey: .hasOriginal)
        self.isProxiedOnDevice = try? c.decodeIfPresent(Bool.self, forKey: .isProxiedOnDevice)
        self.createdAt = try? c.decodeIfPresent(String.self, forKey: .createdAt)
        self.hasDeviceProxy = try? c.decodeIfPresent(Bool.self, forKey: .hasDeviceProxy)
        self.deviceProxySize = try? c.decodeIfPresent(Int64.self, forKey: .deviceProxySize)
        self.deviceProxyMime = try? c.decodeIfPresent(String.self, forKey: .deviceProxyMime)
        self.mediaType = try? c.decodeIfPresent(String.self, forKey: .mediaType)
        self.originalFilename = try? c.decodeIfPresent(String.self, forKey: .originalFilename)
        self.isLivePhoto = try? c.decodeIfPresent(Bool.self, forKey: .isLivePhoto)
        self.pairedVideoHash = try? c.decodeIfPresent(String.self, forKey: .pairedVideoHash)
        self.pairedVideoSize = try? c.decodeIfPresent(Int64.self, forKey: .pairedVideoSize)
        self.isMotionPhoto = try? c.decodeIfPresent(Bool.self, forKey: .isMotionPhoto)
        self.motionPhotoFormat = try? c.decodeIfPresent(String.self, forKey: .motionPhotoFormat)
        self.storageState = try? c.decodeIfPresent(String.self, forKey: .storageState)
        self.safeToDeleteLocal = try? c.decodeIfPresent(Bool.self, forKey: .safeToDeleteLocal)
    }

    var id: String { hash }

    var isLivePhotoAsset: Bool {
        isLivePhoto == true && !(pairedVideoHash ?? "").isEmpty
    }

    var isMotionPhotoAsset: Bool {
        isMotionPhoto == true
    }

    var isProtectedOriginal: Bool {
        keepOriginalOnDevice == true
    }

    var isFavorited: Bool {
        isFavorite == true
    }

    var isTrashed: Bool {
        if let deletedAt, !deletedAt.isEmpty { return true }
        return false
    }

    var isVideo: Bool {
        let ext = URL(fileURLWithPath: originalName).pathExtension.lowercased()
        return ["mov", "mp4", "m4v", "3gp", "avi"].contains(ext)
    }

    var needsProxy: Bool {
        (hasProxy != true) || (hasPreview == false)
    }

    /// Canonical `YYYY-MM-DD` calendar day key: strictly prefers `photoDate`, then `savedPath` date folder,
    /// and falls back to local calendar day from `takenAt` / `uploadedAt` only if `photoDate` is absent.
    var canonicalDayKey: String? {
        let trimmedPhotoDate = photoDate.trimmingCharacters(in: .whitespacesAndNewlines)
        if Self.isValidYmdString(trimmedPhotoDate) {
            return trimmedPhotoDate
        }
        if let pathDay = Self.parseDayKeyFromSavedPath(savedPath) {
            return pathDay
        }
        if let fallbackDate = Self.parseDate(takenAt) ?? Self.parseDate(uploadedAt) {
            let comps = Calendar.current.dateComponents([.year, .month, .day], from: fallbackDate)
            if let y = comps.year, let m = comps.month, let d = comps.day {
                return String(format: "%04d-%02d-%02d", y, m, d)
            }
        }
        return nil
    }

    /// Local-calendar noon `Date` representing `canonicalDayKey` (never shifted by UTC).
    var canonicalLocalDayDate: Date? {
        guard let key = canonicalDayKey else { return nil }
        return Self.parseLocalNoonDate(fromYmd: key)
    }

    /// Timestamp used for intra-day chronological sorting (`createdAt` -> `takenAt` -> `uploadedAt` -> `canonicalLocalDayDate`).
    var intraDaySortDate: Date? {
        Self.parseDate(createdAt) ?? Self.parseDate(takenAt) ?? Self.parseDate(uploadedAt) ?? canonicalLocalDayDate
    }

    /// Lock-free numeric sort key (`timeIntervalSince1970`) for O(N) precomputation before timeline sorting.
    var sortTimestamp: TimeInterval {
        if let d = intraDaySortDate {
            return d.timeIntervalSince1970
        }
        return -.greatestFiniteMagnitude
    }

    /// Safe detail display date: returns exact `takenAt` / `createdAt` when its local day agrees with `photoDate`
    /// (or when `photoDate` is absent). Returns `nil` if no exact capture timestamp exists (never falls back to
    /// `uploadedAt` or noon `canonicalLocalDayDate`) so undated photos never display fake upload or 12:00 PM times.
    var safeDetailDisplayDate: Date? {
        guard let exact = Self.parseDate(takenAt) ?? Self.parseDate(createdAt) else {
            return nil
        }
        if let dayKey = canonicalDayKey {
            let comps = Calendar.current.dateComponents([.year, .month, .day], from: exact)
            if let y = comps.year, let m = comps.month, let d = comps.day {
                let exactDayKey = String(format: "%04d-%02d-%02d", y, m, d)
                if exactDayKey != dayKey {
                    return nil
                }
            }
        }
        return exact
    }

    private static let detailFormatterLock = NSLock()
    private static let detailDateTimeFormatter: DateFormatter = {
        let f = DateFormatter()
        f.timeZone = TimeZone.current
        f.dateStyle = .medium
        f.timeStyle = .short
        return f
    }()

    private static let detailDateOnlyFormatter: DateFormatter = {
        let f = DateFormatter()
        f.timeZone = TimeZone.current
        f.dateStyle = .medium
        f.timeStyle = .none
        return f
    }()

    /// Human-readable detail timestamp in `TimeZone.current`:
    /// shows date + time when an exact capture timestamp exists, or date-only (never fake 12:00 PM / upload time).
    /// NOTE: Always compute dates BEFORE acquiring `detailFormatterLock` so locks can never nest.
    var formattedDetailTimestamp: String {
        if let exact = safeDetailDisplayDate {
            Self.detailFormatterLock.lock()
            let formatted = Self.detailDateTimeFormatter.string(from: exact)
            Self.detailFormatterLock.unlock()
            return formatted
        }
        if let dayDate = canonicalLocalDayDate {
            Self.detailFormatterLock.lock()
            let formatted = Self.detailDateOnlyFormatter.string(from: dayDate)
            Self.detailFormatterLock.unlock()
            return formatted
        }
        return photoDate.isEmpty ? "Undated" : photoDate
    }

    var parsedCreationDate: Date? {
        if let exact = safeDetailDisplayDate {
            return exact
        }
        return canonicalLocalDayDate
            ?? Self.parseDate(createdAt)
            ?? Self.parseDate(takenAt)
            ?? Self.parseDate(uploadedAt)
    }

    private static let pathDayRegex = try? NSRegularExpression(
        pattern: #"(?:^|/)(\d{4})[-_/](\d{2})[-_/](\d{2})(?:/|$)"#
    )

    private static func isValidYmdString(_ str: String) -> Bool {
        let bytes = Array(str.utf8)
        guard bytes.count == 10, bytes[4] == 45, bytes[7] == 45 else { return false }
        guard let y = parseAsciiInt(bytes, start: 0, count: 4),
              let m = parseAsciiInt(bytes, start: 5, count: 2),
              let d = parseAsciiInt(bytes, start: 8, count: 2),
              (1970...2100).contains(y),
              (1...12).contains(m),
              (1...31).contains(d) else {
            return false
        }
        return true
    }

    private static func parseAsciiInt(_ bytes: [UInt8], start: Int, count: Int) -> Int? {
        guard start >= 0, start + count <= bytes.count else { return nil }
        var value = 0
        for i in start..<(start + count) {
            let b = bytes[i]
            guard b >= 48 && b <= 57 else { return nil }
            value = value * 10 + Int(b - 48)
        }
        return value
    }

    private static func parseLocalNoonDate(fromYmd ymd: String) -> Date? {
        let bytes = Array(ymd.utf8)
        guard bytes.count == 10, bytes[4] == 45, bytes[7] == 45,
              let y = parseAsciiInt(bytes, start: 0, count: 4),
              let m = parseAsciiInt(bytes, start: 5, count: 2),
              let d = parseAsciiInt(bytes, start: 8, count: 2) else {
            return nil
        }
        var comps = DateComponents()
        comps.year = y
        comps.month = m
        comps.day = d
        comps.hour = 12
        comps.minute = 0
        comps.second = 0
        return Calendar.current.date(from: comps)
    }

    private static func parseDayKeyFromSavedPath(_ savedPath: String) -> String? {
        guard let regex = pathDayRegex else { return nil }
        let norm = savedPath.replacingOccurrences(of: "\\", with: "/")
        let nsRange = NSRange(norm.startIndex..<norm.endIndex, in: norm)
        guard let match = regex.firstMatch(in: norm, range: nsRange),
              match.numberOfRanges >= 4,
              let rY = Range(match.range(at: 1), in: norm),
              let rM = Range(match.range(at: 2), in: norm),
              let rD = Range(match.range(at: 3), in: norm) else {
            return nil
        }
        let candidate = "\(norm[rY])-\(norm[rM])-\(norm[rD])"
        return isValidYmdString(candidate) ? candidate : nil
    }

    /// Lock-free, zero-allocation ISO-8601 and `YYYY-MM-DD` parser using POSIX `timegm`.
    /// Supports `YYYY-MM-DDTHH:MM:SS(.frac)?(Z|±HH:MM|±HHMM)` and `YYYY-MM-DD`.
    private static func parseDate(_ raw: String?) -> Date? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let bytes = Array(trimmed.utf8)
        let n = bytes.count

        // Fast path: `YYYY-MM-DD` (local calendar noon)
        if n == 10 {
            return parseLocalNoonDate(fromYmd: trimmed)
        }

        // Fast path: ISO-8601 `YYYY-MM-DD[T| ]HH:MM:SS...`
        guard n >= 19,
              bytes[4] == 45, bytes[7] == 45,
              (bytes[10] == 84 || bytes[10] == 116 || bytes[10] == 32), // 'T', 't', or ' '
              bytes[13] == 58, bytes[16] == 58,
              let y = parseAsciiInt(bytes, start: 0, count: 4),
              let mo = parseAsciiInt(bytes, start: 5, count: 2),
              let d = parseAsciiInt(bytes, start: 8, count: 2),
              let hh = parseAsciiInt(bytes, start: 11, count: 2),
              let mm = parseAsciiInt(bytes, start: 14, count: 2),
              let ss = parseAsciiInt(bytes, start: 17, count: 2),
              (1970...2100).contains(y), (1...12).contains(mo), (1...31).contains(d),
              (0...23).contains(hh), (0...59).contains(mm), (0...60).contains(ss) else {
            return nil
        }

        var idx = 19
        var fractionalSeconds: Double = 0
        if idx < n && (bytes[idx] == 46 || bytes[idx] == 44) { // '.' or ','
            idx += 1
            var scale = 0.1
            while idx < n && bytes[idx] >= 48 && bytes[idx] <= 57 {
                fractionalSeconds += Double(bytes[idx] - 48) * scale
                scale *= 0.1
                idx += 1
            }
        }

        var tzOffsetSeconds: Int = 0
        var hasTimezone = false
        if idx < n {
            let c = bytes[idx]
            if c == 90 || c == 122 { // 'Z' or 'z'
                hasTimezone = true
            } else if c == 43 || c == 45 { // '+' or '-'
                let sign = (c == 43) ? 1 : -1
                idx += 1
                if idx + 5 <= n && bytes[idx + 2] == 58,
                   let tzH = parseAsciiInt(bytes, start: idx, count: 2),
                   let tzM = parseAsciiInt(bytes, start: idx + 3, count: 2) {
                    tzOffsetSeconds = sign * (tzH * 3600 + tzM * 60)
                    hasTimezone = true
                } else if idx + 4 <= n,
                          let tzH = parseAsciiInt(bytes, start: idx, count: 2),
                          let tzM = parseAsciiInt(bytes, start: idx + 2, count: 2) {
                    tzOffsetSeconds = sign * (tzH * 3600 + tzM * 60)
                    hasTimezone = true
                } else if idx + 2 <= n,
                          let tzH = parseAsciiInt(bytes, start: idx, count: 2) {
                    tzOffsetSeconds = sign * (tzH * 3600)
                    hasTimezone = true
                }
            }
        }

        if hasTimezone {
            var t = tm()
            t.tm_year = Int32(y - 1900)
            t.tm_mon = Int32(mo - 1)
            t.tm_mday = Int32(d)
            t.tm_hour = Int32(hh)
            t.tm_min = Int32(mm)
            t.tm_sec = Int32(ss)
            let epoch = timegm(&t)
            return Date(timeIntervalSince1970: Double(epoch) - Double(tzOffsetSeconds) + fractionalSeconds)
        } else {
            var comps = DateComponents()
            comps.year = y
            comps.month = mo
            comps.day = d
            comps.hour = hh
            comps.minute = mm
            comps.second = ss
            guard let base = Calendar.current.date(from: comps) else { return nil }
            return fractionalSeconds > 0 ? base.addingTimeInterval(fractionalSeconds) : base
        }
    }
}

/// Decodes a JSON array lossily: malformed individual elements are skipped and logged
/// instead of failing the entire page decode.
struct LossyDecodableArray<Element: Decodable>: Decodable {
    let elements: [Element]

    private struct AnyDecodable: Decodable {}

    init(from decoder: Decoder) throws {
        var container = try decoder.unkeyedContainer()
        var decoded: [Element] = []
        if let count = container.count {
            decoded.reserveCapacity(count)
        }
        while !container.isAtEnd {
            do {
                let element = try container.decode(Element.self)
                decoded.append(element)
            } catch {
                print("[PhotoHubAPI] Skipping malformed \(Element.self) entry: \(error)")
                _ = try? container.decode(AnyDecodable.self)
            }
        }
        self.elements = decoded
    }
}

private struct ServerPhotosResponse: Decodable {
    let success: Bool
    let total: Int
    let hasMore: Bool?
    let trashCount: Int?
    let protectedCount: Int?
    let favoriteCount: Int?
    let photos: [ServerPhoto]

    private enum CodingKeys: String, CodingKey {
        case success, total, hasMore, trashCount, protectedCount, favoriteCount, photos
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.success = (try? c.decodeIfPresent(Bool.self, forKey: .success)) ?? true
        let lossy = (try? c.decodeIfPresent(LossyDecodableArray<ServerPhoto>.self, forKey: .photos))
        self.photos = lossy?.elements ?? []
        self.total = (try? c.decodeIfPresent(Int.self, forKey: .total)) ?? self.photos.count
        self.hasMore = try? c.decodeIfPresent(Bool.self, forKey: .hasMore)
        self.trashCount = try? c.decodeIfPresent(Int.self, forKey: .trashCount)
        self.protectedCount = try? c.decodeIfPresent(Int.self, forKey: .protectedCount)
        self.favoriteCount = try? c.decodeIfPresent(Int.self, forKey: .favoriteCount)
    }
}

struct TrashListResult: Sendable {
    let photos: [ServerPhoto]
    let total: Int
    let trashBytes: Int64
}

struct ShareLinkResult: Decodable, Sendable, Identifiable {
    let token: String
    let url: String
    let shareUrl: String?
    let sharePath: String?
    let title: String?
    let itemCount: Int?
    let expiresAt: String?
    let hasPasscode: Bool?

    var id: String { token }

    private enum CodingKeys: String, CodingKey {
        case token, url, shareUrl, sharePath, title, itemCount, expiresAt, hasPasscode
    }

    init(
        token: String,
        url: String,
        shareUrl: String? = nil,
        sharePath: String? = nil,
        title: String? = nil,
        itemCount: Int? = nil,
        expiresAt: String? = nil,
        hasPasscode: Bool? = nil
    ) {
        self.token = token
        self.url = url
        self.shareUrl = shareUrl ?? url
        self.sharePath = sharePath
        self.title = title
        self.itemCount = itemCount
        self.expiresAt = expiresAt
        self.hasPasscode = hasPasscode
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.token = try c.decode(String.self, forKey: .token)
        let decodedShareUrl = try c.decodeIfPresent(String.self, forKey: .shareUrl)
        let decodedUrl = try c.decodeIfPresent(String.self, forKey: .url)
        let decodedPath = try c.decodeIfPresent(String.self, forKey: .sharePath)
        self.shareUrl = decodedShareUrl
        self.sharePath = decodedPath
        self.url = decodedShareUrl ?? decodedUrl ?? decodedPath ?? ""
        self.title = try c.decodeIfPresent(String.self, forKey: .title)
        self.itemCount = try c.decodeIfPresent(Int.self, forKey: .itemCount)
        self.expiresAt = try c.decodeIfPresent(String.self, forKey: .expiresAt)
        self.hasPasscode = try c.decodeIfPresent(Bool.self, forKey: .hasPasscode)
    }
}

private struct FavoriteResponse: Decodable {
    let success: Bool
    let isFavorite: Bool?
    let photo: ServerPhoto?
}

private struct TrashListResponse: Decodable {
    let success: Bool
    let total: Int?
    let trashBytes: Int64?
    let photos: [ServerPhoto]?

    private enum CodingKeys: String, CodingKey {
        case success, total, trashBytes, photos
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.success = (try? c.decodeIfPresent(Bool.self, forKey: .success)) ?? true
        self.total = try? c.decodeIfPresent(Int.self, forKey: .total)
        self.trashBytes = try? c.decodeIfPresent(Int64.self, forKey: .trashBytes)
        self.photos = (try? c.decodeIfPresent(LossyDecodableArray<ServerPhoto>.self, forKey: .photos))?.elements
    }
}

private struct TrashRestoreResponse: Decodable {
    let success: Bool
    let restored: [String]?
}

private struct CreateShareResponse: Decodable {
    let success: Bool
    let share: ShareLinkResult?
}

struct CheckResponse: Decodable {
    let success: Bool?
    let exists: Bool
    let isMaster: Bool?
    let isProxy: Bool?
    let hasProxy: Bool?
    let proxySize: Int64?
    let isProtectedOriginal: Bool?
    let keepOriginalOnDevice: Bool?
    let canReplaceWithProxy: Bool?
    let storageState: String?
    let safeToDeleteLocal: Bool?
    let masterHash: String?
    let savedPath: String?
    let originalName: String?
    let originalFilename: String?
    let size: Int64?
    let isLivePhoto: Bool?
    let pairedVideoHash: String?
    let primaryPhotoHash: String?
    let isMotionPhoto: Bool?
    let motionPhotoFormat: String?
    let assetRole: String?
    let liveGroupId: String?
    let contentIdentifier: String?
    let isTrashed: Bool?
    let inTrash: Bool?
}

private struct BatchCheckResponse: Decodable {
    let success: Bool
    let results: [String: CheckResponse]?
}

private struct ProtectOriginalResponse: Decodable {
    let success: Bool
    let keepOriginalOnDevice: Bool?
    let photo: ServerPhoto?
}

private struct BatchProtectOriginalResponse: Decodable {
    let success: Bool
    let keepOriginalOnDevice: Bool?
    let updatedCount: Int?
    let photos: [ServerPhoto]?
    let missing: [String]?
}

struct DeletePhotosResult: Decodable, Sendable {
    let success: Bool
    let deleted: [String]?
    let missing: [String]?
    let freedBytes: Int64?
}

struct UploadConfirmResponse: Decodable, Sendable {
    let success: Bool
    let canDelete: Bool?
    let checksumVerified: Bool?
    let canReplaceWithProxy: Bool?
    let serverSha256: String?
    let hash: String?
    let savedPath: String?
    let error: String?
    let safeToDeleteLocal: Bool?
    let storageState: String?

    init(
        success: Bool,
        canDelete: Bool?,
        checksumVerified: Bool?,
        canReplaceWithProxy: Bool?,
        serverSha256: String?,
        hash: String?,
        savedPath: String?,
        error: String?,
        safeToDeleteLocal: Bool? = nil,
        storageState: String? = nil
    ) {
        self.success = success
        self.canDelete = canDelete
        self.checksumVerified = checksumVerified
        self.canReplaceWithProxy = canReplaceWithProxy
        self.serverSha256 = serverSha256
        self.hash = hash
        self.savedPath = savedPath
        self.error = error
        self.safeToDeleteLocal = safeToDeleteLocal
        self.storageState = storageState
    }
}

private struct PresignResponse: Decodable {
    let success: Bool
    let alreadyExists: Bool?
    let checksumVerified: Bool?
    let canReplaceWithProxy: Bool?
    let serverSha256: String?
    let uploadUrl: String?
    let objectKey: String?
    let error: String?
}

enum TrustPinningHelper {
    private static let rsa2048SpkiHeader: [UInt8] = [
        0x30, 0x82, 0x01, 0x22, 0x30, 0x0D, 0x06, 0x09, 0x2A, 0x86, 0x48, 0x86,
        0xF7, 0x0D, 0x01, 0x01, 0x01, 0x05, 0x00, 0x03, 0x82, 0x01, 0x0F, 0x00,
    ]
    private static let rsa4096SpkiHeader: [UInt8] = [
        0x30, 0x82, 0x02, 0x22, 0x30, 0x0D, 0x06, 0x09, 0x2A, 0x86, 0x48, 0x86,
        0xF7, 0x0D, 0x01, 0x01, 0x01, 0x05, 0x00, 0x03, 0x82, 0x02, 0x0F, 0x00,
    ]
    private static let ecP256SpkiHeader: [UInt8] = [
        0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x02,
        0x01, 0x06, 0x08, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x03, 0x01, 0x07, 0x03,
        0x42, 0x00,
    ]
    private static let ecP384SpkiHeader: [UInt8] = [
        0x30, 0x76, 0x30, 0x10, 0x06, 0x07, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x02,
        0x01, 0x06, 0x05, 0x2B, 0x81, 0x04, 0x00, 0x22, 0x03, 0x62, 0x00,
    ]

    static func evaluate(
        challenge: URLAuthenticationChallenge,
        allowSelfSignedHTTPS: Bool,
        pinnedHashes: [String],
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let serverTrust = challenge.protectionSpace.serverTrust else {
            completionHandler(.performDefaultHandling, nil)
            return
        }

        if allowSelfSignedHTTPS {
            completionHandler(.useCredential, URLCredential(trust: serverTrust))
            return
        }

        guard !pinnedHashes.isEmpty,
              let defaultHost = AppSettings.defaultGatewayHost,
              challenge.protectionSpace.host.lowercased() == defaultHost else {
            completionHandler(.performDefaultHandling, nil)
            return
        }

        let policies = [SecPolicyCreateSSL(true, challenge.protectionSpace.host as CFString)]
        SecTrustSetPolicies(serverTrust, policies as CFTypeRef)
        guard SecTrustEvaluateWithError(serverTrust, nil) else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }

        let pinSet = Set(pinnedHashes)
        let certificates = (SecTrustCopyCertificateChain(serverTrust) as? [SecCertificate]) ?? []
        for cert in certificates {
            let certHash = sha256Base64(SecCertificateCopyData(cert) as Data)
            if pinSet.contains(certHash) {
                completionHandler(.useCredential, URLCredential(trust: serverTrust))
                return
            }
            if let key = SecCertificateCopyKey(cert),
               let rawKeyData = SecKeyCopyExternalRepresentation(key, nil) as Data? {
                let rawHash = sha256Base64(rawKeyData)
                if pinSet.contains(rawHash) {
                    completionHandler(.useCredential, URLCredential(trust: serverTrust))
                    return
                }
                if let spkiHeader = spkiHeader(for: key) {
                    var spkiData = Data(spkiHeader)
                    spkiData.append(rawKeyData)
                    if pinSet.contains(sha256Base64(spkiData)) {
                        completionHandler(.useCredential, URLCredential(trust: serverTrust))
                        return
                    }
                }
            }
        }

        completionHandler(.cancelAuthenticationChallenge, nil)
    }

    private static func sha256Base64(_ data: Data) -> String {
        Data(SHA256.hash(data: data)).base64EncodedString()
    }

    private static func spkiHeader(for key: SecKey) -> [UInt8]? {
        guard let attrs = SecKeyCopyAttributes(key) as? [CFString: Any],
              let keyType = attrs[kSecAttrKeyType] as? String,
              let keySize = attrs[kSecAttrKeySizeInBits] as? Int else {
            return nil
        }
        if keyType == (kSecAttrKeyTypeRSA as String) {
            if keySize == 2048 { return rsa2048SpkiHeader }
            if keySize == 4096 { return rsa4096SpkiHeader }
        } else if keyType == (kSecAttrKeyTypeECSECPrimeRandom as String) {
            if keySize == 256 { return ecP256SpkiHeader }
            if keySize == 384 { return ecP384SpkiHeader }
        }
        return nil
    }
}

private final class SessionTrustDelegate: NSObject, URLSessionDelegate, URLSessionTaskDelegate {
    let allowSelfSignedHTTPS: Bool
    let pinnedHashes: [String]

    init(allowSelfSignedHTTPS: Bool, pinnedHashes: [String]) {
        self.allowSelfSignedHTTPS = allowSelfSignedHTTPS
        self.pinnedHashes = pinnedHashes
    }

    func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        TrustPinningHelper.evaluate(
            challenge: challenge,
            allowSelfSignedHTTPS: allowSelfSignedHTTPS,
            pinnedHashes: pinnedHashes,
            completionHandler: completionHandler
        )
    }

    /// Strip PhotoHub auth headers when following a cross-host 302 redirect (e.g., to a presigned S3 / MEGA S4 GET URL)
    /// or whenever the redirect host differs from `page.mingchun.us.ci`, so S3 never sees a PhotoHub Bearer/API-Key header.
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        let origHost = response.url?.host?.lowercased()
        let nextHost = request.url?.host?.lowercased()
        let isS3Presigned = (request.url?.query?.contains("X-Amz-Signature") == true) ||
            (request.url?.query?.contains("X-Amz-Algorithm") == true)
        let isDifferentHost = (origHost != nextHost) || (nextHost != nil && nextHost != "page.mingchun.us.ci" && origHost == "page.mingchun.us.ci")
        if isDifferentHost || isS3Presigned {
            var sanitized = request
            sanitized.setValue(nil, forHTTPHeaderField: "Authorization")
            sanitized.setValue(nil, forHTTPHeaderField: "X-API-Key")
            completionHandler(sanitized)
            return
        }
        completionHandler(request)
    }
}

private final class NoRedirectCaptureDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        // Stop before following 302 so the caller receives the Location URL cleanly without leaking auth headers to S3
        completionHandler(nil)
    }
}

private final class TaskUploadProgressDelegate: NSObject, URLSessionTaskDelegate {
    private let onProgress: (Double) -> Void
    private let allowSelfSignedHTTPS: Bool
    private let pinnedHashes: [String]

    init(
        allowSelfSignedHTTPS: Bool = false,
        pinnedHashes: [String] = AppSettings.buildPinnedCertHashes,
        onProgress: @escaping (Double) -> Void
    ) {
        self.allowSelfSignedHTTPS = allowSelfSignedHTTPS
        self.pinnedHashes = pinnedHashes
        self.onProgress = onProgress
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didSendBodyData bytesSent: Int64,
        totalBytesSent: Int64,
        totalBytesExpectedToSend: Int64
    ) {
        guard totalBytesExpectedToSend > 0 else { return }
        let fraction = min(1.0, max(0.0, Double(totalBytesSent) / Double(totalBytesExpectedToSend)))
        onProgress(fraction)
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        TrustPinningHelper.evaluate(
            challenge: challenge,
            allowSelfSignedHTTPS: allowSelfSignedHTTPS,
            pinnedHashes: pinnedHashes,
            completionHandler: completionHandler
        )
    }
}

private struct GenerateProxyResponse: Decodable {
    let success: Bool
    let photo: ServerPhoto?
}

struct PhotoMapCluster: Codable, Identifiable, Equatable, Sendable {
    let id: String
    let label: String
    let lat: Double
    let lng: Double
    let count: Int
    let coverHash: String?
    let hashes: [String]
    let latestDate: String?
}

struct PhotoMapResponse: Codable, Sendable {
    let success: Bool
    let geoTaggedCount: Int
    let remainingToScan: Int?
    let clusters: [PhotoMapCluster]
    let photos: [ServerPhoto]
}

final class PhotoHubAPIClient: @unchecked Sendable {
    private static let sharedStandardSession: URLSession = makeSharedSession(allowSelfSigned: false)
    private static let sharedSelfSignedSession: URLSession = makeSharedSession(allowSelfSigned: true)
    private static let sharedThumbnailCache: URLCache = URLCache(
        memoryCapacity: 20 * 1024 * 1024,
        diskCapacity: 100 * 1024 * 1024,
        directory: StorageCleanupService.thumbURLCacheDirectory
    )
    private static let sharedThumbnailSession: URLSession = makeThumbnailSession(allowSelfSigned: false)

    /// Clears the bounded thumbnail/preview `URLCache` and any stray responses in `URLCache.shared`.
    static func clearThumbnailURLCache() {
        sharedThumbnailCache.removeAllCachedResponses()
        URLCache.shared.removeAllCachedResponses()
    }
    private static let warmLock = NSLock()
    private static var lastWarmTimestamps: [String: Date] = [:]

    // Hybrid S3 streaming fallback state: after 2 consecutive direct-S3 failures,
    // route media requests through VPS (?proxy=1) for 10 minutes before probing direct S3 again.
    private static let directS3Lock = NSLock()
    private static var consecutiveDirectS3Failures: Int = 0
    private static var directS3FallbackUntil: Date? = nil
    private static let directS3CooldownSeconds: TimeInterval = 600 // 10 minutes

    static var shouldUseProxyFallbackForMedia: Bool {
        directS3Lock.lock()
        defer { directS3Lock.unlock() }
        guard let until = directS3FallbackUntil else { return false }
        if Date() < until {
            return true
        }
        // Cooldown expired: probe direct S3 again
        directS3FallbackUntil = nil
        consecutiveDirectS3Failures = 0
        return false
    }

    static func recordDirectS3Success() {
        directS3Lock.lock()
        consecutiveDirectS3Failures = 0
        directS3FallbackUntil = nil
        directS3Lock.unlock()
    }

    static func recordDirectS3Failure() {
        directS3Lock.lock()
        consecutiveDirectS3Failures += 1
        if consecutiveDirectS3Failures >= 2 {
            directS3FallbackUntil = Date().addingTimeInterval(directS3CooldownSeconds)
        }
        directS3Lock.unlock()
    }

    static func shouldRetryWithProxyFallback(for error: Error) -> Bool {
        if error is CancellationError { return false }
        if let urlErr = error as? URLError {
            return urlErr.code != .cancelled
        }
        if let apiErr = error as? APIClientError {
            if case .httpError(let code, _) = apiErr {
                // Retry on S3 presign/signature/auth rejection (400/403) or upstream 5xx, never on 401/404
                return code == 400 || code == 403 || code >= 500
            }
            return false
        }
        return false
    }

    private func withMediaProxyFallback<T>(_ operation: (_ forceProxy: Bool) async throws -> T) async throws -> T {
        if Self.shouldUseProxyFallbackForMedia {
            return try await operation(true)
        }
        do {
            let result = try await operation(false)
            Self.recordDirectS3Success()
            return result
        } catch {
            guard Self.shouldRetryWithProxyFallback(for: error) else {
                throw error
            }
            Self.recordDirectS3Failure()
            try Task.checkCancellation()
            return try await operation(true)
        }
    }

    /// Builds an authenticated media stream URL + HTTP headers for `AVURLAsset` / `AVPlayer`,
    /// automatically appending `?proxy=1` when `forceProxy` is true or the 10-minute cooldown is active.
    func mediaStreamRequest(path: String, forceProxy: Bool = false) throws -> (url: URL, headers: [String: String]) {
        let useProxy = forceProxy || Self.shouldUseProxyFallbackForMedia
        let queryItems: [URLQueryItem] = useProxy ? [URLQueryItem(name: "proxy", value: "1")] : []
        let url = try makeURL(path, queryItems: queryItems)
        var req = URLRequest(url: url)
        applyAuth(to: &req)
        return (url, req.allHTTPHeaderFields ?? [:])
    }

    /// Resolves a playable `AVPlayer` stream URL without forwarding the PhotoHub Bearer token to S3.
    /// If the gateway responds with a `302` redirect to a cross-origin S3 presigned URL, returns
    /// that presigned URL with empty headers so `AVURLAsset` streams directly from S3 cleanly.
    func resolvePlayableStreamRequest(
        path: String,
        forceProxy: Bool = false
    ) async throws -> (url: URL, headers: [String: String]) {
        let baseReq = try mediaStreamRequest(path: path, forceProxy: forceProxy)
        let useProxy = forceProxy || Self.shouldUseProxyFallbackForMedia
        if useProxy {
            return baseReq
        }
        var probe = URLRequest(url: baseReq.url)
        probe.httpMethod = "HEAD"
        probe.cachePolicy = .reloadIgnoringLocalCacheData
        probe.timeoutInterval = 8
        for (k, v) in baseReq.headers {
            probe.setValue(v, forHTTPHeaderField: k)
        }
        let noRedirectConfig = URLSessionConfiguration.ephemeral
        noRedirectConfig.timeoutIntervalForRequest = 8
        let noRedirectSession = URLSession(
            configuration: noRedirectConfig,
            delegate: NoRedirectCaptureDelegate(),
            delegateQueue: nil
        )
        defer { noRedirectSession.invalidateAndCancel() }
        do {
            let (_, response) = try await noRedirectSession.data(for: probe)
            if let http = response as? HTTPURLResponse,
               (300...399).contains(http.statusCode),
               let location = http.value(forHTTPHeaderField: "Location"),
               let resolvedURL = URL(string: location, relativeTo: baseReq.url)?.absoluteURL {
                let origHost = baseReq.url.host?.lowercased()
                let nextHost = resolvedURL.host?.lowercased()
                if origHost != nextHost {
                    return (resolvedURL, [:])
                }
                return (resolvedURL, baseReq.headers)
            }
        } catch {
            // Fall back to the authenticated gateway URL cleanly if probe fails
        }
        return baseReq
    }

    /// Builds an authenticated `URLRequest` for downloading a full-resolution original (`GET /api/photo/:hash`)
    /// via a background `URLSession`, honoring `?proxy=1` when `forceProxy` is true or cooldown is active.
    func makeMasterDownloadRequest(hash: String, forceProxy: Bool = false) throws -> URLRequest {
        let useProxy = forceProxy || Self.shouldUseProxyFallbackForMedia
        let queryItems: [URLQueryItem] = useProxy ? [URLQueryItem(name: "proxy", value: "1")] : []
        let url = try makeURL("/api/photo/\(hash)", queryItems: queryItems)
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.cachePolicy = .reloadIgnoringLocalCacheData
        applyAuth(to: &req)
        return req
    }

    private static func makeSharedSession(allowSelfSigned: Bool) -> URLSession {
        let config = URLSessionConfiguration.default
        // Disable URLCache on API, upload, restore, and full-original sessions so `/api/photos`,
        // `/api/check`, and `?download=1` originals/videos NEVER duplicate onto disk inside URLCache.
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.httpMaximumConnectionsPerHost = 16
        config.waitsForConnectivity = true
        config.timeoutIntervalForRequest = 600
        config.timeoutIntervalForResource = 3600
        return URLSession(
            configuration: config,
            delegate: SessionTrustDelegate(
                allowSelfSignedHTTPS: allowSelfSigned,
                pinnedHashes: AppSettings.buildPinnedCertHashes
            ),
            delegateQueue: nil
        )
    }

    private static func makeThumbnailSession(allowSelfSigned: Bool) -> URLSession {
        let config = URLSessionConfiguration.default
        config.urlCache = sharedThumbnailCache
        config.requestCachePolicy = .useProtocolCachePolicy
        config.httpMaximumConnectionsPerHost = 12
        config.waitsForConnectivity = true
        config.timeoutIntervalForRequest = 60
        config.timeoutIntervalForResource = 180
        return URLSession(
            configuration: config,
            delegate: SessionTrustDelegate(
                allowSelfSignedHTTPS: allowSelfSigned,
                pinnedHashes: AppSettings.buildPinnedCertHashes
            ),
            delegateQueue: nil
        )
    }

    private let settings: AppSettings
    private let isoFormatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withTimeZone]
        f.timeZone = TimeZone.current
        return f
    }()

    init(settings: AppSettings) {
        self.settings = settings
    }

    private var pooledSession: URLSession {
        Self.sharedStandardSession
    }

    /// Pre-establishes TCP/TLS socket cleanly before original fetches start.
    func warmConnectionIfNeeded() async {
        guard let url = try? makeURL("/api/health") else { return }
        let key = url.absoluteString
        let now = Date()
        let shouldWarm: Bool = {
            Self.warmLock.lock()
            defer { Self.warmLock.unlock() }
            if let prev = Self.lastWarmTimestamps[key], now.timeIntervalSince(prev) < 30.0 {
                return false
            }
            Self.lastWarmTimestamps[key] = now
            return true
        }()
        guard shouldWarm else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.timeoutInterval = 8
        _ = try? await pooledSession.data(for: req)
    }

    private func makeURL(_ path: String, queryItems: [URLQueryItem] = []) throws -> URL {
        guard let base = settings.normalizedBaseURL else {
            throw APIClientError.invalidServerURL
        }
        let pathOnly: String
        let inlineQuery: String?
        if let qIdx = path.firstIndex(of: "?") {
            pathOnly = String(path[..<qIdx])
            let afterQ = String(path[path.index(after: qIdx)...])
            inlineQuery = afterQ.isEmpty ? nil : afterQ
        } else {
            pathOnly = path
            inlineQuery = nil
        }

        let trimmedPath = pathOnly.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let baseWithPath = trimmedPath.isEmpty ? base : base.appendingPathComponent(trimmedPath)
        guard var components = URLComponents(url: baseWithPath, resolvingAgainstBaseURL: false) else {
            throw APIClientError.invalidServerURL
        }

        var mergedQueryItems: [URLQueryItem] = components.queryItems ?? []
        if let inlineQuery {
            if let parsed = URLComponents(string: "?\(inlineQuery)")?.queryItems {
                mergedQueryItems.append(contentsOf: parsed)
            } else {
                var fallback = URLComponents()
                fallback.query = inlineQuery
                if let parsed = fallback.queryItems {
                    mergedQueryItems.append(contentsOf: parsed)
                }
            }
        }
        if !queryItems.isEmpty {
            mergedQueryItems.append(contentsOf: queryItems)
        }
        if !mergedQueryItems.isEmpty {
            components.queryItems = mergedQueryItems
        }

        guard let resolved = components.url else {
            throw APIClientError.invalidServerURL
        }
        return resolved
    }

    private func applyAuth(to request: inout URLRequest) {
        let token = settings.authToken.trimmingCharacters(in: .whitespacesAndNewlines)
        if !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
    }

    func checkHealth() async throws -> HealthResponse {
        let url = try makeURL("/api/health")
        let (data, response) = try await pooledSession.data(from: url)
        try validateHTTP(response: response, data: data)
        return try JSONDecoder().decode(HealthResponse.self, from: data)
    }

    func fetchClientConfig(from gatewayURL: URL) async throws -> ClientConfigResponse {
        let url = gatewayURL.appendingPathComponent("api/client-config")
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.timeoutInterval = 12
        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        return try JSONDecoder().decode(ClientConfigResponse.self, from: data)
    }

    /// Fetches an optional owner-hosted read-only bootstrap JSON document (`{ "gatewayUrl": "https://..." }`).
    func fetchBootstrapConfig(from bootstrapURL: URL) async throws -> ClientConfigResponse {
        var request = URLRequest(url: bootstrapURL)
        request.httpMethod = "GET"
        request.timeoutInterval = 12
        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        return try JSONDecoder().decode(ClientConfigResponse.self, from: data)
    }

    func exchangeGoogleAuthCode(
        code: String,
        codeVerifier: String,
        gatewayURL: URL
    ) async throws -> GoogleExchangeResponse {
        let url = gatewayURL.appendingPathComponent("api/auth/exchange")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: [
            "code": code,
            "codeVerifier": codeVerifier,
        ])
        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        return try JSONDecoder().decode(GoogleExchangeResponse.self, from: data)
    }

    func resolveAssignedNode(gatewayURL: URL) async throws -> AuthResolveResponse {
        let url = gatewayURL.appendingPathComponent("api/auth/resolve")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        applyAuth(to: &request)
        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        return try JSONDecoder().decode(AuthResolveResponse.self, from: data)
    }

    func whoami() async throws -> WhoAmIResponse {
        let url = try makeURL("/api/whoami")
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        applyAuth(to: &request)

        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        return try JSONDecoder().decode(WhoAmIResponse.self, from: data)
    }

    private static let photosETagLock = NSLock()
    private static var photosETagByScope: [String: (etag: String, count: Int)] = [:]

    private func photosCacheScopeKey() -> String {
        "\(settings.normalizedBaseURL?.absoluteString ?? "none")|\(settings.apiKey.trimmingCharacters(in: .whitespacesAndNewlines))"
    }

    func invalidatePhotosETagCache() {
        let scopeKey = photosCacheScopeKey()
        Self.photosETagLock.lock()
        Self.photosETagByScope.removeValue(forKey: scopeKey)
        Self.photosETagLock.unlock()
    }

    /// Lightweight sync endpoint returning the authoritative set of protected master hashes on the server
    /// (`GET /api/photos?protected=1`), returning `nil` if connected to an older backend without `?protected=1`.
    func fetchProtectedMasterHashes() async throws -> Set<String>? {
        var collected = Set<String>()
        var offset = 0
        let pageSize = 1000
        while true {
            var components = URLComponents(url: try makeURL("/api/photos"), resolvingAgainstBaseURL: false)
            components?.queryItems = [
                URLQueryItem(name: "protected", value: "1"),
                URLQueryItem(name: "limit", value: String(pageSize)),
                URLQueryItem(name: "offset", value: String(offset)),
            ]
            guard let url = components?.url else {
                throw APIClientError.invalidServerURL
            }
            var request = URLRequest(url: url)
            request.httpMethod = "GET"
            applyAuth(to: &request)

            let (data, response) = try await pooledSession.data(for: request)
            try validateHTTP(response: response, data: data)
            let decoded = try JSONDecoder().decode(ServerPhotosResponse.self, from: data)
            // Guard against older server builds that ignore `?protected=1` and omit `protectedCount`.
            if decoded.protectedCount == nil {
                return nil
            }
            for item in decoded.photos where item.isProtectedOriginal {
                collected.insert(item.hash.lowercased())
            }
            if decoded.photos.isEmpty { break }
            offset += decoded.photos.count
            let serverHasMore = decoded.hasMore ?? (offset < decoded.total)
            if !serverHasMore || offset >= decoded.total { break }
        }
        return collected
    }

    /// Pushes any locally restored original protections that previously failed to reach the server (offline restore).
    func flushPendingProtectionUploads() async {
        let pending = LocalProxyTracker.shared.pendingProtectionSyncHashes()
        guard !pending.isEmpty else { return }
        if (try? await setOriginalsProtectedBatch(masterHashes: pending, protected: true, notifyStore: false)) != nil {
            LocalProxyTracker.shared.clearPendingProtectionSync(masterHashes: pending)
        }
    }

    static func invalidatePhotosETagCache() {
        photosETagLock.lock()
        photosETagByScope.removeAll()
        photosETagLock.unlock()
    }

    func fetchServerPhotos(limit: Int = 500, offset: Int = 0, sync: Bool = false) async throws -> [ServerPhoto] {
        let (page, _) = try await fetchServerPhotosPage(limit: limit, offset: offset, sync: sync)
        return page?.photos ?? []
    }

    func fetchAllServerPhotos(
        sync: Bool = true,
        bypassETag: Bool = false,
        onPageLoaded: (@Sendable ([ServerPhoto], Int) -> Void)? = nil
    ) async throws -> [ServerPhoto] {
        let scopeKey = photosCacheScopeKey()
        let cachedLocal = LocalProxyStore.shared.cachedPhotos(
            baseURL: settings.normalizedBaseURL,
            apiKey: settings.apiKey
        )
        Self.photosETagLock.lock()
        let savedEntry = Self.photosETagByScope[scopeKey]
        Self.photosETagLock.unlock()

        let conditionalETag: String? = (!bypassETag && savedEntry != nil && !cachedLocal.isEmpty && savedEntry?.count == cachedLocal.count)
            ? savedEntry?.etag
            : nil

        var collected: [ServerPhoto] = []
        var seenHashes = Set<String>()
        var offset = 0
        let pageSize = 500
        var firstPageETag: String?
        var latestTrashCount = 0

        while true {
            let (page, responseETag) = try await fetchServerPhotosPage(
                limit: pageSize,
                offset: offset,
                sync: sync && offset == 0,
                ifNoneMatch: offset == 0 ? conditionalETag : nil
            )
            if page == nil {
                // 304 Not Modified: gallery index hasn't changed on the server.
                return cachedLocal
            }
            if offset == 0 {
                firstPageETag = responseETag
            }
            let resolvedPage = page!
            if let tc = resolvedPage.trashCount {
                latestTrashCount = tc
            }
            for item in resolvedPage.photos {
                let key = item.hash.lowercased()
                if seenHashes.insert(key).inserted {
                    collected.append(item)
                }
            }
            onPageLoaded?(collected, latestTrashCount)
            if resolvedPage.photos.isEmpty {
                break
            }
            offset += resolvedPage.photos.count
            let serverHasMore = resolvedPage.hasMore ?? (offset < resolvedPage.total)
            if !serverHasMore || offset >= resolvedPage.total {
                break
            }
        }

        if let firstPageETag, !firstPageETag.isEmpty {
            Self.photosETagLock.lock()
            Self.photosETagByScope[scopeKey] = (firstPageETag, collected.count)
            Self.photosETagLock.unlock()
        }
        return collected
    }

    func lookupPhotoByHashPrefix(_ rawPrefix: String) async throws -> ServerPhoto? {
        let cleanPrefix = rawPrefix
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .filter { $0.isHexDigit }
        guard cleanPrefix.count >= 8 else { return nil }

        let (pageOpt, _) = try await fetchServerPhotosPage(limit: 50, offset: 0, sync: false, prefix: cleanPrefix)
        guard let page = pageOpt else { return nil }
        if let direct = page.photos.first(where: { $0.hash.lowercased().hasPrefix(cleanPrefix) }) {
            return direct
        }
        let serverHasMore = page.hasMore ?? (page.photos.count < page.total)
        guard serverHasMore else { return nil }

        // Fallback for older server instances that ignore ?prefix=.
        let all = try await fetchAllServerPhotos(sync: true)
        return all.first(where: { $0.hash.lowercased().hasPrefix(cleanPrefix) })
    }

    private func fetchServerPhotosPage(
        limit: Int,
        offset: Int,
        sync: Bool,
        prefix: String? = nil,
        ifNoneMatch: String? = nil
    ) async throws -> (ServerPhotosResponse?, String?) {
        var components = URLComponents(url: try makeURL("/api/photos"), resolvingAgainstBaseURL: false)
        var queryItems = [
            URLQueryItem(name: "limit", value: String(limit)),
            URLQueryItem(name: "offset", value: String(offset)),
        ]
        if sync {
            queryItems.append(URLQueryItem(name: "sync", value: "1"))
        }
        if let prefix, !prefix.isEmpty {
            queryItems.append(URLQueryItem(name: "prefix", value: prefix))
        }
        components?.queryItems = queryItems
        guard let url = components?.url else {
            throw APIClientError.invalidServerURL
        }
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        applyAuth(to: &request)
        if let ifNoneMatch, !ifNoneMatch.isEmpty {
            request.setValue(ifNoneMatch, forHTTPHeaderField: "If-None-Match")
        }

        let (data, response) = try await pooledSession.data(for: request)
        if let http = response as? HTTPURLResponse, http.statusCode == 304 {
            return (nil, http.value(forHTTPHeaderField: "ETag"))
        }
        try validateHTTP(response: response, data: data)
        let etag = (response as? HTTPURLResponse)?.value(forHTTPHeaderField: "ETag")
        let decoded = try JSONDecoder().decode(ServerPhotosResponse.self, from: data)
        return (decoded, etag)
    }

    /// Generates a proxy on-demand: tries fast server-side compression (`POST /api/proxy/generate`) first
    /// so large masters stay on server disk; transparently falls back to iPhone-side compression if needed.
    func createAndRegisterProxy(for photo: ServerPhoto) async throws -> ServerPhoto {
        if let serverUpdated = try? await generateProxyOnServer(for: photo) {
            if let previewData = try? await downloadPhotoPreviewData(hash: serverUpdated.hash),
               !previewData.isEmpty {
                _ = LocalProxyStore.shared.cacheDownloadedPreviewData(previewData, forHash: serverUpdated.hash)
            }
            LocalProxyStore.shared.updatePhoto(
                serverUpdated,
                baseURL: settings.normalizedBaseURL,
                apiKey: settings.apiKey,
                notify: false
            )
            return serverUpdated
        }

        let masterURL = try await downloadMasterToTempFile(
            hash: photo.hash,
            preferredFilename: photo.originalName
        )
        defer { cleanupTempShareURL(masterURL) }

        let proxy: GeneratedProxy
        let previewURL: URL?
        let previewFormat: String
        let videoProxyURL: URL?

        if photo.isVideo {
            proxy = try await ProxyGenerator.createVideoProxy(
                from: masterURL,
                maxPixelSize: settings.proxyMaxPixelSize,
                quality: settings.proxyQuality
            )
            previewURL = proxy.posterFileURL
            previewFormat = "jpeg"
            videoProxyURL = proxy.fileURL
        } else {
            proxy = try ProxyGenerator.createProxy(
                from: masterURL,
                format: settings.proxyFormat,
                maxPixelSize: settings.proxyMaxPixelSize,
                quality: settings.proxyQuality
            )
            previewURL = proxy.fileURL
            previewFormat = settings.proxyFormat.rawValue
            videoProxyURL = nil
        }

        defer {
            ProxyGenerator.cleanupTempFile(proxy.fileURL)
            ProxyGenerator.cleanupTempFile(proxy.posterFileURL)
        }
        cleanupTempShareURL(masterURL)

        try await registerProxy(
            masterHash: photo.hash,
            proxyHash: proxy.sha256,
            assetId: "",
            proxyFileURL: previewURL,
            proxyFormat: previewFormat,
            videoProxyURL: videoProxyURL
        )

        if !LocalProxyTracker.shared.hasAnyLiveGalleryAsset(forMasterHash: photo.hash) {
            if let previewURL {
                LocalProxyStore.shared.copyPreviewFile(from: previewURL, forHash: photo.hash)
            }
        }

        let posterSize: Int64? = {
            guard let previewURL,
                  let values = try? previewURL.resourceValues(forKeys: [.fileSizeKey]),
                  let size = values.fileSize else {
                return nil
            }
            return Int64(size)
        }()

        let updated = ServerPhoto(
            hash: photo.hash,
            originalName: photo.originalName,
            size: photo.size,
            photoDate: photo.photoDate,
            takenAt: photo.takenAt,
            uploadedAt: photo.uploadedAt,
            savedPath: photo.savedPath,
            hasProxy: true,
            hasPreview: previewURL != nil,
            proxyHash: proxy.sha256,
            proxySize: photo.isVideo ? posterSize : proxy.sizeBytes,
            hasVideoProxy: photo.isVideo ? true : photo.hasVideoProxy,
            videoProxySize: photo.isVideo ? proxy.sizeBytes : photo.videoProxySize,
            keepOriginalOnDevice: photo.keepOriginalOnDevice,
            isFavorite: photo.isFavorite,
            deletedAt: photo.deletedAt,
            daysRemaining: photo.daysRemaining,
            cameraModel: photo.cameraModel
        )

        LocalProxyStore.shared.updatePhoto(
            updated,
            baseURL: settings.normalizedBaseURL,
            apiKey: settings.apiKey,
            notify: false
        )
        return updated
    }

    private func generateProxyOnServer(for photo: ServerPhoto) async throws -> ServerPhoto {
        let url = try makeURL("/api/proxy/generate")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 180
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(to: &request)
        request.httpBody = try JSONSerialization.data(withJSONObject: [
            "masterHash": photo.hash,
            "maxPixelSize": settings.proxyMaxPixelSize,
            "quality": settings.proxyQuality,
        ])

        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        let decoded = try JSONDecoder().decode(GenerateProxyResponse.self, from: data)
        guard decoded.success, let updated = decoded.photo else {
            throw APIClientError.invalidResponse
        }
        return updated
    }

    func downloadPhotoPreviewData(hash: String, size: String? = nil) async throws -> Data {
        try await withMediaProxyFallback { forceProxy in
            var queryItems: [URLQueryItem] = []
            if size == "thumb" {
                queryItems.append(URLQueryItem(name: "size", value: "thumb"))
            }
            if forceProxy {
                queryItems.append(URLQueryItem(name: "proxy", value: "1"))
            }
            let url = try makeURL("/api/photo/\(hash)/preview", queryItems: queryItems)
            var attempt = 0
            let maxRetries = 2
            while true {
                var request = URLRequest(url: url)
                request.httpMethod = "GET"
                if size == "thumb" {
                    // Request compact 360px SSD-cached WebP (iOS 14+ ImageIO/UIImage decodes WebP natively) with JPEG fallback
                    request.setValue("image/webp,image/jpeg,image/*;q=0.8", forHTTPHeaderField: "Accept")
                }
                applyAuth(to: &request)

                do {
                    let (data, response) = try await Self.sharedThumbnailSession.data(for: request)
                    if let http = response as? HTTPURLResponse,
                       (http.statusCode == 502 || http.statusCode == 503 || http.statusCode == 504),
                       attempt < maxRetries {
                        attempt += 1
                        try await Task.sleep(nanoseconds: attempt == 1 ? 350_000_000 : 900_000_000)
                        continue
                    }
                    try validateHTTP(response: response, data: data)
                    return data
                } catch is CancellationError {
                    throw CancellationError()
                } catch {
                    if attempt < maxRetries,
                       let urlErr = error as? URLError,
                       urlErr.code != .cancelled {
                        attempt += 1
                        try await Task.sleep(nanoseconds: attempt == 1 ? 350_000_000 : 900_000_000)
                        continue
                    }
                    throw error
                }
            }
        }
    }

    func downloadPhotoData(hash: String) async throws -> Data {
        try await withMediaProxyFallback { forceProxy in
            let queryItems: [URLQueryItem] = forceProxy ? [URLQueryItem(name: "proxy", value: "1")] : []
            let url = try makeURL("/api/photo/\(hash)", queryItems: queryItems)
            var request = URLRequest(url: url)
            request.httpMethod = "GET"
            applyAuth(to: &request)

            let (data, response) = try await pooledSession.data(for: request)
            try validateHTTP(response: response, data: data)
            return data
        }
    }

    private enum SegmentedDownloadFallback: Error {
        case unsupported
    }

    private static let smallSingleStreamThresholdBytes: Int64 = 4 * 1024 * 1024
    private static let initialRangeBytes: Int64 = 1_048_576
    private static let maxExtraParallelSegments: Int = 4

    /// Thread-safe POSIX file descriptor wrapper so parallel HTTP Range segments can `pwrite`
    /// straight into their final byte offsets (zero duplicate temp files, safe under cancellation).
    private final class SharedFileDescriptor: @unchecked Sendable {
        private let lock = NSLock()
        private var fd: Int32

        init(fd: Int32) {
            self.fd = fd
        }

        func preallocate(size: Int64) -> Bool {
            lock.lock()
            defer { lock.unlock() }
            guard fd >= 0 else { return false }
            return ftruncate(fd, off_t(size)) == 0
        }

        func pwriteAll(_ data: Data, at offset: Int64) throws {
            guard !data.isEmpty else { return }
            lock.lock()
            defer { lock.unlock() }
            guard fd >= 0 else {
                throw CancellationError()
            }
            try data.withUnsafeBytes { rawBuf in
                guard let base = rawBuf.baseAddress else { return }
                var sent = 0
                let count = rawBuf.count
                while sent < count {
                    let wrote = pwrite(
                        fd,
                        base.advanced(by: sent),
                        count - sent,
                        off_t(offset + Int64(sent))
                    )
                    if wrote < 0 {
                        if errno == EINTR { continue }
                        throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
                    }
                    sent += wrote
                }
            }
        }

        func closeDescriptor() {
            lock.lock()
            defer { lock.unlock() }
            if fd >= 0 {
                Darwin.close(fd)
                fd = -1
            }
        }

        deinit {
            closeDescriptor()
        }
    }

    /// Streams an HTTP GET / Range response straight into a `SharedFileDescriptor` via `pwrite`,
    /// exposing an immediate `awaitHeaders()` hook so parallel range segments can launch the instant
    /// segment 0's `206 Partial Content` headers arrive (zero temp files, zero head-of-line body wait).
    private final class DirectRangePWriteDelegate: NSObject, URLSessionDataDelegate, @unchecked Sendable {
        private let lock = NSLock()
        private let sharedFD: SharedFileDescriptor
        private let startOffset: Int64
        private let expectedStatus206Only: Bool
        private let preallocateFromContentRange: Bool
        private let progressTracker: DownloadProgressTracker?

        private var headerContinuation: CheckedContinuation<HTTPURLResponse, Error>?
        private var pendingHeaderResult: Result<HTTPURLResponse, Error>?
        private var completionContinuation: CheckedContinuation<Int64, Error>?
        private var pendingCompletionResult: Result<Int64, Error>?

        private var httpResponse: HTTPURLResponse?
        private var errorBuffer = Data()
        private var currentOffset: Int64
        private var bytesWritten: Int64 = 0
        private var writeError: Error?
        private var cancelled = false

        init(
            sharedFD: SharedFileDescriptor,
            startOffset: Int64,
            expectedStatus206Only: Bool,
            preallocateFromContentRange: Bool = false,
            progressTracker: DownloadProgressTracker?
        ) {
            self.sharedFD = sharedFD
            self.startOffset = startOffset
            self.currentOffset = startOffset
            self.expectedStatus206Only = expectedStatus206Only
            self.preallocateFromContentRange = preallocateFromContentRange
            self.progressTracker = progressTracker
        }

        func awaitHeaders() async throws -> HTTPURLResponse {
            try await withCheckedThrowingContinuation { cont in
                lock.lock()
                if let ready = pendingHeaderResult {
                    pendingHeaderResult = nil
                    lock.unlock()
                    cont.resume(with: ready)
                    return
                }
                headerContinuation = cont
                lock.unlock()
            }
        }

        func awaitCompletion() async throws -> Int64 {
            try await withCheckedThrowingContinuation { cont in
                lock.lock()
                if let ready = pendingCompletionResult {
                    pendingCompletionResult = nil
                    lock.unlock()
                    cont.resume(with: ready)
                    return
                }
                completionContinuation = cont
                lock.unlock()
            }
        }

        func cancel(with error: Error = CancellationError()) {
            lock.lock()
            cancelled = true
            lock.unlock()
            resumeHeaderOnce(.failure(error))
            resumeCompletionOnce(.failure(error))
        }

        private func resumeHeaderOnce(_ result: Result<HTTPURLResponse, Error>) {
            lock.lock()
            if let cont = headerContinuation {
                headerContinuation = nil
                lock.unlock()
                cont.resume(with: result)
                return
            }
            if pendingHeaderResult == nil {
                pendingHeaderResult = result
            }
            lock.unlock()
        }

        private func resumeCompletionOnce(_ result: Result<Int64, Error>) {
            lock.lock()
            if let cont = completionContinuation {
                completionContinuation = nil
                lock.unlock()
                cont.resume(with: result)
                return
            }
            if pendingCompletionResult == nil {
                pendingCompletionResult = result
            }
            lock.unlock()
        }

        private static func parseTotalFromContentRange(_ header: String?) -> Int64? {
            guard let header else { return nil }
            let trimmed = header.trimmingCharacters(in: .whitespacesAndNewlines)
            guard trimmed.lowercased().hasPrefix("bytes ") else { return nil }
            let parts = trimmed.dropFirst(6).split(separator: "/", maxSplits: 1)
            guard parts.count == 2,
                  let total = Int64(parts[1].trimmingCharacters(in: .whitespaces)),
                  total > 0 else {
                return nil
            }
            return total
        }

        func urlSession(
            _ session: URLSession,
            dataTask: URLSessionDataTask,
            didReceive response: URLResponse,
            completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
        ) {
            guard let http = response as? HTTPURLResponse else {
                let err = APIClientError.invalidResponse
                resumeHeaderOnce(.failure(err))
                resumeCompletionOnce(.failure(err))
                completionHandler(.cancel)
                return
            }

            lock.lock()
            if cancelled {
                lock.unlock()
                completionHandler(.cancel)
                return
            }
            httpResponse = http
            lock.unlock()

            if http.statusCode == 401 {
                let err = APIClientError.httpError(401, "Session expired")
                resumeHeaderOnce(.failure(err))
                resumeCompletionOnce(.failure(err))
                completionHandler(.cancel)
                return
            }

            if http.statusCode == 416 {
                resumeHeaderOnce(.failure(SegmentedDownloadFallback.unsupported))
                resumeCompletionOnce(.failure(SegmentedDownloadFallback.unsupported))
                completionHandler(.cancel)
                return
            }

            if expectedStatus206Only && http.statusCode != 206 {
                resumeHeaderOnce(.failure(SegmentedDownloadFallback.unsupported))
                resumeCompletionOnce(.failure(SegmentedDownloadFallback.unsupported))
                completionHandler(.cancel)
                return
            }

            if (200...299).contains(http.statusCode) {
                if preallocateFromContentRange,
                   http.statusCode == 206,
                   let totalSize = Self.parseTotalFromContentRange(http.value(forHTTPHeaderField: "Content-Range")) {
                    if !sharedFD.preallocate(size: totalSize) {
                        resumeHeaderOnce(.failure(SegmentedDownloadFallback.unsupported))
                        resumeCompletionOnce(.failure(SegmentedDownloadFallback.unsupported))
                        completionHandler(.cancel)
                        return
                    }
                    progressTracker?.setTotalBytes(totalSize)
                }
                resumeHeaderOnce(.success(http))
                completionHandler(.allow)
                return
            }

            // Allow error response body to collect for HTTP error message, deferring header rejection to completion
            completionHandler(.allow)
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
            lock.lock()
            let isCancelled = cancelled
            let http = httpResponse
            let writePos = currentOffset
            lock.unlock()

            guard !isCancelled, let http else { return }

            if !(200...299).contains(http.statusCode) {
                lock.lock()
                if errorBuffer.count < 65_536 {
                    errorBuffer.append(data.prefix(65_536 - errorBuffer.count))
                }
                lock.unlock()
                return
            }

            do {
                try sharedFD.pwriteAll(data, at: writePos)
                let len = Int64(data.count)
                lock.lock()
                currentOffset += len
                bytesWritten += len
                lock.unlock()
                progressTracker?.add(len)
            } catch {
                lock.lock()
                writeError = error
                lock.unlock()
                dataTask.cancel()
            }
        }

        func urlSession(
            _ session: URLSession,
            dataTask: URLSessionDataTask,
            willCacheResponse proposedResponse: CachedURLResponse,
            completionHandler: @escaping (CachedURLResponse?) -> Void
        ) {
            completionHandler(nil)
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            lock.lock()
            let savedWriteErr = writeError
            let http = httpResponse
            let errBuf = errorBuffer
            let totalWritten = bytesWritten
            lock.unlock()

            if let savedWriteErr {
                resumeHeaderOnce(.failure(savedWriteErr))
                resumeCompletionOnce(.failure(savedWriteErr))
                return
            }
            if let error {
                resumeHeaderOnce(.failure(error))
                resumeCompletionOnce(.failure(error))
                return
            }
            guard let http else {
                let err = APIClientError.invalidResponse
                resumeHeaderOnce(.failure(err))
                resumeCompletionOnce(.failure(err))
                return
            }
            guard (200...299).contains(http.statusCode) else {
                let msg = (try? JSONSerialization.jsonObject(with: errBuf) as? [String: Any])?["error"] as? String
                    ?? String(data: errBuf, encoding: .utf8)
                    ?? "Unknown error"
                let err = APIClientError.httpError(http.statusCode, msg)
                resumeHeaderOnce(.failure(err))
                resumeCompletionOnce(.failure(err))
                return
            }
            resumeHeaderOnce(.success(http))
            resumeCompletionOnce(.success(totalWritten))
        }
    }

    private final class DownloadProgressTracker: @unchecked Sendable {
        private let lock = NSLock()
        private var bytesCompleted: Int64 = 0
        private var totalBytes: Int64?
        private var lastReportTime: CFAbsoluteTime = 0
        private var lastReportedBytes: Int64 = 0
        private let onProgress: (@Sendable (Int64, Int64?) -> Void)?

        init(totalBytes: Int64?, onProgress: (@Sendable (Int64, Int64?) -> Void)?) {
            self.totalBytes = totalBytes
            self.onProgress = onProgress
        }

        func setTotalBytes(_ total: Int64) {
            guard total > 0 else { return }
            lock.lock()
            totalBytes = total
            lock.unlock()
        }

        func add(_ delta: Int64) {
            guard delta > 0, let onProgress else { return }
            let now = CFAbsoluteTimeGetCurrent()
            lock.lock()
            bytesCompleted += delta
            let current = bytesCompleted
            let total = totalBytes
            let shouldEmit = (now - lastReportTime >= 0.2)
                || (current - lastReportedBytes >= 512 * 1024)
                || (total != nil && current >= total!)
            if shouldEmit {
                lastReportTime = now
                lastReportedBytes = current
            }
            lock.unlock()
            if shouldEmit {
                onProgress(current, total)
            }
        }
    }

    private final class StreamingDownloadDelegate: NSObject, URLSessionDataDelegate, @unchecked Sendable {
        private let lock = NSLock()
        private let partURL: URL
        private let appendOffset: Int64
        private let expectedStatus206Only: Bool
        private let onProgress: (@Sendable (Int64, Int64?) -> Void)?

        private var continuation: CheckedContinuation<URLResponse, Error>?
        private var pendingResult: Result<URLResponse, Error>?
        private var fileHandle: FileHandle?
        private var httpResponse: HTTPURLResponse?
        private var errorBuffer = Data()
        private var receivedBytes: Int64
        private var totalExpectedBytes: Int64?
        private var lastProgressTime: CFAbsoluteTime = 0
        private var lastProgressBytes: Int64 = 0
        private var writeError: Error?

        init(
            partURL: URL,
            appendOffset: Int64 = 0,
            knownTotalBytes: Int64? = nil,
            expectedStatus206Only: Bool = false,
            onProgress: (@Sendable (Int64, Int64?) -> Void)?
        ) {
            self.partURL = partURL
            self.appendOffset = appendOffset
            self.receivedBytes = appendOffset
            self.totalExpectedBytes = knownTotalBytes
            self.expectedStatus206Only = expectedStatus206Only
            self.onProgress = onProgress
        }

        func attachContinuation(_ cont: CheckedContinuation<URLResponse, Error>) {
            lock.lock()
            if let ready = pendingResult {
                pendingResult = nil
                lock.unlock()
                cont.resume(with: ready)
                return
            }
            self.continuation = cont
            lock.unlock()
        }

        func failWithCancellation(_ error: Error) {
            closeHandle()
            resumeOnce(.failure(error))
        }

        private func closeHandle() {
            lock.lock()
            let handle = fileHandle
            fileHandle = nil
            lock.unlock()
            try? handle?.close()
        }

        private func resumeOnce(_ result: Result<URLResponse, Error>) {
            lock.lock()
            if let cont = continuation {
                continuation = nil
                lock.unlock()
                cont.resume(with: result)
                return
            }
            if pendingResult == nil {
                pendingResult = result
            }
            lock.unlock()
        }

        func urlSession(
            _ session: URLSession,
            dataTask: URLSessionDataTask,
            didReceive response: URLResponse,
            completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
        ) {
            guard let http = response as? HTTPURLResponse else {
                resumeOnce(.failure(APIClientError.invalidResponse))
                completionHandler(.cancel)
                return
            }

            lock.lock()
            httpResponse = http
            if totalExpectedBytes == nil && response.expectedContentLength > 0 {
                totalExpectedBytes = appendOffset + response.expectedContentLength
            }
            lock.unlock()

            if expectedStatus206Only && http.statusCode != 206 {
                resumeOnce(.failure(SegmentedDownloadFallback.unsupported))
                completionHandler(.cancel)
                return
            }

            if !(200...299).contains(http.statusCode) {
                completionHandler(.allow)
                return
            }

            do {
                let fm = FileManager.default
                if appendOffset == 0 {
                    try fm.createDirectory(at: partURL.deletingLastPathComponent(), withIntermediateDirectories: true)
                    try? fm.removeItem(at: partURL)
                    guard fm.createFile(atPath: partURL.path, contents: nil) else {
                        throw APIClientError.invalidResponse
                    }
                }
                let handle = try FileHandle(forUpdating: partURL)
                if appendOffset > 0 {
                    try handle.seek(toOffset: UInt64(appendOffset))
                }
                lock.lock()
                fileHandle = handle
                lock.unlock()
                completionHandler(.allow)
            } catch {
                lock.lock()
                writeError = error
                lock.unlock()
                completionHandler(.cancel)
            }
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
            lock.lock()
            let handle = fileHandle
            let http = httpResponse
            lock.unlock()

            guard let http else { return }
            if !(200...299).contains(http.statusCode) {
                lock.lock()
                if errorBuffer.count < 65_536 {
                    errorBuffer.append(data.prefix(65_536 - errorBuffer.count))
                }
                lock.unlock()
                return
            }

            guard let handle else { return }
            do {
                try handle.write(contentsOf: data)
                let now = CFAbsoluteTimeGetCurrent()
                lock.lock()
                receivedBytes += Int64(data.count)
                let current = receivedBytes
                let total = totalExpectedBytes
                let shouldEmit = (now - lastProgressTime >= 0.2) || (current - lastProgressBytes >= 512 * 1024)
                if shouldEmit {
                    lastProgressTime = now
                    lastProgressBytes = current
                }
                lock.unlock()
                if shouldEmit {
                    onProgress?(current, total)
                }
            } catch {
                lock.lock()
                writeError = error
                lock.unlock()
                dataTask.cancel()
            }
        }

        func urlSession(
            _ session: URLSession,
            dataTask: URLSessionDataTask,
            willCacheResponse proposedResponse: CachedURLResponse,
            completionHandler: @escaping (CachedURLResponse?) -> Void
        ) {
            // Never buffer multi-hundred-MB immutable videos inside URLCache RAM.
            completionHandler(nil)
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            closeHandle()

            lock.lock()
            let savedWriteErr = writeError
            let http = httpResponse
            let errBuf = errorBuffer
            let finalBytes = receivedBytes
            let total = totalExpectedBytes
            lock.unlock()

            if let savedWriteErr {
                resumeOnce(.failure(savedWriteErr))
                return
            }
            if let error {
                resumeOnce(.failure(error))
                return
            }
            guard let http else {
                resumeOnce(.failure(APIClientError.invalidResponse))
                return
            }
            guard (200...299).contains(http.statusCode) else {
                let msg = (try? JSONSerialization.jsonObject(with: errBuf) as? [String: Any])?["error"] as? String
                    ?? String(data: errBuf, encoding: .utf8)
                    ?? "Unknown error"
                resumeOnce(.failure(APIClientError.httpError(http.statusCode, msg)))
                return
            }
            onProgress?(finalBytes, total ?? finalBytes)
            resumeOnce(.success(http))
        }
    }

    func downloadMasterToTempFile(
        hash: String,
        preferredFilename: String? = nil,
        expectedSizeBytes: Int64? = nil,
        isVideo: Bool = false,
        allowParallelRanges: Bool = true,
        onProgress: (@Sendable (Int64, Int64?) -> Void)? = nil
    ) async throws -> URL {
        let shareDir = StorageCleanupService.makeScopedTempDirectory(prefix: "photohub_share")
        return try await downloadMasterToDirectory(
            hash: hash,
            destinationDir: shareDir,
            preferredFilename: preferredFilename,
            expectedSizeBytes: expectedSizeBytes,
            isVideo: isVideo,
            allowParallelRanges: allowParallelRanges,
            onProgress: onProgress
        )
    }

    func downloadMasterToDirectory(
        hash: String,
        destinationDir: URL,
        preferredFilename: String? = nil,
        expectedSizeBytes: Int64? = nil,
        isVideo: Bool = false,
        allowParallelRanges: Bool = true,
        onProgress: (@Sendable (Int64, Int64?) -> Void)? = nil
    ) async throws -> URL {
        let path = "/api/photo/\(hash)?download=1"
        let inferredFallback = isVideo
            ? "video_\(String(hash.prefix(8))).mp4"
            : "photo_\(String(hash.prefix(8))).jpg"

        if !allowParallelRanges {
            return try await downloadToDirectory(
                path: path,
                destinationDir: destinationDir,
                preferredFilename: preferredFilename,
                fallbackFilename: inferredFallback,
                expectedSizeBytes: expectedSizeBytes,
                onProgress: onProgress
            )
        }

        if let expectedSizeBytes, expectedSizeBytes > 0, expectedSizeBytes < Self.smallSingleStreamThresholdBytes {
            return try await downloadToDirectory(
                path: path,
                destinationDir: destinationDir,
                preferredFilename: preferredFilename,
                fallbackFilename: inferredFallback,
                expectedSizeBytes: expectedSizeBytes,
                onProgress: onProgress
            )
        }

        do {
            return try await downloadWithParallelRanges(
                path: path,
                destinationDir: destinationDir,
                preferredFilename: preferredFilename,
                fallbackFilename: inferredFallback,
                expectedSizeBytes: expectedSizeBytes,
                onProgress: onProgress
            )
        } catch is CancellationError {
            throw CancellationError()
        } catch let apiErr as APIClientError {
            if case .httpError(let code, _) = apiErr, (code == 401 || code == 404) {
                throw apiErr
            }
            if Self.shouldRetryWithProxyFallback(for: apiErr) {
                Self.recordDirectS3Failure()
            }
            try Task.checkCancellation()
            return try await downloadToDirectory(
                path: path,
                destinationDir: destinationDir,
                preferredFilename: preferredFilename,
                fallbackFilename: inferredFallback,
                expectedSizeBytes: expectedSizeBytes,
                onProgress: onProgress
            )
        } catch {
            if (error as? URLError)?.code == .cancelled {
                throw error
            }
            if Self.shouldRetryWithProxyFallback(for: error) {
                Self.recordDirectS3Failure()
            }
            // Fall back cleanly to a single HTTP stream when parallel 206 Range segments
            // are unsupported, reset, or throttled by a reverse proxy / tunnel / home upload.
            try Task.checkCancellation()
            return try await downloadToDirectory(
                path: path,
                destinationDir: destinationDir,
                preferredFilename: preferredFilename,
                fallbackFilename: inferredFallback,
                expectedSizeBytes: expectedSizeBytes,
                onProgress: onProgress
            )
        }
    }

    func downloadVideoProxyToTempFile(hash: String) async throws -> URL {
        let shareDir = StorageCleanupService.makeScopedTempDirectory(prefix: "photohub_share")
        return try await downloadToDirectory(
            path: "/api/photo/\(hash)/video-proxy",
            destinationDir: shareDir,
            preferredFilename: "\(String(hash.prefix(16))).mp4",
            fallbackFilename: "\(String(hash.prefix(16))).mp4"
        )
    }

    private func streamRequest(
        _ request: URLRequest,
        toPartURL partURL: URL,
        appendOffset: Int64 = 0,
        knownTotalBytes: Int64? = nil,
        expectedStatus206Only: Bool = false,
        onProgress: (@Sendable (Int64, Int64?) -> Void)? = nil
    ) async throws -> URLResponse {
        var streamReq = request
        streamReq.cachePolicy = .reloadIgnoringLocalCacheData
        let delegate = StreamingDownloadDelegate(
            partURL: partURL,
            appendOffset: appendOffset,
            knownTotalBytes: knownTotalBytes,
            expectedStatus206Only: expectedStatus206Only,
            onProgress: onProgress
        )
        let task = pooledSession.dataTask(with: streamReq)
        task.delegate = delegate

        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                delegate.attachContinuation(continuation)
                task.resume()
            }
        } onCancel: {
            task.cancel()
            delegate.failWithCancellation(CancellationError())
        }
    }

    private func downloadWithParallelRanges(
        path: String,
        destinationDir: URL,
        preferredFilename: String?,
        fallbackFilename: String,
        expectedSizeBytes: Int64? = nil,
        onProgress: (@Sendable (Int64, Int64?) -> Void)? = nil
    ) async throws -> URL {
        let queryItems: [URLQueryItem] = Self.shouldUseProxyFallbackForMedia
            ? [URLQueryItem(name: "proxy", value: "1")]
            : []
        let url = try makeURL(path, queryItems: queryItems)
        let fm = FileManager.default
        try fm.createDirectory(at: destinationDir, withIntermediateDirectories: true)

        let partURL = destinationDir.appendingPathComponent(".part_\(UUID().uuidString.prefix(8))")
        try? fm.removeItem(at: partURL)
        defer {
            try? fm.removeItem(at: partURL)
        }

        let rawFD = open(partURL.path, O_RDWR | O_CREAT | O_TRUNC, S_IRUSR | S_IWUSR)
        guard rawFD >= 0 else {
            throw SegmentedDownloadFallback.unsupported
        }
        let sharedFD = SharedFileDescriptor(fd: rawFD)
        defer {
            sharedFD.closeDescriptor()
        }

        let initialWindow: Int64 = {
            if let exp = expectedSizeBytes, exp >= 16 * 1024 * 1024 {
                return min(4 * 1024 * 1024, max(Self.initialRangeBytes, exp / 5))
            }
            return Self.initialRangeBytes
        }()

        var initialReq = URLRequest(url: url)
        initialReq.httpMethod = "GET"
        initialReq.cachePolicy = .reloadIgnoringLocalCacheData
        applyAuth(to: &initialReq)
        initialReq.setValue("bytes=0-\(initialWindow - 1)", forHTTPHeaderField: "Range")

        let progressTracker = DownloadProgressTracker(
            totalBytes: expectedSizeBytes.flatMap { $0 > 0 ? $0 : nil },
            onProgress: onProgress
        )
        let initialDelegate = DirectRangePWriteDelegate(
            sharedFD: sharedFD,
            startOffset: 0,
            expectedStatus206Only: false,
            preallocateFromContentRange: true,
            progressTracker: progressTracker
        )
        let session = pooledSession
        let initialTask = session.dataTask(with: initialReq)
        initialTask.delegate = initialDelegate
        initialTask.resume()

        let http: HTTPURLResponse = try await withTaskCancellationHandler {
            try await initialDelegate.awaitHeaders()
        } onCancel: {
            initialTask.cancel()
            initialDelegate.cancel(with: CancellationError())
        }

        let destFilename = resolveDestinationFilename(
            response: http,
            preferredFilename: preferredFilename,
            fallbackFilename: fallbackFilename
        )
        let destURL = destinationDir.appendingPathComponent(destFilename)

        let rangeInfo = (http.statusCode == 206)
            ? parseContentRange(http.value(forHTTPHeaderField: "Content-Range"))
            : nil

        // If server sent full 200 OK or full file fit inside segment 0, just await segment 0 completion.
        if rangeInfo == nil || rangeInfo!.start != 0 || rangeInfo!.end + 1 >= rangeInfo!.total {
            if http.statusCode != 200 && rangeInfo == nil {
                initialTask.cancel()
                initialDelegate.cancel(with: SegmentedDownloadFallback.unsupported)
                throw SegmentedDownloadFallback.unsupported
            }
            let written = try await withTaskCancellationHandler {
                try await initialDelegate.awaitCompletion()
            } onCancel: {
                initialTask.cancel()
                initialDelegate.cancel(with: CancellationError())
            }
            sharedFD.closeDescriptor()
            if let rangeInfo, written != rangeInfo.total {
                throw SegmentedDownloadFallback.unsupported
            }
            try? fm.removeItem(at: destURL)
            try fm.moveItem(at: partURL, to: destURL)
            onProgress?(written, written)
            return destURL
        }

        let parsedRange = rangeInfo!
        let totalSize = parsedRange.total
        let expectedInitialBytes = (parsedRange.end - parsedRange.start) + 1
        let maxSegs = totalSize >= 12 * 1024 * 1024 ? Self.maxExtraParallelSegments : 3
        let remainingRanges = Self.buildRemainingRanges(
            startOffset: parsedRange.end + 1,
            totalSize: totalSize,
            maxSegments: maxSegs
        )

        let resolvedURL = http.url ?? url
        let sameHost = (resolvedURL.host?.lowercased() == url.host?.lowercased())
        let bearerToken = sameHost ? settings.authToken.trimmingCharacters(in: .whitespacesAndNewlines) : ""

        // Stream segment 0 (already in flight!) AND all remaining byte ranges directly into `sharedFD`
        // via POSIX `pwrite` — zero intermediate segment files, zero double disk copy, works for 4K videos too!
        do {
            try await withThrowingTaskGroup(of: Void.self) { group in
                group.addTask {
                    let initialWritten = try await withTaskCancellationHandler {
                        try await initialDelegate.awaitCompletion()
                    } onCancel: {
                        initialTask.cancel()
                        initialDelegate.cancel(with: CancellationError())
                    }
                    guard initialWritten == expectedInitialBytes else {
                        throw SegmentedDownloadFallback.unsupported
                    }
                }
                for segRange in remainingRanges {
                    group.addTask {
                        try await Self.streamRangeSegmentDirect(
                            session: session,
                            targetURL: resolvedURL,
                            bearerToken: bearerToken,
                            range: segRange,
                            sharedFD: sharedFD,
                            progressTracker: progressTracker
                        )
                    }
                }
                try await group.waitForAll()
            }
        } catch {
            initialTask.cancel()
            initialDelegate.cancel(with: error)
            throw error
        }

        sharedFD.closeDescriptor()

        let finalAttrs = try? fm.attributesOfItem(atPath: partURL.path)
        let writtenTotal = (finalAttrs?[.size] as? NSNumber)?.int64Value ?? 0
        guard writtenTotal == totalSize else {
            throw SegmentedDownloadFallback.unsupported
        }

        try? fm.removeItem(at: destURL)
        try fm.moveItem(at: partURL, to: destURL)
        onProgress?(totalSize, totalSize)
        return destURL
    }

    private static func streamRangeSegmentDirect(
        session: URLSession,
        targetURL: URL,
        bearerToken: String,
        range: ClosedRange<Int64>,
        sharedFD: SharedFileDescriptor,
        progressTracker: DownloadProgressTracker
    ) async throws {
        var req = URLRequest(url: targetURL)
        req.httpMethod = "GET"
        req.cachePolicy = .reloadIgnoringLocalCacheData
        req.setValue("bytes=\(range.lowerBound)-\(range.upperBound)", forHTTPHeaderField: "Range")
        if !bearerToken.isEmpty {
            req.setValue("Bearer \(bearerToken)", forHTTPHeaderField: "Authorization")
        }

        let delegate = DirectRangePWriteDelegate(
            sharedFD: sharedFD,
            startOffset: range.lowerBound,
            expectedStatus206Only: true,
            preallocateFromContentRange: false,
            progressTracker: progressTracker
        )
        let task = session.dataTask(with: req)
        task.delegate = delegate
        task.resume()

        let written = try await withTaskCancellationHandler {
            try await delegate.awaitCompletion()
        } onCancel: {
            task.cancel()
            delegate.cancel(with: CancellationError())
        }

        let expectedLen = (range.upperBound - range.lowerBound) + 1
        guard written == expectedLen else {
            throw SegmentedDownloadFallback.unsupported
        }
    }

    private func parseContentRange(_ header: String?) -> (start: Int64, end: Int64, total: Int64)? {
        guard let header else { return nil }
        let trimmed = header.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.lowercased().hasPrefix("bytes ") else { return nil }
        let rest = trimmed.dropFirst(6)
        let parts = rest.split(separator: "/", maxSplits: 1)
        guard parts.count == 2,
              let total = Int64(parts[1].trimmingCharacters(in: .whitespaces)) else {
            return nil
        }
        let bounds = parts[0].split(separator: "-", maxSplits: 1)
        guard bounds.count == 2,
              let start = Int64(bounds[0].trimmingCharacters(in: .whitespaces)),
              let end = Int64(bounds[1].trimmingCharacters(in: .whitespaces)),
              start >= 0, end >= start, total > end else {
            return nil
        }
        return (start, end, total)
    }

    private static func buildRemainingRanges(
        startOffset: Int64,
        totalSize: Int64,
        maxSegments: Int
    ) -> [ClosedRange<Int64>] {
        let remaining = totalSize - startOffset
        guard remaining > 0, maxSegments > 0 else { return [] }
        let minSegmentBytes: Int64 = 1_048_576
        let count = min(maxSegments, max(1, Int(remaining / minSegmentBytes)))
        if count <= 1 {
            return [startOffset...(totalSize - 1)]
        }
        let step = (remaining + Int64(count) - 1) / Int64(count)
        var ranges: [ClosedRange<Int64>] = []
        ranges.reserveCapacity(count)
        var cursor = startOffset
        while cursor < totalSize {
            let end = min(totalSize - 1, cursor + step - 1)
            ranges.append(cursor...end)
            cursor = end + 1
        }
        return ranges
    }

    private func downloadToDirectory(
        path: String,
        destinationDir: URL,
        preferredFilename: String?,
        fallbackFilename: String,
        expectedSizeBytes: Int64? = nil,
        onProgress: (@Sendable (Int64, Int64?) -> Void)? = nil
    ) async throws -> URL {
        try await withMediaProxyFallback { forceProxy in
            let queryItems: [URLQueryItem] = forceProxy ? [URLQueryItem(name: "proxy", value: "1")] : []
            let url = try makeURL(path, queryItems: queryItems)
            var request = URLRequest(url: url)
            request.httpMethod = "GET"
            applyAuth(to: &request)

            try FileManager.default.createDirectory(at: destinationDir, withIntermediateDirectories: true)
            let partURL = destinationDir.appendingPathComponent(".stream_\(UUID().uuidString.prefix(8))")
            defer {
                try? FileManager.default.removeItem(at: partURL)
            }

            let response = try await streamRequest(
                request,
                toPartURL: partURL,
                appendOffset: 0,
                knownTotalBytes: expectedSizeBytes.flatMap { $0 > 0 ? $0 : nil },
                expectedStatus206Only: false,
                onProgress: onProgress
            )

            let destFilename = resolveDestinationFilename(
                response: response,
                preferredFilename: preferredFilename,
                fallbackFilename: fallbackFilename
            )
            let destURL = destinationDir.appendingPathComponent(destFilename)
            try? FileManager.default.removeItem(at: destURL)
            try FileManager.default.moveItem(at: partURL, to: destURL)
            return destURL
        }
    }

    private func resolveDestinationFilename(
        response: URLResponse,
        preferredFilename: String?,
        fallbackFilename: String
    ) -> String {
        let serverSuggestedName = extractFilename(from: response)
        let nonEmptyPreferred: String? = {
            guard let trimmed = preferredFilename?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !trimmed.isEmpty else {
                return nil
            }
            return trimmed
        }()
        let preferredHasExt = nonEmptyPreferred.map { !URL(fileURLWithPath: $0).pathExtension.isEmpty } ?? false
        let mimeFallback = inferFilenameFromMime(response, fallback: fallbackFilename)
        let rawFilename: String
        if let nonEmptyPreferred, preferredHasExt {
            rawFilename = nonEmptyPreferred
        } else if let serverSuggestedName, !URL(fileURLWithPath: serverSuggestedName).pathExtension.isEmpty {
            rawFilename = serverSuggestedName
        } else {
            rawFilename = mimeFallback
        }
        let safeFilename = URL(fileURLWithPath: rawFilename).lastPathComponent
        return safeFilename.isEmpty ? mimeFallback : safeFilename
    }

    private func inferFilenameFromMime(_ response: URLResponse, fallback: String) -> String {
        guard let mime = (response as? HTTPURLResponse)?
            .value(forHTTPHeaderField: "Content-Type")?
            .split(separator: ";").first?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() else {
            return fallback
        }
        let stem = URL(fileURLWithPath: fallback).deletingPathExtension().lastPathComponent
        switch mime {
        case "video/mp4": return "\(stem).mp4"
        case "video/quicktime": return "\(stem).mov"
        case "video/x-m4v": return "\(stem).m4v"
        case "video/3gpp": return "\(stem).3gp"
        case "image/heic": return "\(stem).heic"
        case "image/png": return "\(stem).png"
        case "image/webp": return "\(stem).webp"
        case "image/jpeg": return "\(stem).jpg"
        default: return fallback
        }
    }

    private func extractFilename(from response: URLResponse) -> String? {
        guard let http = response as? HTTPURLResponse,
              let disposition = http.value(forHTTPHeaderField: "Content-Disposition") else {
            return nil
        }
        if let utf8Range = disposition.range(of: "filename*=UTF-8''", options: .caseInsensitive) {
            var val = String(disposition[utf8Range.upperBound...])
            if let semi = val.firstIndex(of: ";") {
                val = String(val[..<semi])
            }
            val = val.trimmingCharacters(in: CharacterSet(charactersIn: " \"'"))
            return val.removingPercentEncoding ?? val
        }
        guard let range = disposition.range(of: "filename=", options: .caseInsensitive) else {
            return nil
        }
        var value = String(disposition[range.upperBound...])
        if let semi = value.firstIndex(of: ";") {
            value = String(value[..<semi])
        }
        value = value.trimmingCharacters(in: CharacterSet(charactersIn: " \"'"))
        return value.removingPercentEncoding ?? value
    }

    func checkHash(_ sha256: String) async throws -> CheckResponse {
        let url = try makeURL("/api/check/\(sha256)")
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        applyAuth(to: &request)

        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        return try JSONDecoder().decode(CheckResponse.self, from: data)
    }

    private struct CheckExistingHashesResponse: Decodable, Sendable {
        let success: Bool?
        let existing: [String]?
        let missing: [String]?
    }

    private static let retryBackoffSeconds: [Double] = [2.0, 4.0, 8.0]

    private static func isRetryableStatusCode(_ statusCode: Int) -> Bool {
        statusCode == 429 || (statusCode >= 500 && statusCode != 507)
    }

    private static func retryDelayNanoseconds(attempt: Int, retryAfterHeader: String? = nil) -> UInt64 {
        let expSec = retryBackoffSeconds[min(attempt, retryBackoffSeconds.count - 1)]
        let headerSec = retryAfterHeader.flatMap { Double($0.trimmingCharacters(in: .whitespacesAndNewlines)) } ?? 0
        let chosenSec = min(30.0, max(expSec, headerSec))
        return UInt64(chosenSec * 1_000_000_000)
    }

    private func performRequestWithBackoff(_ request: URLRequest) async throws -> (Data, URLResponse) {
        var lastError: Error?
        for attempt in 0...Self.retryBackoffSeconds.count {
            try Task.checkCancellation()
            do {
                let (data, response) = try await pooledSession.data(for: request)
                if let http = response as? HTTPURLResponse,
                   Self.isRetryableStatusCode(http.statusCode),
                   attempt < Self.retryBackoffSeconds.count {
                    let waitNs = Self.retryDelayNanoseconds(
                        attempt: attempt,
                        retryAfterHeader: http.value(forHTTPHeaderField: "Retry-After")
                    )
                    try await Task.sleep(nanoseconds: waitNs)
                    continue
                }
                return (data, response)
            } catch let error as CancellationError {
                throw error
            } catch {
                lastError = error
                if attempt < Self.retryBackoffSeconds.count {
                    let waitNs = Self.retryDelayNanoseconds(attempt: attempt)
                    try await Task.sleep(nanoseconds: waitNs)
                    continue
                }
                throw error
            }
        }
        throw lastError ?? APIClientError.invalidResponse
    }

    /// Batch pre-check against `POST /api/upload/check-hashes` in chunks of 100.
    /// Returns the set of lowercased SHA-256 hashes already backed up on the server.
    func checkExistingHashes(_ hashes: [String]) async throws -> Set<String> {
        var seen = Set<String>()
        let cleaned: [String] = hashes.compactMap { raw in
            let norm = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard norm.count >= 16, norm.count <= 128, seen.insert(norm).inserted else { return nil }
            return norm
        }
        guard !cleaned.isEmpty else { return [] }

        var existingSet = Set<String>()
        var idx = 0
        while idx < cleaned.count {
            try Task.checkCancellation()
            let end = min(cleaned.count, idx + 100)
            let chunk = Array(cleaned[idx..<end])
            idx = end

            let url = try makeURL("/api/upload/check-hashes")
            var request = URLRequest(url: url)
            request.httpMethod = "POST"
            request.timeoutInterval = 30
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            applyAuth(to: &request)
            request.httpBody = try JSONSerialization.data(withJSONObject: ["hashes": chunk])

            let (data, response) = try await performRequestWithBackoff(request)
            try validateHTTP(response: response, data: data)
            let decoded = try JSONDecoder().decode(CheckExistingHashesResponse.self, from: data)
            if let existing = decoded.existing {
                for h in existing {
                    existingSet.insert(h.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
                }
            }
        }
        return existingSet
    }

    /// Batch pre-check against `POST /api/check` in chunks of 100 hashes (falling back to `/api/check/batch`
    /// for older servers), returning full per-hash metadata (`exists`, `isLivePhoto`, `pairedVideoHash`,
    /// `isMotionPhoto`, `assetRole`, `storageState`, `safeToDeleteLocal`, `inTrash`).
    func checkHashesBatch(_ hashes: [String]) async throws -> [String: CheckResponse] {
        var seen = Set<String>()
        let cleaned: [String] = hashes.compactMap { raw in
            let norm = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !norm.isEmpty, seen.insert(norm).inserted else { return nil }
            return norm
        }
        guard !cleaned.isEmpty else { return [:] }

        var merged: [String: CheckResponse] = [:]
        var idx = 0
        while idx < cleaned.count {
            try Task.checkCancellation()
            let end = min(cleaned.count, idx + 100)
            let chunk = Array(cleaned[idx..<end])
            idx = end

            let primaryURL = try makeURL("/api/check")
            var request = URLRequest(url: primaryURL)
            request.httpMethod = "POST"
            request.timeoutInterval = 30
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            applyAuth(to: &request)
            request.httpBody = try JSONSerialization.data(withJSONObject: ["hashes": chunk])

            var (data, response) = try await performRequestWithBackoff(request)
            if let http = response as? HTTPURLResponse, http.statusCode == 400 || http.statusCode == 404 {
                let fallbackURL = try makeURL("/api/check/batch")
                var fallbackReq = request
                fallbackReq.url = fallbackURL
                (data, response) = try await performRequestWithBackoff(fallbackReq)
            }
            try validateHTTP(response: response, data: data)
            let decoded = try JSONDecoder().decode(BatchCheckResponse.self, from: data)
            if let results = decoded.results {
                for (hashKey, checkItem) in results {
                    merged[hashKey.lowercased()] = checkItem
                }
            }
        }
        return merged
    }

    func setOriginalProtected(masterHash: String, protected: Bool) async throws -> ServerPhoto {
        let url = try makeURL("/api/photo/\(masterHash)/protect-original")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(to: &request)
        request.httpBody = try JSONSerialization.data(withJSONObject: [
            "keepOriginalOnDevice": protected,
        ])

        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        let decoded = try JSONDecoder().decode(ProtectOriginalResponse.self, from: data)
        guard decoded.success, let updated = decoded.photo else {
            throw APIClientError.invalidResponse
        }
        LocalProxyStore.shared.updatePhoto(
            updated,
            baseURL: settings.normalizedBaseURL,
            apiKey: settings.apiKey,
            notify: true
        )
        invalidatePhotosETagCache()
        return updated
    }

    /// Marks up to hundreds of restored originals protected in a single HTTP request + atomic server persist,
    /// automatically falling back to single-item calls when connected to an older backend.
    func setOriginalsProtectedBatch(
        masterHashes: [String],
        protected: Bool,
        notifyStore: Bool = false
    ) async throws -> [ServerPhoto] {
        var seen = Set<String>()
        let cleaned = masterHashes.compactMap { raw -> String? in
            let norm = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !norm.isEmpty, seen.insert(norm).inserted else { return nil }
            return norm
        }
        guard !cleaned.isEmpty else { return [] }

        var allUpdated: [ServerPhoto] = []
        var idx = 0
        while idx < cleaned.count {
            let end = min(cleaned.count, idx + 200)
            let chunk = Array(cleaned[idx..<end])
            idx = end

            let url = try makeURL("/api/photos/protect-original")
            var request = URLRequest(url: url)
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            applyAuth(to: &request)
            request.httpBody = try JSONSerialization.data(withJSONObject: [
                "hashes": chunk,
                "keepOriginalOnDevice": protected,
            ])

            let (data, response) = try await pooledSession.data(for: request)
            if let http = response as? HTTPURLResponse, http.statusCode == 404 {
                // Graceful fallback for older servers without batch protect endpoint
                for h in chunk {
                    if let single = try? await setOriginalProtected(masterHash: h, protected: protected) {
                        allUpdated.append(single)
                    }
                }
                continue
            }
            try validateHTTP(response: response, data: data)
            let decoded = try JSONDecoder().decode(BatchProtectOriginalResponse.self, from: data)
            if let photos = decoded.photos {
                allUpdated.append(contentsOf: photos)
            }
        }

        if !allUpdated.isEmpty {
            LocalProxyStore.shared.updatePhotos(
                allUpdated,
                baseURL: settings.normalizedBaseURL,
                apiKey: settings.apiKey,
                notify: notifyStore
            )
            invalidatePhotosETagCache()
        }
        return allUpdated
    }

    func deleteServerPhoto(hash: String) async throws {
        let cleanHash = hash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !cleanHash.isEmpty else {
            throw APIClientError.invalidResponse
        }
        let url = try makeURL("/api/photo/\(cleanHash)")
        var request = URLRequest(url: url)
        request.httpMethod = "DELETE"
        applyAuth(to: &request)

        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)

        LocalProxyStore.shared.removePhoto(
            hash: cleanHash,
            baseURL: settings.normalizedBaseURL,
            apiKey: settings.apiKey,
            notify: true
        )
        LocalProxyTracker.shared.clearRestoredProtection(masterHash: cleanHash)
        OriginalDownloadCache.shared.removeCachedOriginals(hashes: [cleanHash])
    }

    func deleteServerPhotosBatch(hashes: [String]) async throws -> DeletePhotosResult {
        var seen = Set<String>()
        let cleaned = hashes.compactMap { raw -> String? in
            let norm = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !norm.isEmpty, seen.insert(norm).inserted else { return nil }
            return norm
        }
        guard !cleaned.isEmpty else {
            return DeletePhotosResult(success: true, deleted: [], missing: [], freedBytes: 0)
        }

        var allDeleted: [String] = []
        var allMissing: [String] = []
        var totalFreed: Int64 = 0
        var anyFailed = false

        var idx = 0
        while idx < cleaned.count {
            let end = min(cleaned.count, idx + 200)
            let chunk = Array(cleaned[idx..<end])
            idx = end

            let url = try makeURL("/api/photos/delete")
            var request = URLRequest(url: url)
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            applyAuth(to: &request)
            request.httpBody = try JSONSerialization.data(withJSONObject: ["hashes": chunk])

            let (data, response) = try await pooledSession.data(for: request)
            try validateHTTP(response: response, data: data)
            let decoded = try JSONDecoder().decode(DeletePhotosResult.self, from: data)
            if !decoded.success {
                anyFailed = true
            }
            if let deleted = decoded.deleted {
                allDeleted.append(contentsOf: deleted)
            }
            if let missing = decoded.missing {
                allMissing.append(contentsOf: missing)
            }
            totalFreed += decoded.freedBytes ?? 0
        }

        let toEvict = allDeleted + allMissing
        if !toEvict.isEmpty {
            LocalProxyStore.shared.removePhotos(
                hashes: toEvict,
                baseURL: settings.normalizedBaseURL,
                apiKey: settings.apiKey,
                notify: true
            )
            for h in toEvict {
                LocalProxyTracker.shared.clearRestoredProtection(masterHash: h)
            }
            OriginalDownloadCache.shared.removeCachedOriginals(hashes: toEvict)
        }

        return DeletePhotosResult(
            success: !anyFailed,
            deleted: allDeleted,
            missing: allMissing,
            freedBytes: totalFreed
        )
    }

    func setPhotoFavorite(masterHash: String, favorite: Bool) async throws -> ServerPhoto {
        let cleanHash = masterHash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let url = try makeURL("/api/photo/\(cleanHash)/favorite")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(to: &request)
        request.httpBody = try JSONSerialization.data(withJSONObject: ["isFavorite": favorite])

        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        let decoded = try JSONDecoder().decode(FavoriteResponse.self, from: data)
        guard decoded.success, let updated = decoded.photo else {
            throw APIClientError.invalidResponse
        }
        LocalProxyStore.shared.updatePhoto(
            updated,
            baseURL: settings.normalizedBaseURL,
            apiKey: settings.apiKey,
            notify: true
        )
        invalidatePhotosETagCache()
        return updated
    }

    func fetchTrashPhotos(limit: Int = 500, offset: Int = 0) async throws -> TrashListResult {
        var components = URLComponents(url: try makeURL("/api/photos/trash"), resolvingAgainstBaseURL: false)
        components?.queryItems = [
            URLQueryItem(name: "limit", value: String(limit)),
            URLQueryItem(name: "offset", value: String(offset)),
        ]
        guard let url = components?.url else {
            throw APIClientError.invalidServerURL
        }
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        applyAuth(to: &request)

        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        let decoded = try JSONDecoder().decode(TrashListResponse.self, from: data)
        let items = decoded.photos ?? []
        return TrashListResult(
            photos: items,
            total: decoded.total ?? items.count,
            trashBytes: decoded.trashBytes ?? items.reduce(0) { $0 + max(0, $1.size) }
        )
    }

    func moveServerPhotosToTrash(hashes: [String]) async throws -> DeletePhotosResult {
        var seen = Set<String>()
        let cleaned = hashes.compactMap { raw -> String? in
            let norm = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !norm.isEmpty, seen.insert(norm).inserted else { return nil }
            return norm
        }
        guard !cleaned.isEmpty else {
            return DeletePhotosResult(success: true, deleted: [], missing: [], freedBytes: 0)
        }

        let url = try makeURL("/api/photos/trash")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(to: &request)
        request.httpBody = try JSONSerialization.data(withJSONObject: ["hashes": cleaned])

        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        let decoded = try JSONDecoder().decode(DeletePhotosResult.self, from: data)
        let toEvict = (decoded.deleted ?? []) + (decoded.missing ?? [])
        if !toEvict.isEmpty {
            LocalProxyStore.shared.removePhotos(
                hashes: toEvict,
                baseURL: settings.normalizedBaseURL,
                apiKey: settings.apiKey,
                notify: true
            )
            for h in toEvict {
                LocalProxyTracker.shared.clearRestoredProtection(masterHash: h)
            }
            OriginalDownloadCache.shared.removeCachedOriginals(hashes: toEvict)
        }
        return decoded
    }

    func restoreServerPhotosFromTrash(hashes: [String]) async throws -> [String] {
        var seen = Set<String>()
        let cleaned = hashes.compactMap { raw -> String? in
            let norm = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !norm.isEmpty, seen.insert(norm).inserted else { return nil }
            return norm
        }
        guard !cleaned.isEmpty else { return [] }

        let url = try makeURL("/api/photos/trash/restore")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(to: &request)
        request.httpBody = try JSONSerialization.data(withJSONObject: ["hashes": cleaned])

        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        let decoded = try JSONDecoder().decode(TrashRestoreResponse.self, from: data)
        Self.photosETagLock.lock()
        Self.photosETagByScope.removeValue(forKey: photosCacheScopeKey())
        Self.photosETagLock.unlock()
        return decoded.restored ?? []
    }

    func emptyServerTrash(hashes: [String]? = nil) async throws -> DeletePhotosResult {
        let url = try makeURL("/api/photos/trash/empty")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(to: &request)
        var body: [String: Any] = [:]
        if let hashes, !hashes.isEmpty {
            body["hashes"] = hashes.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
        }
        request.httpBody = try JSONSerialization.data(withJSONObject: body)

        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        return try JSONDecoder().decode(DeletePhotosResult.self, from: data)
    }

    func createShareLink(
        hashes: [String],
        title: String,
        expiresInHours: Int,
        passcode: String
    ) async throws -> ShareLinkResult {
        let url = try makeURL("/api/shares")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(to: &request)
        var payload: [String: Any] = [
            "hashes": hashes.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() },
            "title": title,
            "expiresInHours": expiresInHours,
        ]
        let trimmedPass = passcode.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedPass.isEmpty {
            payload["passcode"] = trimmedPass
        }
        request.httpBody = try JSONSerialization.data(withJSONObject: payload)

        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        let decoded = try JSONDecoder().decode(CreateShareResponse.self, from: data)
        guard decoded.success, let share = decoded.share else {
            throw APIClientError.invalidResponse
        }
        // Prefer gateway public URL when share.url is relative or points to an internal storage node
        let resolvedUrl: String = {
            if let sharePath = share.sharePath, !sharePath.isEmpty,
               let gatewayBase = settings.gatewayURL {
                let baseStr = gatewayBase.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                let path = sharePath.hasPrefix("/") ? sharePath : "/\(sharePath)"
                return baseStr + path
            }
            if share.url.hasPrefix("http://") || share.url.hasPrefix("https://") {
                return share.url
            }
            if let base = settings.gatewayURL ?? settings.normalizedBaseURL {
                let baseStr = base.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                let path = share.url.hasPrefix("/") ? share.url : "/\(share.url)"
                return baseStr + path
            }
            return share.url
        }()
        return ShareLinkResult(
            token: share.token,
            url: resolvedUrl,
            sharePath: share.sharePath,
            title: share.title,
            itemCount: share.itemCount,
            expiresAt: share.expiresAt,
            hasPasscode: share.hasPasscode
        )
    }

    struct ServerAlbum: Identifiable, Decodable {
        let id: String
        let name: String
        let category: String
        let description: String?
        let coverHash: String?
        let photoCount: Int
        let hashes: [String]?
        let createdAt: String?
        let updatedAt: String?

        enum CodingKeys: String, CodingKey {
            case id, name, category, description, coverHash, photoCount, itemCount, hashes, photoHashes, createdAt, updatedAt
        }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            self.id = (try? c.decode(String.self, forKey: .id)) ?? UUID().uuidString
            self.name = (try? c.decode(String.self, forKey: .name)) ?? "Untitled Album"
            self.category = (try? c.decode(String.self, forKey: .category)) ?? "General"
            self.description = try? c.decodeIfPresent(String.self, forKey: .description)
            self.coverHash = try? c.decodeIfPresent(String.self, forKey: .coverHash)
            let decodedHashes = (try? c.decodeIfPresent([String].self, forKey: .hashes))
                ?? (try? c.decodeIfPresent([String].self, forKey: .photoHashes))
            self.hashes = decodedHashes
            let count = (try? c.decodeIfPresent(Int.self, forKey: .photoCount))
                ?? (try? c.decodeIfPresent(Int.self, forKey: .itemCount))
                ?? (decodedHashes?.count ?? 0)
            self.photoCount = count
            self.createdAt = try? c.decodeIfPresent(String.self, forKey: .createdAt)
            self.updatedAt = try? c.decodeIfPresent(String.self, forKey: .updatedAt)
        }
    }

    struct ServerAlbumsResponse: Decodable {
        let success: Bool?
        let albums: [ServerAlbum]?
    }

    struct ServerAlbumDetailResponse: Decodable {
        let success: Bool?
        let album: ServerAlbum?
        let photos: [ServerPhoto]?
    }

    struct ServerAlbumMutationResponse: Decodable {
        let success: Bool?
        let album: ServerAlbum?
    }

    struct CleanupSuggestionGroup: Identifiable, Decodable {
        let id: String
        let kind: String?
        let title: String?
        let keepHash: String?
        let suggestedTrashHashes: [String]?
        let reclaimableBytes: Int64?
        let photos: [ServerPhoto]?
    }

    struct CleanupSuggestionsResponse: Decodable {
        let success: Bool
        let similarGroups: [CleanupSuggestionGroup]?
        let blurryPhotos: [ServerPhoto]?
        let totalReclaimableBytes: Int64?
    }

    struct MetadataUpdateResponse: Decodable {
        let success: Bool
        let photo: ServerPhoto?
    }

    func updatePhotoMetadata(
        masterHash: String,
        photoDate: String? = nil,
        locationLabel: String? = nil,
        gpsLat: Double? = nil,
        gpsLng: Double? = nil
    ) async throws -> ServerPhoto {
        let cleanHash = masterHash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let url = try makeURL("/api/photo/\(cleanHash)/metadata")
        var request = URLRequest(url: url)
        request.httpMethod = "PATCH"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(to: &request)
        var payload: [String: Any] = [:]
        if let photoDate { payload["photoDate"] = photoDate }
        if let locationLabel { payload["locationLabel"] = locationLabel }
        if let gpsLat, let gpsLng {
            payload["gpsLat"] = gpsLat
            payload["gpsLng"] = gpsLng
        }
        request.httpBody = try JSONSerialization.data(withJSONObject: payload)
        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        let decoded = try JSONDecoder().decode(MetadataUpdateResponse.self, from: data)
        guard decoded.success, let updated = decoded.photo else {
            throw APIClientError.invalidResponse
        }
        return updated
    }

    func fetchAlbums() async throws -> [ServerAlbum] {
        let url = try makeURL("/api/albums")
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        applyAuth(to: &request)
        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        if let wrapped = try? JSONDecoder().decode(ServerAlbumsResponse.self, from: data),
           let list = wrapped.albums {
            return list
        }
        if let bare = try? JSONDecoder().decode([ServerAlbum].self, from: data) {
            return bare
        }
        let decoded = try JSONDecoder().decode(ServerAlbumsResponse.self, from: data)
        return decoded.albums ?? []
    }

    func fetchAlbumDetail(albumId: String) async throws -> (album: ServerAlbum?, photos: [ServerPhoto]) {
        let encodedId = albumId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? albumId
        let url = try makeURL("/api/albums/\(encodedId)")
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        applyAuth(to: &request)
        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        let decoded = try JSONDecoder().decode(ServerAlbumDetailResponse.self, from: data)
        return (decoded.album, decoded.photos ?? [])
    }

    func createAlbum(name: String, category: String = "General", hashes: [String] = []) async throws -> ServerAlbum {
        let url = try makeURL("/api/albums")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(to: &request)
        var payload: [String: Any] = [
            "name": name.trimmingCharacters(in: .whitespacesAndNewlines),
            "category": category.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "General" : category,
        ]
        if !hashes.isEmpty {
            payload["hashes"] = hashes
        }
        request.httpBody = try JSONSerialization.data(withJSONObject: payload)
        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        let decoded = try JSONDecoder().decode(ServerAlbumMutationResponse.self, from: data)
        guard decoded.success != false, let album = decoded.album else {
            throw APIClientError.invalidResponse
        }
        return album
    }

    func addPhotosToAlbum(albumId: String, hashes: [String]) async throws -> Int {
        let url = try makeURL("/api/albums/\(albumId)/photos")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(to: &request)
        request.httpBody = try JSONSerialization.data(withJSONObject: ["hashes": hashes])
        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        let decoded = try JSONDecoder().decode(ServerAlbumMutationResponse.self, from: data)
        return decoded.album?.photoCount ?? hashes.count
    }

    func fetchCleanupSuggestions(scan: Bool = true) async throws -> CleanupSuggestionsResponse {
        let url = try makeURL(
            "/api/photos/cleanup-suggestions",
            queryItems: [URLQueryItem(name: "scan", value: scan ? "1" : "0")]
        )
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        applyAuth(to: &request)
        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        return try JSONDecoder().decode(CleanupSuggestionsResponse.self, from: data)
    }

    func signInWithApple(
        identityToken: String,
        fullName: String?,
        gatewayURL: URL
    ) async throws -> GoogleExchangeResponse {
        let baseStr = gatewayURL.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: baseStr + "/api/auth/apple") else {
            throw APIClientError.invalidServerURL
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var payload: [String: Any] = [
            "identityToken": identityToken,
            "deviceName": "iPhone / iPad",
        ]
        if let fullName, !fullName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            payload["fullName"] = fullName
        }
        request.httpBody = try JSONSerialization.data(withJSONObject: payload)
        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        return try JSONDecoder().decode(GoogleExchangeResponse.self, from: data)
    }

    func revokeAllSessions() async throws {
        let url = try makeURL("/api/auth/sessions/revoke")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(to: &request)
        request.httpBody = try JSONSerialization.data(withJSONObject: ["all": true])
        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
    }

    func deleteAccount() async throws {
        let url = try makeURL("/api/account")
        var request = URLRequest(url: url)
        request.httpMethod = "DELETE"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(to: &request)
        request.httpBody = try JSONSerialization.data(withJSONObject: ["confirm": "DELETE"])
        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
    }

    static let s3MultipartThresholdBytes: Int64 = 50 * 1024 * 1024 // Files > 50 MB use S3 Multipart Upload
    private static let s3MultipartDefaultPartSizeBytes: Int = 16 * 1024 * 1024
    private static let s3MultipartMaxConcurrentParts: Int = 3
    private static let chunkedUploadThresholdBytes: Int64 = 16 * 1024 * 1024 // Files >= 16 MB use resumable 5 MB chunks
    private static let chunkedUploadPartSizeBytes: Int = 5 * 1024 * 1024
    private static let chunkedResumeDefaultsKey = "photohub_ios_chunked_resume_v1"

    private struct MultipartInitResponse: Decodable, Sendable {
        let success: Bool
        let alreadyExists: Bool?
        let checksumVerified: Bool?
        let canReplaceWithProxy: Bool?
        let canDelete: Bool?
        let serverSha256: String?
        let hash: String?
        let savedPath: String?
        let uploadId: String?
        let key: String?
        let partSizeBytes: Int?
        let totalParts: Int?
        let error: String?
    }

    private struct MultipartPartURLItem: Decodable, Sendable {
        let partNumber: Int
        let url: String
    }

    private struct MultipartPartURLsResponse: Decodable, Sendable {
        let success: Bool
        let uploadId: String?
        let key: String?
        let urls: [MultipartPartURLItem]?
        let error: String?
    }

    private struct MultipartCompletedPart: Sendable {
        let partNumber: Int
        let eTag: String
    }

    private struct ChunkedInitResponse: Decodable {
        let success: Bool
        let alreadyExists: Bool?
        let checksumVerified: Bool?
        let canReplaceWithProxy: Bool?
        let canDelete: Bool?
        let serverSha256: String?
        let hash: String?
        let savedPath: String?
        let uploadId: String?
        let chunkSize: Int?
        let totalChunks: Int?
        let uploadedChunks: [Int]?
        let error: String?
    }

    private final class ChunkProgressTracker: @unchecked Sendable {
        private let lock = NSLock()
        private let totalBytes: Int64
        private var completedBytes: Int64
        private let onProgress: @Sendable (Double) -> Void

        init(totalBytes: Int64, initialBytes: Int64, onProgress: @Sendable @escaping (Double) -> Void) {
            self.totalBytes = max(1, totalBytes)
            self.completedBytes = min(totalBytes, max(0, initialBytes))
            self.onProgress = onProgress
        }

        func add(_ bytes: Int64) {
            lock.lock()
            completedBytes = min(totalBytes, completedBytes + bytes)
            let fraction = Double(completedBytes) / Double(totalBytes)
            lock.unlock()
            onProgress(min(0.99, max(0.0, fraction)))
        }
    }

    private func loadChunkedResumeId(forKey key: String) -> String? {
        guard let map = UserDefaults.standard.dictionary(forKey: Self.chunkedResumeDefaultsKey) as? [String: String] else {
            return nil
        }
        return map[key]
    }

    private func saveChunkedResumeId(_ uploadId: String?, forKey key: String) {
        var map = (UserDefaults.standard.dictionary(forKey: Self.chunkedResumeDefaultsKey) as? [String: String]) ?? [:]
        if let uploadId, !uploadId.isEmpty {
            if map.count > 64 {
                map.removeAll(keepingCapacity: true)
            }
            map[key] = uploadId
        } else {
            map.removeValue(forKey: key)
        }
        UserDefaults.standard.set(map, forKey: Self.chunkedResumeDefaultsKey)
    }

    private static func readFileChunk(fileURL: URL, offset: Int64, length: Int) throws -> Data {
        let handle = try FileHandle(forReadingFrom: fileURL)
        defer { try? handle.close() }
        try handle.seek(toOffset: UInt64(offset))
        return try handle.read(upToCount: length) ?? Data()
    }

    private static func sha256Hex(_ data: Data) -> String {
        let digest = SHA256.hash(data: data)
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    func uploadMasterDirect(
        fileURL: URL,
        filename: String,
        mimeType: String,
        createdAt: Date?,
        expectedSha256: String,
        isFavorite: Bool = false,
        gpsLat: Double? = nil,
        gpsLng: Double? = nil,
        liveGroupId: String? = nil,
        assetRole: String? = nil,
        contentIdentifier: String? = nil,
        onProgress: @Sendable @escaping (Double) -> Void
    ) async throws -> UploadConfirmResponse {
        let fileSize = Int64((try? fileURL.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
        if fileSize >= Self.chunkedUploadThresholdBytes {
            do {
                let chunkedRes = try await uploadMasterChunked(
                    fileURL: fileURL,
                    fileSize: fileSize,
                    filename: filename,
                    mimeType: mimeType,
                    createdAt: createdAt,
                    expectedSha256: expectedSha256,
                    gpsLat: gpsLat,
                    gpsLng: gpsLng,
                    liveGroupId: liveGroupId,
                    assetRole: assetRole,
                    contentIdentifier: contentIdentifier,
                    onProgress: onProgress
                )
                if isFavorite {
                    let targetHash = (chunkedRes.serverSha256 ?? chunkedRes.hash ?? expectedSha256).lowercased()
                    _ = try? await batchSetFavorite(updates: [(masterHash: targetHash, isFavorite: true)])
                }
                return chunkedRes
            } catch let apiErr as APIClientError {
                // Gracefully fall back to single-stream POST /api/upload only if an older server lacks chunked endpoints
                if case .httpError(let code, _) = apiErr, code == 404 || code == 501 {
                    // fall through to single-stream upload below
                } else {
                    throw apiErr
                }
            }
        }

        let url = try makeURL("/api/upload")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 900
        applyAuth(to: &request)

        request.setValue(mimeType, forHTTPHeaderField: "Content-Type")
        request.setValue(
            filename.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? filename,
            forHTTPHeaderField: "X-File-Name"
        )
        request.setValue(expectedSha256, forHTTPHeaderField: "X-File-Sha256")
        request.setValue("strict", forHTTPHeaderField: "X-Verify-Checksum")
        if let createdAt {
            request.setValue(isoFormatter.string(from: createdAt), forHTTPHeaderField: "X-Photo-Date")
            let utcFmt = ISO8601DateFormatter()
            utcFmt.timeZone = TimeZone(secondsFromGMT: 0)
            utcFmt.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            request.setValue(utcFmt.string(from: createdAt), forHTTPHeaderField: "X-Photo-Created-At")
        }
        if isFavorite {
            request.setValue("1", forHTTPHeaderField: "X-Photo-Favorite")
        }
        if let gpsLat, let gpsLng {
            request.setValue(String(gpsLat), forHTTPHeaderField: "X-GPS-Lat")
            request.setValue(String(gpsLng), forHTTPHeaderField: "X-GPS-Lng")
        }
        if let liveGroupId, !liveGroupId.isEmpty {
            request.setValue(liveGroupId, forHTTPHeaderField: "X-Live-Group-Id")
            request.setValue(assetRole ?? "primary", forHTTPHeaderField: "X-Asset-Role")
        }
        if let contentIdentifier, !contentIdentifier.isEmpty {
            request.setValue(contentIdentifier, forHTTPHeaderField: "X-Content-Identifier")
        }

        let progressDelegate = TaskUploadProgressDelegate(
            allowSelfSignedHTTPS: false,
            onProgress: onProgress
        )
        let (data, response) = try await pooledSession.upload(for: request, fromFile: fileURL, delegate: progressDelegate)
        try validateHTTP(response: response, data: data)

        let decoded = try JSONDecoder().decode(UploadConfirmResponse.self, from: data)
        try ensureChecksumConfirmed(decoded, expectedSha256: expectedSha256)
        LocalProxySyncManager.shared.notifyUploadCompleted()
        return decoded
    }

    /// Resumable 5 MB chunked uploader (`/api/upload/chunked/init|part/:idx|complete`) for large 4K videos & RAWs.
    /// Survives reverse-proxy timeouts, Cloudflare 100 MB caps, and brief Wi-Fi/5G drops without restarting from 0%.
    func uploadMasterChunked(
        fileURL: URL,
        fileSize: Int64,
        filename: String,
        mimeType: String,
        createdAt: Date?,
        expectedSha256: String,
        gpsLat: Double? = nil,
        gpsLng: Double? = nil,
        liveGroupId: String? = nil,
        assetRole: String? = nil,
        contentIdentifier: String? = nil,
        onProgress: @Sendable @escaping (Double) -> Void
    ) async throws -> UploadConfirmResponse {
        let resumeKey = "\(filename)|\(fileSize)|\(expectedSha256.lowercased())"
        let savedUploadId = loadChunkedResumeId(forKey: resumeKey)

        // 1. Initialize or resume chunked session
        let initURL = try makeURL("/api/upload/chunked/init")
        var initReq = URLRequest(url: initURL)
        initReq.httpMethod = "POST"
        initReq.timeoutInterval = 60
        initReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(to: &initReq)

        var initPayload: [String: Any] = [
            "fileName": filename,
            "mimeType": mimeType,
            "fileSize": fileSize,
            "chunkSize": Self.chunkedUploadPartSizeBytes,
            "expectedHash": expectedSha256,
            "strictChecksum": true,
        ]
        if let createdAt {
            let dateStr = isoFormatter.string(from: createdAt)
            initPayload["photoDate"] = dateStr
            initPayload["createdAt"] = dateStr
        }
        if let gpsLat, let gpsLng {
            initPayload["gpsLat"] = gpsLat
            initPayload["gpsLng"] = gpsLng
        }
        if let savedUploadId {
            initPayload["resumeUploadId"] = savedUploadId
        }
        initReq.httpBody = try JSONSerialization.data(withJSONObject: initPayload)

        let (initData, initResp) = try await pooledSession.data(for: initReq)
        try validateHTTP(response: initResp, data: initData)
        let initDecoded = try JSONDecoder().decode(ChunkedInitResponse.self, from: initData)
        guard initDecoded.success else {
            throw APIClientError.httpError(500, initDecoded.error ?? "Chunked upload init failed")
        }

        if initDecoded.alreadyExists == true {
            saveChunkedResumeId(nil, forKey: resumeKey)
            onProgress(1.0)
            let existing = UploadConfirmResponse(
                success: true,
                canDelete: initDecoded.canDelete ?? true,
                checksumVerified: initDecoded.checksumVerified,
                canReplaceWithProxy: initDecoded.canReplaceWithProxy,
                serverSha256: initDecoded.serverSha256 ?? initDecoded.hash,
                hash: initDecoded.hash ?? initDecoded.serverSha256,
                savedPath: initDecoded.savedPath,
                error: nil
            )
            try ensureChecksumConfirmed(existing, expectedSha256: expectedSha256)
            return existing
        }

        guard let uploadId = initDecoded.uploadId,
              !uploadId.isEmpty,
              let chunkSize = initDecoded.chunkSize,
              chunkSize > 0,
              let totalChunks = initDecoded.totalChunks,
              totalChunks > 0 else {
            throw APIClientError.invalidResponse
        }

        saveChunkedResumeId(uploadId, forKey: resumeKey)
        let uploadedSet = Set(initDecoded.uploadedChunks ?? [])
        var initialDoneBytes: Int64 = 0
        var pendingIndices: [Int] = []
        pendingIndices.reserveCapacity(totalChunks)
        for idx in 0..<totalChunks {
            let start = Int64(idx) * Int64(chunkSize)
            let end = min(fileSize, start + Int64(chunkSize))
            if uploadedSet.contains(idx) {
                initialDoneBytes += (end - start)
            } else {
                pendingIndices.append(idx)
            }
        }

        let tracker = ChunkProgressTracker(
            totalBytes: fileSize,
            initialBytes: initialDoneBytes,
            onProgress: onProgress
        )
        if initialDoneBytes > 0 {
            tracker.add(0)
        }

        // 2. Upload remaining 5 MB parts (2 parallel workers, per-part SHA-256 + retry/backoff)
        let encodedUploadId = uploadId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? uploadId
        let maxConcurrency = min(2, max(1, pendingIndices.count))

        try await withThrowingTaskGroup(of: Void.self) { group in
            var nextCursor = 0
            func scheduleNext() {
                guard nextCursor < pendingIndices.count else { return }
                let idx = pendingIndices[nextCursor]
                nextCursor += 1
                group.addTask {
                    try Task.checkCancellation()
                    let offset = Int64(idx) * Int64(chunkSize)
                    let length = Int(min(Int64(chunkSize), fileSize - offset))
                    let chunkData = try Self.readFileChunk(fileURL: fileURL, offset: offset, length: length)
                    let chunkSha = Self.sha256Hex(chunkData)

                    let partURL = try self.makeURL("/api/upload/chunked/\(encodedUploadId)/part/\(idx)")
                    var lastErr: Error?
                    for attempt in 0..<4 {
                        try Task.checkCancellation()
                        var partReq = URLRequest(url: partURL)
                        partReq.httpMethod = "PUT"
                        partReq.timeoutInterval = 180
                        self.applyAuth(to: &partReq)
                        partReq.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
                        partReq.setValue(chunkSha, forHTTPHeaderField: "X-Chunk-Sha256")

                        do {
                            let (partData, partResp) = try await self.pooledSession.upload(for: partReq, from: chunkData)
                            if let http = partResp as? HTTPURLResponse,
                               (http.statusCode == 429 || http.statusCode == 502 || http.statusCode == 503),
                               attempt < 3 {
                                let retryAfter = Double(http.value(forHTTPHeaderField: "Retry-After") ?? "") ?? Double(attempt + 1) * 1.5
                                let waitNs = UInt64(min(20.0, max(0.8, retryAfter)) * 1_000_000_000)
                                try await Task.sleep(nanoseconds: waitNs)
                                continue
                            }
                            try self.validateHTTP(response: partResp, data: partData)
                            tracker.add(Int64(length))
                            return
                        } catch let apiErr as APIClientError {
                            // Do not retry non-retryable 4xx / 507 quota errors
                            if case .httpError(let code, _) = apiErr,
                               code == 507 || (code >= 400 && code < 500 && code != 429 && code != 408) {
                                throw apiErr
                            }
                            lastErr = apiErr
                            if attempt < 3 {
                                let waitNs = UInt64(Double(attempt + 1) * 1.2 * 1_000_000_000)
                                try await Task.sleep(nanoseconds: waitNs)
                            }
                        } catch {
                            lastErr = error
                            if attempt < 3 {
                                let waitNs = UInt64(Double(attempt + 1) * 1.2 * 1_000_000_000)
                                try await Task.sleep(nanoseconds: waitNs)
                            }
                        }
                    }
                    throw lastErr ?? APIClientError.invalidResponse
                }
            }

            for _ in 0..<maxConcurrency {
                scheduleNext()
            }
            while try await group.next() != nil {
                scheduleNext()
            }
        }

        // 3. Finalize & verify full-file SHA-256 on server
        let completeURL = try makeURL("/api/upload/chunked/\(encodedUploadId)/complete")
        var completeReq = URLRequest(url: completeURL)
        completeReq.httpMethod = "POST"
        completeReq.timeoutInterval = 300
        completeReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
        completeReq.setValue("chunked-ios", forHTTPHeaderField: "X-Upload-Source")
        applyAuth(to: &completeReq)
        var completePayload: [String: Any] = [
            "expectedHash": expectedSha256,
            "strictChecksum": true,
        ]
        if let liveGroupId, !liveGroupId.isEmpty {
            completePayload["liveGroupId"] = liveGroupId
            completePayload["assetRole"] = assetRole ?? "primary"
        }
        if let contentIdentifier, !contentIdentifier.isEmpty {
            completePayload["contentIdentifier"] = contentIdentifier
        }
        completeReq.httpBody = try JSONSerialization.data(withJSONObject: completePayload)

        let (compData, compResp) = try await pooledSession.data(for: completeReq)
        try validateHTTP(response: compResp, data: compData)
        let decoded = try JSONDecoder().decode(UploadConfirmResponse.self, from: compData)
        try ensureChecksumConfirmed(decoded, expectedSha256: expectedSha256)
        saveChunkedResumeId(nil, forKey: resumeKey)
        LocalProxySyncManager.shared.notifyUploadCompleted()
        onProgress(1.0)
        return decoded
    }

    /// Direct-to-S3 Multipart Upload (`/api/upload/multipart/init|part-urls|complete|abort`) for large videos (> 50 MB).
    /// Streams 16 MB slices from disk via `FileHandle` (never loading the full video into RAM) and uploads up to
    /// 3 parts concurrently with exponential backoff (2s, 4s, 8s) and automatic `/abort` on failure or cancellation.
    func uploadMasterMultipartS3(
        fileURL: URL,
        filename: String,
        mimeType: String,
        createdAt: Date?,
        expectedSha256: String,
        isFavorite: Bool = false,
        gpsLat: Double? = nil,
        gpsLng: Double? = nil,
        liveGroupId: String? = nil,
        assetRole: String? = nil,
        contentIdentifier: String? = nil,
        onProgress: @Sendable @escaping (Double) -> Void
    ) async throws -> UploadConfirmResponse {
        let fileSize = Int64((try? fileURL.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
        guard fileSize > 0 else {
            throw APIClientError.invalidResponse
        }

        let localIso = ISO8601DateFormatter()
        localIso.formatOptions = [.withInternetDateTime, .withTimeZone]
        localIso.timeZone = TimeZone.current
        let dateStr = createdAt.map { localIso.string(from: $0) } ?? ""

        // 1. Initialize multipart upload session on backend
        let initURL = try makeURL("/api/upload/multipart/init")
        var initReq = URLRequest(url: initURL)
        initReq.httpMethod = "POST"
        initReq.timeoutInterval = 60
        initReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(to: &initReq)

        var initPayload: [String: Any] = [
            "hash": expectedSha256.lowercased(),
            "filename": filename,
            "sizeBytes": fileSize,
            "mimeType": mimeType,
            "isFavorite": isFavorite,
        ]
        if !dateStr.isEmpty {
            initPayload["capturedAt"] = dateStr
            initPayload["createdAt"] = dateStr
        }
        if let gpsLat, let gpsLng {
            initPayload["gpsLat"] = gpsLat
            initPayload["gpsLng"] = gpsLng
        }
        if let liveGroupId, !liveGroupId.isEmpty {
            initPayload["liveGroupId"] = liveGroupId
            initPayload["assetRole"] = assetRole ?? "primary"
        }
        if let contentIdentifier, !contentIdentifier.isEmpty {
            initPayload["contentIdentifier"] = contentIdentifier
        }
        initReq.httpBody = try JSONSerialization.data(withJSONObject: initPayload)

        let (initData, initResp) = try await performRequestWithBackoff(initReq)
        try validateHTTP(response: initResp, data: initData)
        let initDecoded = try JSONDecoder().decode(MultipartInitResponse.self, from: initData)
        guard initDecoded.success else {
            throw APIClientError.httpError(500, initDecoded.error ?? "Multipart upload init failed")
        }

        if initDecoded.alreadyExists == true {
            onProgress(1.0)
            let existing = UploadConfirmResponse(
                success: true,
                canDelete: initDecoded.canDelete ?? true,
                checksumVerified: initDecoded.checksumVerified,
                canReplaceWithProxy: initDecoded.canReplaceWithProxy,
                serverSha256: initDecoded.serverSha256 ?? initDecoded.hash,
                hash: initDecoded.hash ?? initDecoded.serverSha256,
                savedPath: initDecoded.savedPath,
                error: nil
            )
            try ensureChecksumConfirmed(existing, expectedSha256: expectedSha256)
            return existing
        }

        guard let uploadId = initDecoded.uploadId, !uploadId.isEmpty else {
            throw APIClientError.invalidResponse
        }
        let partSize = max(5 * 1024 * 1024, initDecoded.partSizeBytes ?? Self.s3MultipartDefaultPartSizeBytes)
        let totalParts = max(1, initDecoded.totalParts ?? Int((fileSize + Int64(partSize) - 1) / Int64(partSize)))

        // 2. Fetch presigned part URLs in batches of up to 20 and upload up to 3 parts concurrently
        let tracker = ChunkProgressTracker(
            totalBytes: fileSize,
            initialBytes: 0,
            onProgress: onProgress
        )

        var completedParts: [MultipartCompletedPart] = []
        completedParts.reserveCapacity(totalParts)

        do {
            // Request presigned URLs in batches of 20 (matching backend limit)
            var presignedPartURLs: [(partNumber: Int, url: URL)] = []
            presignedPartURLs.reserveCapacity(totalParts)
            var nextPart = 1
            while nextPart <= totalParts {
                try Task.checkCancellation()
                let batchEnd = min(totalParts, nextPart + 19)
                let batchNumbers = Array(nextPart...batchEnd)
                nextPart = batchEnd + 1

                let partURLsEndpoint = try makeURL("/api/upload/multipart/part-urls")
                var urlReq = URLRequest(url: partURLsEndpoint)
                urlReq.httpMethod = "POST"
                urlReq.timeoutInterval = 60
                urlReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
                applyAuth(to: &urlReq)
                urlReq.httpBody = try JSONSerialization.data(withJSONObject: [
                    "uploadId": uploadId,
                    "partNumbers": batchNumbers,
                ])

                let (urlData, urlResp) = try await performRequestWithBackoff(urlReq)
                try validateHTTP(response: urlResp, data: urlData)
                let decodedUrls = try JSONDecoder().decode(MultipartPartURLsResponse.self, from: urlData)
                guard decodedUrls.success, let items = decodedUrls.urls, items.count == batchNumbers.count else {
                    throw APIClientError.invalidResponse
                }
                for item in items {
                    guard let parsed = URL(string: item.url) else {
                        throw APIClientError.invalidResponse
                    }
                    presignedPartURLs.append((partNumber: item.partNumber, url: parsed))
                }
            }

            let partList = presignedPartURLs
            let maxConcurrency = min(Self.s3MultipartMaxConcurrentParts, max(1, partList.count))

            completedParts = try await withThrowingTaskGroup(of: MultipartCompletedPart.self) { group in
                var cursor = 0
                func scheduleNext() {
                    guard cursor < partList.count else { return }
                    let target = partList[cursor]
                    cursor += 1
                    group.addTask {
                        try Task.checkCancellation()
                        let partNumber = target.partNumber
                        let offset = Int64(partNumber - 1) * Int64(partSize)
                        let length = Int(min(Int64(partSize), fileSize - offset))
                        guard length > 0 else {
                            throw APIClientError.invalidResponse
                        }

                        var lastErr: Error?
                        for attempt in 0...Self.retryBackoffSeconds.count {
                            try Task.checkCancellation()
                            // Stream only this 16 MB slice from disk inside an autoreleasepool so RAM stays flat
                            let sliceData: Data = try autoreleasepool {
                                try Self.readFileChunk(fileURL: fileURL, offset: offset, length: length)
                            }
                            var putReq = URLRequest(url: target.url)
                            putReq.httpMethod = "PUT"
                            putReq.timeoutInterval = 300
                            putReq.setValue(String(sliceData.count), forHTTPHeaderField: "Content-Length")

                            do {
                                let (putData, putResp) = try await self.pooledSession.upload(for: putReq, from: sliceData)
                                if let http = putResp as? HTTPURLResponse,
                                   Self.isRetryableStatusCode(http.statusCode),
                                   attempt < Self.retryBackoffSeconds.count {
                                    let waitNs = Self.retryDelayNanoseconds(
                                        attempt: attempt,
                                        retryAfterHeader: http.value(forHTTPHeaderField: "Retry-After")
                                    )
                                    try await Task.sleep(nanoseconds: waitNs)
                                    continue
                                }
                                try self.validateHTTP(response: putResp, data: putData)
                                guard let http = putResp as? HTTPURLResponse,
                                      let rawETag = http.value(forHTTPHeaderField: "ETag")?.trimmingCharacters(in: .whitespacesAndNewlines),
                                      !rawETag.isEmpty else {
                                    throw APIClientError.invalidResponse
                                }
                                tracker.add(Int64(length))
                                return MultipartCompletedPart(partNumber: partNumber, eTag: rawETag)
                            } catch let cancelErr as CancellationError {
                                throw cancelErr
                            } catch let apiErr as APIClientError {
                                if case .httpError(let code, _) = apiErr,
                                   code == 507 || (code >= 400 && code < 500 && code != 429 && code != 408) {
                                    throw apiErr
                                }
                                lastErr = apiErr
                                if attempt < Self.retryBackoffSeconds.count {
                                    let waitNs = Self.retryDelayNanoseconds(attempt: attempt)
                                    try await Task.sleep(nanoseconds: waitNs)
                                }
                            } catch {
                                lastErr = error
                                if attempt < Self.retryBackoffSeconds.count {
                                    let waitNs = Self.retryDelayNanoseconds(attempt: attempt)
                                    try await Task.sleep(nanoseconds: waitNs)
                                }
                            }
                        }
                        throw lastErr ?? APIClientError.invalidResponse
                    }
                }

                for _ in 0..<maxConcurrency {
                    scheduleNext()
                }
                var collected: [MultipartCompletedPart] = []
                collected.reserveCapacity(partList.count)
                while let done = try await group.next() {
                    collected.append(done)
                    scheduleNext()
                }
                return collected
            }

            try Task.checkCancellation()
            completedParts.sort { $0.partNumber < $1.partNumber }

            // 3. Finalize multipart upload on backend
            let completeURL = try makeURL("/api/upload/multipart/complete")
            var completeReq = URLRequest(url: completeURL)
            completeReq.httpMethod = "POST"
            completeReq.timeoutInterval = 180
            completeReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
            applyAuth(to: &completeReq)
            let partsPayload: [[String: Any]] = completedParts.map { part in
                [
                    "PartNumber": part.partNumber,
                    "ETag": part.eTag,
                ]
            }
            var mpCompleteBody: [String: Any] = [
                "uploadId": uploadId,
                "parts": partsPayload,
            ]
            if let liveGroupId, !liveGroupId.isEmpty {
                mpCompleteBody["liveGroupId"] = liveGroupId
                mpCompleteBody["assetRole"] = assetRole ?? "primary"
            }
            if let contentIdentifier, !contentIdentifier.isEmpty {
                mpCompleteBody["contentIdentifier"] = contentIdentifier
            }
            completeReq.httpBody = try JSONSerialization.data(withJSONObject: mpCompleteBody)

            let (compData, compResp) = try await performRequestWithBackoff(completeReq)
            try validateHTTP(response: compResp, data: compData)
            let confirmed = try JSONDecoder().decode(UploadConfirmResponse.self, from: compData)
            try ensureChecksumConfirmed(confirmed, expectedSha256: expectedSha256)
            LocalProxySyncManager.shared.notifyUploadCompleted()
            onProgress(1.0)
            return confirmed
        } catch {
            await abortMultipartUploadS3(uploadId: uploadId)
            throw error
        }
    }

    private func abortMultipartUploadS3(uploadId: String) async {
        guard !uploadId.isEmpty,
              let url = try? makeURL("/api/upload/multipart/abort") else {
            return
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 30
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(to: &request)
        request.httpBody = try? JSONSerialization.data(withJSONObject: ["uploadId": uploadId])
        _ = try? await pooledSession.data(for: request)
    }

    func uploadMasterPresigned(
        fileURL: URL,
        filename: String,
        mimeType: String,
        createdAt: Date?,
        expectedSha256: String,
        isFavorite: Bool = false,
        gpsLat: Double? = nil,
        gpsLng: Double? = nil,
        liveGroupId: String? = nil,
        assetRole: String? = nil,
        contentIdentifier: String? = nil,
        onProgress: @Sendable @escaping (Double) -> Void
    ) async throws -> UploadConfirmResponse {
        // 1. Request pre-signed PUT URL
        let presignURL = try makeURL("/api/upload/presign")
        var presignReq = URLRequest(url: presignURL)
        presignReq.httpMethod = "POST"
        presignReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(to: &presignReq)

        let fileSize = (try? fileURL.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        let localIso = ISO8601DateFormatter()
        localIso.formatOptions = [.withInternetDateTime, .withTimeZone]
        localIso.timeZone = TimeZone.current
        let dateStr = createdAt.map { localIso.string(from: $0) } ?? ""
        var presignPayload: [String: Any] = [
            "fileName": filename,
            "mimeType": mimeType,
            "photoDate": dateStr,
            "createdAt": dateStr,
            "expectedHash": expectedSha256,
            "fileSize": fileSize,
            "isFavorite": isFavorite,
        ]
        if let gpsLat, let gpsLng {
            presignPayload["gpsLat"] = gpsLat
            presignPayload["gpsLng"] = gpsLng
        }
        if let liveGroupId, !liveGroupId.isEmpty {
            presignPayload["liveGroupId"] = liveGroupId
            presignPayload["assetRole"] = assetRole ?? "primary"
        }
        if let contentIdentifier, !contentIdentifier.isEmpty {
            presignPayload["contentIdentifier"] = contentIdentifier
        }
        presignReq.httpBody = try JSONSerialization.data(withJSONObject: presignPayload)

        let (presignData, presignResp) = try await performRequestWithBackoff(presignReq)
        try validateHTTP(response: presignResp, data: presignData)
        let presign = try JSONDecoder().decode(PresignResponse.self, from: presignData)

        if presign.alreadyExists == true {
            let existing = UploadConfirmResponse(
                success: true,
                canDelete: true,
                checksumVerified: presign.checksumVerified,
                canReplaceWithProxy: presign.canReplaceWithProxy,
                serverSha256: presign.serverSha256,
                hash: presign.serverSha256,
                savedPath: nil,
                error: nil
            )
            try ensureChecksumConfirmed(existing, expectedSha256: expectedSha256)
            return existing
        }

        guard let uploadUrlStr = presign.uploadUrl,
              let putURL = URL(string: uploadUrlStr),
              let objectKey = presign.objectKey else {
            throw APIClientError.invalidResponse
        }

        // 2. Upload directly to S3/MinIO pre-signed URL with exponential backoff (2s, 4s, 8s)
        var lastPutErr: Error?
        var putSucceeded = false
        for attempt in 0...Self.retryBackoffSeconds.count {
            try Task.checkCancellation()
            var putReq = URLRequest(url: putURL)
            putReq.httpMethod = "PUT"
            putReq.timeoutInterval = 300
            if fileSize > 0 {
                putReq.setValue(String(fileSize), forHTTPHeaderField: "Content-Length")
            }

            let progressDelegate = TaskUploadProgressDelegate(
                allowSelfSignedHTTPS: false,
                onProgress: onProgress
            )
            do {
                let (putData, putResp) = try await pooledSession.upload(for: putReq, fromFile: fileURL, delegate: progressDelegate)
                if let http = putResp as? HTTPURLResponse,
                   Self.isRetryableStatusCode(http.statusCode),
                   attempt < Self.retryBackoffSeconds.count {
                    let waitNs = Self.retryDelayNanoseconds(
                        attempt: attempt,
                        retryAfterHeader: http.value(forHTTPHeaderField: "Retry-After")
                    )
                    onProgress(0)
                    try await Task.sleep(nanoseconds: waitNs)
                    continue
                }
                try validateHTTP(response: putResp, data: putData)
                putSucceeded = true
                break
            } catch let cancelErr as CancellationError {
                throw cancelErr
            } catch let apiErr as APIClientError {
                if case .httpError(let code, _) = apiErr,
                   code == 507 || (code >= 400 && code < 500 && code != 429 && code != 408) {
                    throw apiErr
                }
                lastPutErr = apiErr
                if attempt < Self.retryBackoffSeconds.count {
                    onProgress(0)
                    try await Task.sleep(nanoseconds: Self.retryDelayNanoseconds(attempt: attempt))
                }
            } catch {
                lastPutErr = error
                if attempt < Self.retryBackoffSeconds.count {
                    onProgress(0)
                    try await Task.sleep(nanoseconds: Self.retryDelayNanoseconds(attempt: attempt))
                }
            }
        }
        if !putSucceeded {
            throw lastPutErr ?? APIClientError.invalidResponse
        }

        // 3. Ask backend to verify checksum of uploaded S3 object
        let confirmURL = try makeURL("/api/upload/confirm")
        var confirmReq = URLRequest(url: confirmURL)
        confirmReq.httpMethod = "POST"
        confirmReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(to: &confirmReq)
        var confirmPayload: [String: Any] = [
            "objectKey": objectKey,
            "expectedHash": expectedSha256,
            "fileName": filename,
            "photoDate": dateStr,
            "createdAt": dateStr,
            "isFavorite": isFavorite,
        ]
        if let gpsLat, let gpsLng {
            confirmPayload["gpsLat"] = gpsLat
            confirmPayload["gpsLng"] = gpsLng
        }
        if let liveGroupId, !liveGroupId.isEmpty {
            confirmPayload["liveGroupId"] = liveGroupId
            confirmPayload["assetRole"] = assetRole ?? "primary"
        }
        if let contentIdentifier, !contentIdentifier.isEmpty {
            confirmPayload["contentIdentifier"] = contentIdentifier
        }
        confirmReq.httpBody = try JSONSerialization.data(withJSONObject: confirmPayload)

        let (confirmData, confirmResp) = try await performRequestWithBackoff(confirmReq)
        try validateHTTP(response: confirmResp, data: confirmData)
        let confirmed = try JSONDecoder().decode(UploadConfirmResponse.self, from: confirmData)
        try ensureChecksumConfirmed(confirmed, expectedSha256: expectedSha256)
        LocalProxySyncManager.shared.notifyUploadCompleted()
        return confirmed
    }

    private struct BatchFavoriteResponse: Decodable {
        let success: Bool?
        let updatedCount: Int?
    }

    /// Batch-syncs Apple Photos favorite states (`PHAsset.isFavorite`) to the backend without re-uploading bytes.
    @discardableResult
    func batchSetFavorite(updates: [(masterHash: String, isFavorite: Bool)]) async throws -> Int {
        guard !updates.isEmpty else { return 0 }
        let url = try makeURL("/api/photos/favorite")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 30
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(to: &request)

        let payloadUpdates: [[String: Any]] = updates.map { item in
            ["hash": item.masterHash.lowercased(), "isFavorite": item.isFavorite]
        }
        request.httpBody = try JSONSerialization.data(withJSONObject: ["updates": payloadUpdates])

        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        let decoded = try? JSONDecoder().decode(BatchFavoriteResponse.self, from: data)
        return decoded?.updatedCount ?? updates.count
    }

    private struct RegisterProxyResponse: Decodable {
        let success: Bool?
        let storage: ServerStorageInfo?
    }

    @discardableResult
    func registerProxy(
        masterHash: String,
        proxyHash: String,
        assetId: String,
        proxyFileURL: URL? = nil,
        proxyFormat: String = "heic",
        videoProxyURL: URL? = nil,
        deviceProxySize: Int64? = nil
    ) async throws -> ServerStorageInfo? {
        let url = try makeURL("/api/proxy/register")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(to: &request)

        let effectiveDeviceProxySize: Int64? = {
            if let deviceProxySize, deviceProxySize >= 0 { return deviceProxySize }
            if let videoProxyURL,
               let attrs = try? FileManager.default.attributesOfItem(atPath: videoProxyURL.path),
               let sz = (attrs[.size] as? NSNumber)?.int64Value, sz >= 0 {
                return sz
            }
            if let proxyFileURL,
               let attrs = try? FileManager.default.attributesOfItem(atPath: proxyFileURL.path),
               let sz = (attrs[.size] as? NSNumber)?.int64Value, sz >= 0 {
                return sz
            }
            return nil
        }()

        var payload: [String: Any] = [
            "masterHash": masterHash,
            "proxyHash": proxyHash,
            "assetId": assetId,
            "proxyFormat": proxyFormat,
        ]
        if let effectiveDeviceProxySize {
            payload["deviceProxySize"] = effectiveDeviceProxySize
        }
        if let proxyFileURL, let data = try? Data(contentsOf: proxyFileURL) {
            payload["proxyBase64"] = data.base64EncodedString()
        }
        request.httpBody = try JSONSerialization.data(withJSONObject: payload)

        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)

        var updatedStorage = (try? JSONDecoder().decode(RegisterProxyResponse.self, from: data))?.storage

        // Stream raw binary MP4 proxy from disk directly (avoids ~33% base64 JSON bloat & 25MB limit).
        if let videoProxyURL {
            do {
                try await uploadVideoProxyBinary(
                    masterHash: masterHash,
                    proxyHash: proxyHash,
                    assetId: assetId,
                    videoProxyURL: videoProxyURL
                )
            } catch APIClientError.httpError(404, _) {
                // Backward-compatible fallback for older backends without POST /api/proxy/:masterHash/video
                if let attrs = try? FileManager.default.attributesOfItem(atPath: videoProxyURL.path),
                   let fileSize = (attrs[.size] as? NSNumber)?.int64Value,
                   fileSize > 0,
                   fileSize <= 25 * 1024 * 1024,
                   let videoData = try? Data(contentsOf: videoProxyURL) {
                    payload["videoProxyBase64"] = videoData.base64EncodedString()
                    request.httpBody = try JSONSerialization.data(withJSONObject: payload)
                    let (fallbackData, fallbackResp) = try await pooledSession.data(for: request)
                    try validateHTTP(response: fallbackResp, data: fallbackData)
                    if let fallbackStorage = (try? JSONDecoder().decode(RegisterProxyResponse.self, from: fallbackData))?.storage {
                        updatedStorage = fallbackStorage
                    }
                }
            }
        }

        if let updatedStorage {
            await MainActor.run {
                settings.applyServerStorage(updatedStorage)
            }
        }
        return updatedStorage
    }

    private func uploadVideoProxyBinary(
        masterHash: String,
        proxyHash: String,
        assetId: String,
        videoProxyURL: URL
    ) async throws {
        let url = try makeURL("/api/proxy/\(masterHash)/video")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 600
        request.setValue("video/mp4", forHTTPHeaderField: "Content-Type")
        request.setValue(proxyHash, forHTTPHeaderField: "X-Proxy-Hash")
        if !assetId.isEmpty {
            request.setValue(assetId, forHTTPHeaderField: "X-Asset-Id")
        }
        applyAuth(to: &request)

        let (data, response) = try await pooledSession.upload(for: request, fromFile: videoProxyURL)
        try validateHTTP(response: response, data: data)
    }

    func fetchPhotoMap(rescan: Bool = false) async throws -> PhotoMapResponse {
        let url = try makeURL(
            "/api/photos/map",
            queryItems: rescan ? [URLQueryItem(name: "rescan", value: "1")] : []
        )
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.timeoutInterval = rescan ? 60 : 25
        applyAuth(to: &request)
        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        return try JSONDecoder().decode(PhotoMapResponse.self, from: data)
    }

    // MARK: - Private Shared Storage Pool APIs

    struct StoragePoolMember: Codable, Identifiable, Equatable {
        let userId: String
        let displayName: String?
        let name: String?
        let email: String?
        let usedBytes: Int64
        let personalCapBytes: Int64?
        let joinedAt: String?

        var id: String { userId }
        var resolvedName: String {
            let trimmedDisplay = (displayName ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmedDisplay.isEmpty { return trimmedDisplay }
            let trimmedName = (name ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmedName.isEmpty { return trimmedName }
            let trimmedEmail = (email ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmedEmail.isEmpty ? "Member" : trimmedEmail
        }
    }

    struct StoragePoolInvite: Codable, Identifiable, Equatable {
        let token: String
        let shareUrl: String?
        let personalCapBytes: Int64?
        let isReusable: Bool?
        let useCount: Int?
        let expiresAt: String?
        let revokedAt: String?
        let createdAt: String?

        var id: String { token }
    }

    struct StoragePoolInfo: Codable, Equatable {
        let role: String
        let ownerId: String?
        let ownerName: String?
        let ownerEmail: String?
        let totalQuotaBytes: Int64
        let selfUsedBytes: Int64?
        let othersUsedBytes: Int64?
        let poolUsedBytes: Int64?
        let poolFreeBytes: Int64?
        let maxAllocatableCapBytes: Int64?
        let friendCount: Int?
        let maxFriends: Int?
        let remainingFriendSlots: Int?
        let personalCapBytes: Int64?
        let members: [StoragePoolMember]?
        let invite: StoragePoolInvite?
        let inviteToken: String?
        let shareUrl: String?
        let activeInvites: [StoragePoolInvite]?

        var effectiveSelfUsedBytes: Int64 { max(0, selfUsedBytes ?? 0) }
        var effectiveOthersUsedBytes: Int64 { max(0, othersUsedBytes ?? 0) }
        var effectivePoolUsedBytes: Int64 {
            max(0, poolUsedBytes ?? (effectiveSelfUsedBytes + effectiveOthersUsedBytes))
        }
        var effectivePoolFreeBytes: Int64 {
            max(0, poolFreeBytes ?? max(0, totalQuotaBytes - effectivePoolUsedBytes))
        }
        var effectiveFriendCount: Int { friendCount ?? (members?.count ?? 0) }
        var effectiveMaxFriends: Int { max(1, maxFriends ?? 5) }
        var effectiveRemainingSlots: Int {
            max(0, remainingFriendSlots ?? (effectiveMaxFriends - effectiveFriendCount))
        }
        var resolvedStaticShareUrl: String? {
            if let s = shareUrl, !s.isEmpty { return s }
            if let s = invite?.shareUrl, !s.isEmpty { return s }
            if let t = inviteToken ?? invite?.token, !t.isEmpty {
                return "https://page.mingchun.us.ci/join-storage?token=\(t)"
            }
            return nil
        }
    }

    struct StoragePoolJoinResult: Codable, Equatable {
        let success: Bool
        let joined: Bool?
        let alreadyMember: Bool?
        let ownerName: String?
        let oldQuotaBytes: Int64?
        let newQuotaBytes: Int64?
        let personalCapBytes: Int64?
        let pool: StoragePoolInfo?
    }

    private struct StoragePoolEnvelope: Decodable {
        let success: Bool?
        let pool: StoragePoolInfo?
    }

    private struct StoragePoolInviteEnvelope: Decodable {
        let success: Bool?
        let invite: StoragePoolInvite?
        let pool: StoragePoolInfo?
    }

    func fetchStoragePool() async throws -> StoragePoolInfo {
        let url = try makeURL("/api/storage-pool")
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.timeoutInterval = 20
        applyAuth(to: &request)
        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        let decoded = try JSONDecoder().decode(StoragePoolEnvelope.self, from: data)
        guard let pool = decoded.pool else {
            throw APIClientError.invalidResponse
        }
        return pool
    }

    /// Idempotent fetch of the pool's persistent reusable static invite link (`GET /api/storage-pool/invite`).
    func fetchStoragePoolInvite() async throws -> StoragePoolInvite {
        let url = try makeURL("/api/storage-pool/invite")
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.timeoutInterval = 20
        applyAuth(to: &request)
        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        let decoded = try JSONDecoder().decode(StoragePoolInviteEnvelope.self, from: data)
        guard let invite = decoded.invite else {
            throw APIClientError.invalidResponse
        }
        return invite
    }

    /// Explicitly resets/rotates the pool's static invite link (`POST /api/storage-pool/invite/rotate`).
    func rotateStoragePoolInvite(personalCapBytes: Int64? = nil) async throws -> (invite: StoragePoolInvite, pool: StoragePoolInfo?) {
        let url = try makeURL("/api/storage-pool/invite/rotate")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 20
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(to: &request)
        var payload: [String: Any] = [:]
        if let cap = personalCapBytes, cap > 0 {
            payload["personalCapBytes"] = cap
        }
        request.httpBody = try JSONSerialization.data(withJSONObject: payload)
        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        let decoded = try JSONDecoder().decode(StoragePoolInviteEnvelope.self, from: data)
        guard let invite = decoded.invite else {
            throw APIClientError.invalidResponse
        }
        return (invite, decoded.pool)
    }

    func createStoragePoolInvite(personalCapBytes: Int64?) async throws -> StoragePoolInvite {
        let url = try makeURL("/api/storage-pool/invites")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 20
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(to: &request)
        var payload: [String: Any] = [:]
        if let cap = personalCapBytes, cap > 0 {
            payload["personalCapBytes"] = cap
        } else {
            payload["personalCapBytes"] = NSNull()
        }
        request.httpBody = try JSONSerialization.data(withJSONObject: payload)
        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        let decoded = try JSONDecoder().decode(StoragePoolInviteEnvelope.self, from: data)
        guard let invite = decoded.invite else {
            throw APIClientError.invalidResponse
        }
        return invite
    }

    func joinStoragePool(token: String) async throws -> StoragePoolJoinResult {
        let url = try makeURL("/api/storage-pool/join")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 20
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(to: &request)
        request.httpBody = try JSONSerialization.data(withJSONObject: ["token": token.trimmingCharacters(in: .whitespacesAndNewlines)])
        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        return try JSONDecoder().decode(StoragePoolJoinResult.self, from: data)
    }

    func updateStoragePoolMemberCap(userId: String, personalCapBytes: Int64?) async throws -> StoragePoolInfo {
        let encodedId = userId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? userId
        let url = try makeURL("/api/storage-pool/members/\(encodedId)")
        var request = URLRequest(url: url)
        request.httpMethod = "PATCH"
        request.timeoutInterval = 20
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuth(to: &request)
        var payload: [String: Any] = [:]
        if let cap = personalCapBytes, cap > 0 {
            payload["personalCapBytes"] = cap
        } else {
            payload["personalCapBytes"] = NSNull()
        }
        request.httpBody = try JSONSerialization.data(withJSONObject: payload)
        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        let decoded = try JSONDecoder().decode(StoragePoolEnvelope.self, from: data)
        guard let pool = decoded.pool else {
            throw APIClientError.invalidResponse
        }
        return pool
    }

    func removeStoragePoolMember(userId: String) async throws -> StoragePoolInfo {
        let encodedId = userId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? userId
        let url = try makeURL("/api/storage-pool/members/\(encodedId)")
        var request = URLRequest(url: url)
        request.httpMethod = "DELETE"
        request.timeoutInterval = 20
        applyAuth(to: &request)
        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        let decoded = try JSONDecoder().decode(StoragePoolEnvelope.self, from: data)
        guard let pool = decoded.pool else {
            throw APIClientError.invalidResponse
        }
        return pool
    }

    func leaveStoragePool() async throws -> StoragePoolInfo {
        let url = try makeURL("/api/storage-pool/leave")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 20
        applyAuth(to: &request)
        let (data, response) = try await pooledSession.data(for: request)
        try validateHTTP(response: response, data: data)
        let decoded = try JSONDecoder().decode(StoragePoolEnvelope.self, from: data)
        guard let pool = decoded.pool else {
            throw APIClientError.invalidResponse
        }
        return pool
    }

    // MARK: - Device-Proxy Mirror APIs (`PUT`/`GET /api/photo/:hash/device-proxy`)

    enum DeviceProxyDownloadResult: Sendable {
        case downloaded(URL, String)
        case generating(retryAfterSeconds: Int)
    }

    private struct DeviceProxyGeneratingPayload: Decodable {
        let retryAfterSeconds: Int?
    }

    func uploadDeviceProxy(
        masterHash: String,
        fileURL: URL,
        mimeType: String,
        filename: String? = nil
    ) async throws {
        let encodedHash = masterHash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let url = try makeURL("/api/photo/\(encodedHash)/device-proxy")
        var request = URLRequest(url: url)
        request.httpMethod = "PUT"
        request.timeoutInterval = 180
        request.setValue(mimeType, forHTTPHeaderField: "Content-Type")
        if let filename, !filename.isEmpty {
            request.setValue(
                filename.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? filename,
                forHTTPHeaderField: "X-File-Name"
            )
        }
        applyAuth(to: &request)
        let (data, response): (Data, URLResponse) = try await withCheckedThrowingContinuation { cont in
            let task = pooledSession.uploadTask(with: request, fromFile: fileURL) { respData, resp, err in
                if let err {
                    cont.resume(throwing: err)
                    return
                }
                guard let resp else {
                    cont.resume(throwing: APIClientError.invalidResponse)
                    return
                }
                cont.resume(returning: (respData ?? Data(), resp))
            }
            // Lower priority than original media uploads (1.0) so originals clear the uplink first
            task.priority = 0.3
            task.resume()
        }
        try validateHTTP(response: response, data: data)
    }

    func downloadDeviceProxy(
        hash: String,
        generate: Bool = true
    ) async throws -> DeviceProxyDownloadResult {
        let cleanHash = hash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        var queryItems: [URLQueryItem] = []
        if generate {
            queryItems.append(URLQueryItem(name: "generate", value: "1"))
        }
        let url = try makeURL("/api/photo/\(cleanHash)/device-proxy", queryItems: queryItems)
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 180
        applyAuth(to: &request)

        let (tempDownloadURL, response) = try await pooledSession.download(for: request)
        guard let http = response as? HTTPURLResponse else {
            try? FileManager.default.removeItem(at: tempDownloadURL)
            throw APIClientError.invalidResponse
        }

        if http.statusCode == 202 {
            let bodyData = (try? Data(contentsOf: tempDownloadURL)) ?? Data()
            try? FileManager.default.removeItem(at: tempDownloadURL)
            let parsed = try? JSONDecoder().decode(DeviceProxyGeneratingPayload.self, from: bodyData)
            let retry = parsed?.retryAfterSeconds
                ?? Int(http.value(forHTTPHeaderField: "Retry-After") ?? "")
                ?? 3
            return .generating(retryAfterSeconds: max(1, retry))
        }

        if !(200...299).contains(http.statusCode) {
            let errData = (try? Data(contentsOf: tempDownloadURL)) ?? Data()
            try? FileManager.default.removeItem(at: tempDownloadURL)
            try validateHTTP(response: response, data: errData)
        }

        let contentType = (http.value(forHTTPHeaderField: "Content-Type") ?? "image/jpeg")
            .split(separator: ";")
            .first
            .map { String($0).trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
            ?? "image/jpeg"
        let ext: String
        switch contentType {
        case "video/mp4": ext = "mp4"
        case "video/quicktime": ext = "mov"
        case "image/heic": ext = "heic"
        case "image/heif": ext = "heif"
        case "image/png": ext = "png"
        case "image/webp": ext = "webp"
        default: ext = "jpg"
        }

        let destURL = StorageCleanupService.makeScopedTempFileURL(
            prefix: "devproxy_\(cleanHash.prefix(12))",
            ext: ext
        )
        try? FileManager.default.removeItem(at: destURL)
        try FileManager.default.moveItem(at: tempDownloadURL, to: destURL)
        return .downloaded(destURL, contentType)
    }

    private struct ServerErrorPayload: Decodable {
        let error: String?
        let message: String?
        let code: String?
    }

    private func validateHTTP(response: URLResponse, data: Data) throws {
        guard let http = response as? HTTPURLResponse else {
            throw APIClientError.invalidResponse
        }
        guard (200...299).contains(http.statusCode) else {
            let payload = try? JSONDecoder().decode(ServerErrorPayload.self, from: data)
            let msg = (payload?.message?.isEmpty == false ? payload?.message : nil)
                ?? (payload?.error?.isEmpty == false ? payload?.error : nil)
                ?? String(data: data, encoding: .utf8)
                ?? "Unknown error"
            if http.statusCode == 503 && payload?.code == "HOME_NODE_OFFLINE" {
                throw APIClientError.homeNodeOffline(msg)
            }
            if http.statusCode == 507 && payload?.code == "STAGING_BUFFER_FULL" {
                throw APIClientError.stagingBufferFull(msg)
            }
            throw APIClientError.httpError(http.statusCode, msg)
        }
    }

    private func ensureChecksumConfirmed(_ result: UploadConfirmResponse, expectedSha256: String) throws {
        let confirmedHash = (result.serverSha256 ?? result.hash)?.lowercased()
        let verifiedFlag = (result.checksumVerified == true) || (result.canDelete == true)
        guard result.success,
              verifiedFlag,
              let serverHash = confirmedHash,
              serverHash == expectedSha256.lowercased() else {
            let detail = result.error ?? "Server hash (\(confirmedHash ?? "nil")) did not match local master (\(expectedSha256.prefix(12))...)"
            throw APIClientError.checksumNotConfirmed(detail)
        }
    }
}
