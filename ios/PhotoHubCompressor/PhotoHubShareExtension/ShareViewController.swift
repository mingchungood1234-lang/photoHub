import CryptoKit
import Foundation
import UIKit
import UniformTypeIdentifiers

/// Zero-App-Group iOS Share Extension so `photoHub` appears directly in the native Apple Photos
/// and Files Share Sheet for ALL media — including large 4K videos, ProRAW DNGs, Live Photos,
/// and multi-selected batches (up to 25 items) — while staying 100% compatible with Free Apple
/// Developer Accounts (no App Groups entitlement required).
///
/// Memory safety: iOS kills Share Extensions above ~120 MB RAM. This controller NEVER loads
/// shared videos or photos into memory:
///   1. Checks `provider.suggestedName` for `PHOTOHUB_PROXY_<prefix>` first (0 bytes I/O).
///   2. Otherwise inspects the file on disk via `loadFileRepresentation`:
///      - Extracts filename + creationDate + `PHOTOHUB_PROXY_<prefix>`.
///      - Scans only the first 64 KB and last 128 KB for embedded `PhotoHubProxy:<hex>` metadata.
///      - For files <= 80 MB without an embedded tag, streams SHA-256 in 64 KB chunks (~64 KB RAM).
///      - For huge > 80 MB originals, skips hashing and passes filename + timestamp immediately.
///   3. Hands off a compact `photohub://share-original?v=2&items=<base64url>` URL to the main app.
@objc(ShareViewController)
final class ShareViewController: UIViewController {
    private struct SharePayloadItem: Encodable {
        let h: String? // masterHash / proxyHash / 16-char prefix hint
        let n: String? // filename hint
        let v: Bool    // isVideo
        let d: Double? // creationDate unix timestamp (optional)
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
        openHostAppURL(url) { [weak self] _ in
            self?.finishExtension(afterDelay: 0.15)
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
                self.finishExtension(afterDelay: 0.2)
            } else {
                // If iOS requires an explicit tap inside the extension UI to jump to the host app,
                // present a clear one-tap button immediately instead of failing silently.
                self.spinner.stopAnimating()
                self.spinner.isHidden = true
                self.statusLabel.text = count > 1
                    ? "Tap below to fetch \(count) originals in photoHub."
                    : "Tap below to fetch the full-resolution original in photoHub."
                self.openButton.isHidden = false
            }
        }
    }

    /// Traverses the responder chain to invoke the non-deprecated iOS 18+ `openURL:options:completionHandler:`
    /// selector without referencing `UIApplication` directly (stays clean under `APPLICATION_EXTENSION_API_ONLY=YES`).
    private func openHostAppURL(_ url: URL, completion: @escaping (Bool) -> Void) {
        let openSelector = NSSelectorFromString("openURL:options:completionHandler:")
        var responder: UIResponder? = self
        while let current = responder {
            if current.responds(to: openSelector),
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

    private static func isSupportedProvider(_ provider: NSItemProvider) -> Bool {
        for tid in provider.registeredTypeIdentifiers {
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
            || provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier)
    }

    private static func detectVideo(provider: NSItemProvider, filename: String?) -> Bool {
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
            completion(SharePayloadItem(h: prefix, n: suggested, v: isVideo, d: nil))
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

        // Guard against Apple Photos taking too long to export a multi-GB video: fall back to
        // zero-copy `suggestedName` metadata handoff after 6 seconds so the Share Sheet never stalls.
        if let suggested, !suggested.isEmpty {
            DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 6.0) {
                finishOnce(SharePayloadItem(h: nil, n: suggested, v: isVideo, d: nil))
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

                // Final zero-copy fallback: pass suggestedName alone so the main app can match
                // against Apple Photos / server metadata even if iOS refused to export a huge file.
                if let suggested, !suggested.isEmpty {
                    finishOnce(SharePayloadItem(h: nil, n: suggested, v: isVideo, d: nil))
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
        let effectiveName: String? = {
            if !urlName.isEmpty { return urlName }
            if let suggestedName, !suggestedName.isEmpty { return suggestedName }
            return nil
        }()
        let ext = URL(fileURLWithPath: effectiveName ?? urlName).pathExtension.lowercased()
        let isVideo = isVideoHint || videoExtensions.contains(ext)

        let resourceValues = try? url.resourceValues(forKeys: [.fileSizeKey, .creationDateKey, .contentModificationDateKey])
        let fileSize = Int64(resourceValues?.fileSize ?? 0)
        let creationDate = resourceValues?.creationDate ?? resourceValues?.contentModificationDate
        let dateEpoch = creationDate.map { $0.timeIntervalSince1970 }

        // 1. Check filename prefix PHOTOHUB_PROXY_<prefix16>
        for candidate in [effectiveName, suggestedName].compactMap({ $0 }) {
            if let prefix = extractMasterHashPrefix(fromProxyFilename: candidate) {
                return SharePayloadItem(h: prefix, n: candidate, v: isVideo, d: dateEpoch)
            }
        }

        // 2. Fast header + tail scan (<= 192 KB total) for embedded `PhotoHubProxy:<hex>` marker
        if let embedded = scanEmbeddedProxyMarker(url: url, fileSize: fileSize) {
            return SharePayloadItem(h: embedded, n: effectiveName, v: isVideo, d: dateEpoch)
        }

        // 3. Stream SHA-256 in 64 KB chunks for files <= 80 MB (covers all compressed proxies & photos).
        //    Skip hashing huge > 80 MB raw videos so the extension opens the main app instantly.
        if fileSize > 0 && fileSize <= maxStreamHashBytes {
            if let sha = computeStreamingSHA256(url: url) {
                return SharePayloadItem(h: sha, n: effectiveName, v: isVideo, d: dateEpoch)
            }
        }

        return SharePayloadItem(h: nil, n: effectiveName, v: isVideo, d: dateEpoch)
    }

    private static func extractMasterHashPrefix(fromProxyFilename filename: String) -> String? {
        let base = URL(fileURLWithPath: filename).lastPathComponent
        let upper = base.uppercased()
        let marker = "PHOTOHUB_PROXY_"
        guard let range = upper.range(of: marker) else { return nil }
        let suffix = base[range.upperBound...]
        let hexPrefix = String(suffix.prefix(while: { $0.isHexDigit })).lowercased()
        return hexPrefix.count >= 8 ? hexPrefix : nil
    }

    private static func scanEmbeddedProxyMarker(url: URL, fileSize: Int64) -> String? {
        guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
        defer { try? handle.close() }

        let markerBytes = Array("PhotoHubProxy:".utf8)

        func extractFromData(_ data: Data) -> String? {
            guard !data.isEmpty, let range = data.range(of: Data(markerBytes)) else { return nil }
            let start = range.upperBound
            let end = min(data.endIndex, start + 64)
            guard start < end else { return nil }
            let slice = data[start..<end]
            guard let text = String(data: slice, encoding: .ascii) else { return nil }
            let hex = String(text.prefix(while: { $0.isHexDigit })).lowercased()
            return hex.count >= 8 ? hex : nil
        }

        // Check header (first 64 KB — covers JPEG/HEIC EXIF and faststart MP4 moov/udta)
        if let head = try? handle.read(upToCount: 65_536), let found = extractFromData(head) {
            return found
        }

        // Check tail (last 128 KB — covers non-faststart MP4/MOV moov/udta at end of file)
        if fileSize > 65_536 {
            let tailOffset = max(UInt64(0), UInt64(fileSize) - 131_072)
            if (try? handle.seek(toOffset: tailOffset)) != nil,
               let tail = try? handle.read(upToCount: 131_072),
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
