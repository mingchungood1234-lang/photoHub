import AVFoundation
import CryptoKit
import Foundation
import ImageIO
import UIKit
import UniformTypeIdentifiers

/// Zero-App-Group iOS Share Extension so `photoHub` appears directly in the native Apple Photos
/// and Files Share Sheet for ALL media — including large 4K videos, ProRAW DNGs, Live Photos,
/// and multi-selected batches (up to 25 items) — while staying 100% compatible with Free Apple
/// Developer Accounts (no App Groups entitlement required).
///
/// Memory safety & reliability:
///   - iOS kills Share Extensions above ~120 MB RAM; this controller NEVER decodes or loads
///     media bytes into RAM.
///   - Step 1: Checks `provider.suggestedName` for `PHOTOHUB_PROXY_<prefix>` (0 bytes I/O).
///   - Step 2: Inspects the staged file on disk via `loadFileRepresentation`:
///       * Images: Reads EXIF/TIFF headers via `ImageIO` (`PhotoHubProxy:<hex>`, true
///         `DateTimeOriginal` with timezone offset, `PixelWidth` x `PixelHeight`).
///       * Videos: Reads container metadata via `AVURLAsset` (`PhotoHubProxy:<hex>`, true
///         QuickTime `creationDate`, `duration`, natural track dimensions) + 256 KB head /
///         512 KB tail binary scan.
///       * Never trusts freshly-created temp staging file POSIX `creationDate` (`NOW`) as capture time.
///       * For files <= 80 MB without an embedded tag, streams SHA-256 in 64 KB chunks (~64 KB RAM).
///       * Guards multi-GB Apple Photos exports with a 6-second timeout fallback to `suggestedName`.
///   - Step 3: Hands off a compact `photohub://share-original?v=2&items=<base64url>` URL via
///     the iOS 18+ `openURL:options:completionHandler:` selector on the real `UIApplication`
///     responder (zero compile-time `UIApplication` reference under `APPLICATION_EXTENSION_API_ONLY=YES`).
@objc(ShareViewController)
final class ShareViewController: UIViewController {
    private struct SharePayloadItem: Encodable {
        let h: String?  // masterHash / proxyHash / 16-char prefix hint
        let n: String?  // filename hint
        let v: Bool     // isVideo
        let d: Double?  // TRUE EXIF / QuickTime capture unix timestamp (never temp staging NOW)
        let w: Int?     // pixelWidth
        let ht: Int?    // pixelHeight
        let dur: Double? // video duration in seconds
        let sz: Int64?  // exported file size in bytes
    }

    private static let maxItems = 25
    private static let maxStreamHashBytes: Int64 = 80 * 1024 * 1024 // 80 MB cap for in-extension SHA-256
    private static let hashChunkSize = 64 * 1024
    private static let videoExtensions: Set<String> = ["mp4", "mov", "m4v", "3gp", "avi", "mkv", "webm"]

    private let cardView = UIView()
    private let titleLabel = UILabel()
    private let statusLabel = UILabel()
    private let spinner = UIActivityIndicatorView(style: .medium)
    private let openButton = UIButton(type: .system)
    private let cancelButton = UIButton(type: .system)

    private var hasStartedExtraction = false
    private var preparedHandoffURL: URL?

    override func viewDidLoad() {
        super.viewDidLoad()
        setupUI()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard !hasStartedExtraction else { return }
        hasStartedExtraction = true
        extractAndHandoff()
    }

    // MARK: - Compact Branded UI

    private func setupUI() {
        view.backgroundColor = UIColor.black.withAlphaComponent(0.35)

        cardView.translatesAutoresizingMaskIntoConstraints = false
        cardView.backgroundColor = .secondarySystemBackground
        cardView.layer.cornerRadius = 22
        cardView.layer.masksToBounds = true

        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        titleLabel.text = "photoHub · Share Original"
        titleLabel.font = .systemFont(ofSize: 17, weight: .bold)
        titleLabel.textColor = .label
        titleLabel.textAlignment = .center

        statusLabel.translatesAutoresizingMaskIntoConstraints = false
        statusLabel.text = "Preparing selected media…"
        statusLabel.font = .systemFont(ofSize: 14, weight: .medium)
        statusLabel.textColor = .secondaryLabel
        statusLabel.textAlignment = .center
        statusLabel.numberOfLines = 3

        spinner.translatesAutoresizingMaskIntoConstraints = false
        spinner.color = UIColor(red: 0.98, green: 0.45, blue: 0.09, alpha: 1.0)
        spinner.startAnimating()

        openButton.translatesAutoresizingMaskIntoConstraints = false
        openButton.setTitle("Open in photoHub", for: .normal)
        openButton.titleLabel?.font = .systemFont(ofSize: 16, weight: .bold)
        openButton.setTitleColor(.white, for: .normal)
        openButton.backgroundColor = UIColor(red: 0.98, green: 0.45, blue: 0.09, alpha: 1.0)
        openButton.layer.cornerRadius = 14
        openButton.isHidden = true
        openButton.addTarget(self, action: #selector(handleOpenButtonTap), for: .touchUpInside)

        cancelButton.translatesAutoresizingMaskIntoConstraints = false
        cancelButton.setTitle("Cancel", for: .normal)
        cancelButton.titleLabel?.font = .systemFont(ofSize: 15, weight: .semibold)
        cancelButton.setTitleColor(.secondaryLabel, for: .normal)
        cancelButton.addTarget(self, action: #selector(handleCancelTap), for: .touchUpInside)

        let stack = UIStackView(arrangedSubviews: [titleLabel, spinner, statusLabel, openButton, cancelButton])
        stack.translatesAutoresizingMaskIntoConstraints = false
        stack.axis = .vertical
        stack.alignment = .fill
        stack.spacing = 12
        stack.setCustomSpacing(16, after: statusLabel)

        cardView.addSubview(stack)
        view.addSubview(cardView)

        NSLayoutConstraint.activate([
            cardView.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            cardView.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 28),
            cardView.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -28),

            stack.topAnchor.constraint(equalTo: cardView.topAnchor, constant: 24),
            stack.bottomAnchor.constraint(equalTo: cardView.bottomAnchor, constant: -18),
            stack.leadingAnchor.constraint(equalTo: cardView.leadingAnchor, constant: 20),
            stack.trailingAnchor.constraint(equalTo: cardView.trailingAnchor, constant: -20),

            openButton.heightAnchor.constraint(equalToConstant: 46),
            cancelButton.heightAnchor.constraint(equalToConstant: 36),
        ])
    }

    @objc private func handleOpenButtonTap() {
        guard let url = preparedHandoffURL else {
            finishExtension()
            return
        }
        openButton.isEnabled = false
        statusLabel.text = "Opening photoHub…"
        openHostAppURL(url) { [weak self] opened in
            guard let self else { return }
            if opened {
                self.finishExtension(afterDelay: 0.45)
            } else {
                self.openButton.isEnabled = true
                self.statusLabel.text = "Could not switch automatically. Open photoHub directly to continue."
            }
        }
    }

    @objc private func handleCancelTap() {
        finishExtension()
    }

    private func finishExtension(afterDelay delay: TimeInterval = 0) {
        let complete: () -> Void = { [weak self] in
            self?.extensionContext?.completeRequest(returningItems: nil, completionHandler: nil)
        }
        if delay > 0 {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: complete)
        } else {
            DispatchQueue.main.async(execute: complete)
        }
    }

    // MARK: - Zero-Copy Media Inspection

    private func extractAndHandoff() {
        let extensionItems = (extensionContext?.inputItems as? [NSExtensionItem]) ?? []
        var providers: [NSItemProvider] = []
        for item in extensionItems {
            guard let attachments = item.attachments else { continue }
            for provider in attachments {
                if Self.isSupportedProvider(provider) {
                    providers.append(provider)
                    if providers.count >= Self.maxItems {
                        break
                    }
                }
            }
            if providers.count >= Self.maxItems {
                break
            }
        }

        guard !providers.isEmpty else {
            let fallbackURL = URL(string: "photohub://share-original")!
            preparedHandoffURL = fallbackURL
            presentReadyState(url: fallbackURL, count: 0)
            return
        }

        statusLabel.text = providers.count > 1
            ? "Inspecting \(providers.count) items…"
            : "Inspecting media…"

        let lock = NSLock()
        var results = Array<SharePayloadItem?>(repeating: nil, count: providers.count)
        let group = DispatchGroup()

        for (index, provider) in providers.enumerated() {
            group.enter()
            Self.inspectProvider(provider) { payloadItem in
                lock.lock()
                results[index] = payloadItem
                lock.unlock()
                group.leave()
            }
        }

        group.notify(queue: .main) { [weak self] in
            guard let self else { return }
            let collected = results.compactMap { $0 }
            let handoffURL = Self.buildHandoffURL(items: collected)
            self.preparedHandoffURL = handoffURL
            self.presentReadyState(url: handoffURL, count: collected.count)
        }
    }

    private func presentReadyState(url: URL, count: Int) {
        statusLabel.text = count > 1
            ? "Opening photoHub for \(count) originals…"
            : "Opening photoHub to fetch original…"

        openHostAppURL(url) { [weak self] opened in
            guard let self else { return }
            if opened {
                // Keep extension alive briefly so iOS finishes cold-launching photoHub cleanly.
                self.finishExtension(afterDelay: 0.5)
            } else {
                // If iOS requires a direct tap inside the extension UI to open the host app,
                // present an obvious one-tap button immediately instead of failing silently.
                self.spinner.stopAnimating()
                self.spinner.isHidden = true
                self.statusLabel.text = count > 1
                    ? "Tap below to fetch \(count) originals in photoHub."
                    : "Tap below to fetch the full-resolution original in photoHub."
                self.openButton.isHidden = false
            }
        }
    }

    /// Traverses the responder chain to locate the runtime application instance and invoke the
    /// non-deprecated iOS 18+ `openURL:options:completionHandler:` selector safely under
    /// `APPLICATION_EXTENSION_API_ONLY=YES`.
    private func openHostAppURL(_ url: URL, completion: @escaping (Bool) -> Void) {
        let openSelector = NSSelectorFromString("openURL:options:completionHandler:")
        let appClass: AnyClass? = NSClassFromString("UIApplication")
        var responder: UIResponder? = self
        while let current = responder {
            let isApp = appClass.map { current.isKind(of: $0) } ?? false
            if isApp,
               current.responds(to: openSelector),
               let imp = current.method(for: openSelector) {
                typealias OpenURLFunc = @convention(c) (
                    AnyObject,
                    Selector,
                    NSURL,
                    NSDictionary,
                    (@convention(block) (Bool) -> Void)?
                ) -> Void
                let fn = unsafeBitCast(imp, to: OpenURLFunc.self)
                fn(current, openSelector, url as NSURL, NSDictionary()) { ok in
                    DispatchQueue.main.async {
                        completion(ok)
                    }
                }
                return
            }
            responder = current.next
        }

        if let context = extensionContext {
            context.open(url) { ok in
                DispatchQueue.main.async {
                    completion(ok)
                }
            }
        } else {
            DispatchQueue.main.async {
                completion(false)
            }
        }
    }

    // MARK: - Provider & File Metadata Helpers

    private static let livePhotoTypeIdentifier = "com.apple.live-photo"

    private static func isSupportedProvider(_ provider: NSItemProvider) -> Bool {
        for tid in provider.registeredTypeIdentifiers {
            if tid == livePhotoTypeIdentifier { return true }
            if let ut = UTType(tid) {
                if ut.conforms(to: .movie)
                    || ut.conforms(to: .video)
                    || ut.conforms(to: .audiovisualContent)
                    || ut.conforms(to: .image)
                    || ut.conforms(to: .fileURL) {
                    return true
                }
            }
        }
        return provider.hasItemConformingToTypeIdentifier(UTType.movie.identifier)
            || provider.hasItemConformingToTypeIdentifier(UTType.image.identifier)
            || provider.hasItemConformingToTypeIdentifier(livePhotoTypeIdentifier)
            || provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier)
    }

    private static func detectVideo(provider: NSItemProvider, filename: String?) -> Bool {
        // Live Photos register both image and live-photo types; treat Live Photos as photos, not videos.
        if provider.hasItemConformingToTypeIdentifier(livePhotoTypeIdentifier)
            && !provider.hasItemConformingToTypeIdentifier(UTType.movie.identifier) {
            return false
        }
        for tid in provider.registeredTypeIdentifiers {
            if let ut = UTType(tid), (ut.conforms(to: .movie) || ut.conforms(to: .video)) {
                return true
            }
        }
        if provider.hasItemConformingToTypeIdentifier(UTType.movie.identifier)
            || provider.hasItemConformingToTypeIdentifier(UTType.quickTimeMovie.identifier)
            || provider.hasItemConformingToTypeIdentifier(UTType.mpeg4Movie.identifier) {
            return true
        }
        if let filename {
            let ext = URL(fileURLWithPath: filename).pathExtension.lowercased()
            if videoExtensions.contains(ext) {
                return true
            }
        }
        return false
    }

    private static func bestTypeIdentifier(for provider: NSItemProvider, isVideo: Bool) -> String {
        if isVideo {
            if let exact = provider.registeredTypeIdentifiers.first(where: { tid in
                guard let ut = UTType(tid) else { return false }
                return ut.conforms(to: .movie) || ut.conforms(to: .video)
            }) {
                return exact
            }
            if provider.hasItemConformingToTypeIdentifier(UTType.quickTimeMovie.identifier) {
                return UTType.quickTimeMovie.identifier
            }
            if provider.hasItemConformingToTypeIdentifier(UTType.mpeg4Movie.identifier) {
                return UTType.mpeg4Movie.identifier
            }
            return UTType.movie.identifier
        }
        if let exactImage = provider.registeredTypeIdentifiers.first(where: { tid in
            guard let ut = UTType(tid) else { return false }
            return ut.conforms(to: .image)
        }) {
            return exactImage
        }
        if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
            return UTType.image.identifier
        }
        if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
            return UTType.fileURL.identifier
        }
        return provider.registeredTypeIdentifiers.first ?? UTType.data.identifier
    }

    private static func inspectProvider(
        _ provider: NSItemProvider,
        completion: @escaping (SharePayloadItem?) -> Void
    ) {
        let suggested = provider.suggestedName?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let isVideo = detectVideo(provider: provider, filename: suggested)

        // 1. Instant zero-copy fast path: if Apple Photos already exposes PHOTOHUB_PROXY_<prefix>
        // in `suggestedName`, skip file export completely (works for 10 GB videos in 0 ms!).
        if let suggested, !suggested.isEmpty,
           let prefix = extractMasterHashPrefix(fromProxyFilename: suggested) {
            completion(SharePayloadItem(h: prefix, n: suggested, v: isVideo, d: nil, w: nil, ht: nil, dur: nil, sz: nil))
            return
        }

        let typeId = bestTypeIdentifier(for: provider, isVideo: isVideo)
        let completionLock = NSLock()
        var didComplete = false
        let finishOnce: (SharePayloadItem?) -> Void = { result in
            completionLock.lock()
            let alreadyDone = didComplete
            didComplete = true
            completionLock.unlock()
            if !alreadyDone {
                completion(result)
            }
        }

        // Guard against Apple Photos stalling while exporting a multi-GB video: fall back to
        // zero-copy `suggestedName` metadata handoff after 6 seconds so the Share Sheet stays instant.
        if let suggested, !suggested.isEmpty {
            DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 6.0) {
                finishOnce(SharePayloadItem(h: nil, n: suggested, v: isVideo, d: nil, w: nil, ht: nil, dur: nil, sz: nil))
            }
        }

        // 2. Ask iOS for a read-only file URL on disk (zero full-file RAM buffering).
        provider.loadFileRepresentation(forTypeIdentifier: typeId) { url, _ in
            if let url {
                let item = inspectFileURL(url, suggestedName: suggested, isVideoHint: isVideo)
                finishOnce(item)
                return
            }

            // Fallback: if Photos/Files exposed a URL directly via loadItem, inspect it.
            provider.loadItem(forTypeIdentifier: typeId, options: nil) { rawItem, _ in
                if let fileURL = rawItem as? URL, fileURL.isFileURL {
                    let accessed = fileURL.startAccessingSecurityScopedResource()
                    defer {
                        if accessed { fileURL.stopAccessingSecurityScopedResource() }
                    }
                    let item = inspectFileURL(fileURL, suggestedName: suggested, isVideoHint: isVideo)
                    finishOnce(item)
                    return
                }

                if let suggested, !suggested.isEmpty {
                    finishOnce(SharePayloadItem(h: nil, n: suggested, v: isVideo, d: nil, w: nil, ht: nil, dur: nil, sz: nil))
                } else {
                    finishOnce(nil)
                }
            }
        }
    }

    private static func inspectFileURL(
        _ url: URL,
        suggestedName: String?,
        isVideoHint: Bool
    ) -> SharePayloadItem {
        let urlName = url.lastPathComponent.trimmingCharacters(in: .whitespacesAndNewlines)
        // Prefer `suggestedName` when Apple Photos renamed the temp file to a random UUID!
        let effectiveName: String? = {
            if let suggestedName, !suggestedName.isEmpty,
               (urlName.isEmpty || looksLikeRandomUUIDFilename(urlName)) {
                return suggestedName
            }
            if !urlName.isEmpty { return urlName }
            if let suggestedName, !suggestedName.isEmpty { return suggestedName }
            return nil
        }()
        let ext = URL(fileURLWithPath: effectiveName ?? urlName).pathExtension.lowercased()
        let isVideo = isVideoHint || videoExtensions.contains(ext)

        let resourceValues = try? url.resourceValues(forKeys: [.fileSizeKey, .creationDateKey, .contentModificationDateKey])
        let fileSize = Int64(resourceValues?.fileSize ?? 0)
        let sizeHint: Int64? = fileSize > 0 ? fileSize : nil

        // Extract REAL capture date, dimensions, duration, and embedded PhotoHubProxy tag
        // from EXIF (images) or QuickTime/MP4 headers (videos) without decoding pixels!
        var embeddedHash: String?
        var trueCaptureDate: Date?
        var pixelWidth: Int?
        var pixelHeight: Int?
        var durationSeconds: Double?

        if isVideo {
            let vMeta = inspectVideoHeaderMetadata(url: url)
            embeddedHash = vMeta.proxyHash
            trueCaptureDate = vMeta.creationDate
            pixelWidth = vMeta.width
            pixelHeight = vMeta.height
            durationSeconds = vMeta.duration
        } else {
            let iMeta = inspectImageHeaderMetadata(url: url)
            embeddedHash = iMeta.proxyHash
            trueCaptureDate = iMeta.creationDate
            pixelWidth = iMeta.width
            pixelHeight = iMeta.height
        }

        // Only fall back to filesystem date if it wasn't just created by Apple Photos' temp staging copy.
        if trueCaptureDate == nil {
            let fsDate = resourceValues?.creationDate ?? resourceValues?.contentModificationDate
            if let fsDate, abs(Date().timeIntervalSince(fsDate)) > 180 {
                trueCaptureDate = fsDate
            }
        }
        let dateEpoch = trueCaptureDate.map { $0.timeIntervalSince1970 }

        // 1. Check filename prefix PHOTOHUB_PROXY_<prefix16>
        for candidate in [effectiveName, urlName, suggestedName].compactMap({ $0 }) {
            if let prefix = extractMasterHashPrefix(fromProxyFilename: candidate) {
                return SharePayloadItem(
                    h: prefix,
                    n: candidate,
                    v: isVideo,
                    d: dateEpoch,
                    w: pixelWidth,
                    ht: pixelHeight,
                    dur: durationSeconds,
                    sz: sizeHint
                )
            }
        }

        // 2. Embedded metadata tag from ImageIO / AVFoundation OR fast binary head/tail scan
        if let embeddedHash {
            return SharePayloadItem(
                h: embeddedHash,
                n: effectiveName,
                v: isVideo,
                d: dateEpoch,
                w: pixelWidth,
                ht: pixelHeight,
                dur: durationSeconds,
                sz: sizeHint
            )
        }
        if let scanned = scanEmbeddedProxyMarker(url: url, fileSize: fileSize) {
            return SharePayloadItem(
                h: scanned,
                n: effectiveName,
                v: isVideo,
                d: dateEpoch,
                w: pixelWidth,
                ht: pixelHeight,
                dur: durationSeconds,
                sz: sizeHint
            )
        }

        // 3. Stream SHA-256 in 64 KB chunks for files <= 80 MB (covers all compressed proxies & photos).
        //    Skip hashing huge > 80 MB raw videos so the extension opens the main app instantly.
        if fileSize > 0 && fileSize <= maxStreamHashBytes {
            if let sha = computeStreamingSHA256(url: url) {
                return SharePayloadItem(
                    h: sha,
                    n: effectiveName,
                    v: isVideo,
                    d: dateEpoch,
                    w: pixelWidth,
                    ht: pixelHeight,
                    dur: durationSeconds,
                    sz: sizeHint
                )
            }
        }

        return SharePayloadItem(
            h: nil,
            n: effectiveName,
            v: isVideo,
            d: dateEpoch,
            w: pixelWidth,
            ht: pixelHeight,
            dur: durationSeconds,
            sz: sizeHint
        )
    }

    private static func looksLikeRandomUUIDFilename(_ filename: String) -> Bool {
        let stem = URL(fileURLWithPath: filename).deletingPathExtension().lastPathComponent
        let cleaned = stem.hasPrefix("trim.") ? String(stem.dropFirst(5)) : stem
        return UUID(uuidString: cleaned) != nil
    }

    private static func inspectImageHeaderMetadata(
        url: URL
    ) -> (proxyHash: String?, creationDate: Date?, width: Int?, height: Int?) {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
              let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any] else {
            return (nil, nil, nil, nil)
        }

        let rawW = (props[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue
        let rawH = (props[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue
        let width = (rawW ?? 0) > 0 ? rawW : nil
        let height = (rawH ?? 0) > 0 ? rawH : nil

        var proxyHash: String?
        if let exif = props[kCGImagePropertyExifDictionary] as? [CFString: Any],
           let comment = exif[kCGImagePropertyExifUserComment] as? String {
            proxyHash = parseMarkerHash(from: comment)
        }
        if proxyHash == nil,
           let tiff = props[kCGImagePropertyTIFFDictionary] as? [CFString: Any],
           let desc = tiff[kCGImagePropertyTIFFImageDescription] as? String {
            proxyHash = parseMarkerHash(from: desc)
        }

        var creationDate: Date?
        if let exif = props[kCGImagePropertyExifDictionary] as? [CFString: Any] {
            let rawDate = (exif[kCGImagePropertyExifDateTimeOriginal] as? String)
                ?? (exif[kCGImagePropertyExifDateTimeDigitized] as? String)
            let rawOffset = (exif[kCGImagePropertyExifOffsetTimeOriginal] as? String)
                ?? (exif[kCGImagePropertyExifOffsetTimeDigitized] as? String)
                ?? (exif[kCGImagePropertyExifOffsetTime] as? String)
            if let rawDate {
                creationDate = parseExifDate(rawDate, offsetString: rawOffset)
            }
        }
        if creationDate == nil,
           let tiff = props[kCGImagePropertyTIFFDictionary] as? [CFString: Any],
           let rawDate = tiff[kCGImagePropertyTIFFDateTime] as? String {
            creationDate = parseExifDate(rawDate, offsetString: nil)
        }

        return (proxyHash, creationDate, width, height)
    }

    private static func inspectVideoHeaderMetadata(
        url: URL
    ) -> (proxyHash: String?, creationDate: Date?, width: Int?, height: Int?, duration: Double?) {
        let asset = AVURLAsset(url: url, options: [AVURLAssetPreferPreciseDurationAndTimingKey: false])
        var proxyHash: String?
        var allItems: [AVMetadataItem] = asset.commonMetadata
        for fmt in asset.availableMetadataFormats {
            allItems.append(contentsOf: asset.metadata(forFormat: fmt))
        }
        for item in allItems {
            if let str = item.stringValue, let parsed = parseMarkerHash(from: str) {
                proxyHash = parsed
                break
            }
        }

        let creationDate = asset.creationDate?.dateValue
        let rawSec = CMTimeGetSeconds(asset.duration)
        let duration: Double? = (rawSec.isFinite && rawSec > 0) ? (rawSec * 100).rounded() / 100 : nil

        var width: Int?
        var height: Int?
        if let track = asset.tracks(withMediaType: .video).first {
            let transformed = track.naturalSize.applying(track.preferredTransform)
            let w = Int(abs(transformed.width).rounded())
            let h = Int(abs(transformed.height).rounded())
            if w > 0 && h > 0 {
                width = w
                height = h
            }
        }
        return (proxyHash, creationDate, width, height, duration)
    }

    private static func parseExifDate(_ raw: String, offsetString: String?) -> Date? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let df = DateFormatter()
        df.locale = Locale(identifier: "en_US_POSIX")
        df.calendar = Calendar(identifier: .gregorian)
        if let offsetString = offsetString?.trimmingCharacters(in: .whitespacesAndNewlines),
           !offsetString.isEmpty {
            df.dateFormat = "yyyy:MM:dd HH:mm:ssXXXXX"
            if let dt = df.date(from: "\(trimmed)\(offsetString)") {
                return dt
            }
        }
        df.timeZone = TimeZone.current
        df.dateFormat = "yyyy:MM:dd HH:mm:ss"
        return df.date(from: trimmed)
    }

    private static func parseMarkerHash(from raw: String) -> String? {
        guard let range = raw.range(of: "PhotoHubProxy:", options: [.caseInsensitive]) else { return nil }
        let remainder = raw[range.upperBound...]
        let hex = String(remainder.trimmingCharacters(in: .whitespacesAndNewlines).prefix(while: { $0.isHexDigit })).lowercased()
        return hex.count >= 8 ? String(hex.prefix(64)) : nil
    }

    private static func extractMasterHashPrefix(fromProxyFilename filename: String) -> String? {
        let base = URL(fileURLWithPath: filename).lastPathComponent
        let upper = base.uppercased()
        let marker = "PHOTOHUB_PROXY_"
        guard let range = upper.range(of: marker) else { return nil }
        let suffix = base[range.upperBound...]
        let hexPrefix = String(suffix.prefix(while: { $0.isHexDigit })).lowercased()
        return hexPrefix.count >= 8 ? String(hexPrefix.prefix(16)) : nil
    }

    private static func scanEmbeddedProxyMarker(url: URL, fileSize: Int64) -> String? {
        guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
        defer { try? handle.close() }

        let markerData = Data("PhotoHubProxy:".utf8)

        func extractFromData(_ data: Data) -> String? {
            guard !data.isEmpty, let range = data.range(of: markerData) else { return nil }
            let start = range.upperBound
            let end = min(data.endIndex, start + 64)
            guard start < end else { return nil }
            let slice = data[start..<end]
            guard let text = String(data: slice, encoding: .ascii)
                ?? String(data: slice, encoding: .isoLatin1) else {
                return nil
            }
            let hex = String(text.prefix(while: { $0.isHexDigit })).lowercased()
            return hex.count >= 8 ? hex : nil
        }

        // Check header (first 256 KB — covers JPEG/HEIC EXIF and faststart MP4 moov/udta)
        if let head = try? handle.read(upToCount: 262_144), let found = extractFromData(head) {
            return found
        }

        // Check tail (last 512 KB — covers non-faststart MP4/MOV moov/udta at end of file)
        if fileSize > 262_144 {
            let tailSize: UInt64 = 524_288
            let tailOffset = fileSize > Int64(tailSize) ? UInt64(fileSize) - tailSize : 0
            if (try? handle.seek(toOffset: tailOffset)) != nil,
               let tail = try? handle.read(upToCount: Int(tailSize)),
               let found = extractFromData(tail) {
                return found
            }
        }
        return nil
    }

    private static func computeStreamingSHA256(url: URL) -> String? {
        guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
        defer { try? handle.close() }

        var hasher = SHA256()
        while true {
            var eof = false
            var failed = false
            autoreleasepool {
                do {
                    if let chunk = try handle.read(upToCount: hashChunkSize), !chunk.isEmpty {
                        hasher.update(data: chunk)
                    } else {
                        eof = true
                    }
                } catch {
                    failed = true
                }
            }
            if failed { return nil }
            if eof { break }
        }
        let digest = hasher.finalize()
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    private static func buildHandoffURL(items: [SharePayloadItem]) -> URL {
        var components = URLComponents()
        components.scheme = "photohub"
        components.host = "share-original"

        guard !items.isEmpty,
              let jsonData = try? JSONEncoder().encode(items) else {
            return components.url ?? URL(string: "photohub://share-original")!
        }

        let b64Url = jsonData
            .base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")

        components.queryItems = [
            URLQueryItem(name: "v", value: "2"),
            URLQueryItem(name: "items", value: b64Url),
        ]
        return components.url ?? URL(string: "photohub://share-original")!
    }
}
