import SwiftUI
import UIKit

struct NightBackupSheet: View {
    @ObservedObject var settings: AppSettings
    @ObservedObject private var coordinator = NightBackupCoordinator.shared
    @Environment(\.dismiss) private var dismiss

    @State private var wifiOnly: Bool
    @State private var requireCharging: Bool
    @State private var windowLimitMB: Int
    @State private var batterySaverDiscretionary: Bool
    @State private var showCancelConfirm: Bool = false
    @State private var isReverifyingCloud: Bool = false
    @State private var reverifyFeedback: String? = nil

    init(settings: AppSettings) {
        self.settings = settings
        _wifiOnly = State(initialValue: settings.nightBackupWifiOnly)
        _requireCharging = State(initialValue: settings.nightBackupRequireCharging)
        let storedCap = settings.nightBackupWindowLimitMB
        let validCap = [500, 750, 1024].contains(storedCap) ? storedCap : 750
        _windowLimitMB = State(initialValue: validCap)
        _batterySaverDiscretionary = State(initialValue: settings.nightBackupBatterySaverDiscretionary)
    }

    private var cp: NightBackupCheckpoint {
        coordinator.checkpoint
    }

    private var hasMorningSummary: Bool {
        !cp.isActive && cp.sessionFinishedAt != nil && cp.totalCandidates > 0
    }

    private func formatBytes(_ bytes: Int64) -> String {
        ByteCountFormatter.string(fromByteCount: max(0, bytes), countStyle: .file)
    }

    private func capLabel(_ mb: Int) -> String {
        mb >= 1024 ? "1 GB" : "\(mb) MB"
    }

    var body: some View {
        AdaptiveNavigationStack {
            ZStack {
                PhotoHubPalette.canvas.ignoresSafeArea()

                ScrollView {
                    VStack(spacing: 16) {
                        headerBanner

                        if cp.isActive {
                            liveProgressCard
                            activeControlsSection
                        } else {
                            if hasMorningSummary {
                                morningSummaryCard
                            }
                            preFlightChecklistCard
                            startButtonSection
                        }

                        if let banner = coordinator.statusBanner,
                           !banner.isEmpty,
                           banner != coordinator.schedulerDiagnosticNote,
                           banner != coordinator.activeEngine.fallbackReason {
                            HStack(alignment: .top, spacing: 10) {
                                Image(systemName: "info.circle.fill")
                                    .foregroundColor(PhotoHubPalette.orange)
                                Text(banner)
                                    .font(.caption)
                                    .foregroundColor(PhotoHubPalette.ink)
                                Spacer()
                            }
                            .padding(12)
                            .background(PhotoHubPalette.orange.opacity(0.10), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 14)
                }
            }
            .navigationTitle("Overnight Backup")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarTrailing) {
                    Button("Done") {
                        dismiss()
                    }
                    .font(.subheadline.weight(.semibold))
                }
            }
            .onAppear {
                if !cp.isActive {
                    coordinator.triggerPreFlightRefresh(settings: settings)
                }
            }
            .alert("Stop Overnight Backup?", isPresented: $showCancelConfirm) {
                Button("Stop & Clear Temp Files", role: .destructive) {
                    coordinator.triggerCancelAndCleanStaging()
                }
                Button("Keep Running", role: .cancel) {}
            } message: {
                Text("Stops waiting uploads and clears temporary files. Your Photos library and backed-up Cloud copies stay safe.")
            }
        }
    }

    // MARK: - Header & Engine Badge

    private var headerBanner: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 12) {
                Image(systemName: cp.isActive ? "moon.stars.fill" : "moon.zzz.fill")
                    .font(.title2.weight(.bold))
                    .foregroundColor(PhotoHubPalette.orange)
                    .frame(width: 42, height: 42)
                    .background(PhotoHubPalette.orange.opacity(0.14), in: RoundedRectangle(cornerRadius: 12, style: .continuous))

                VStack(alignment: .leading, spacing: 3) {
                    Text(cp.isActive ? "Overnight Backup Running" : "Overnight Backup")
                        .font(.headline.weight(.bold))
                        .foregroundColor(PhotoHubPalette.ink)
                    Text("Back up large batches while you sleep without filling phone storage.")
                        .font(.caption)
                        .foregroundColor(PhotoHubPalette.muted)
                }
            }

            if cp.isActive || coordinator.activeEngine != .idle {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 6) {
                        Circle()
                            .fill(engineBadgeColor)
                            .frame(width: 8, height: 8)
                        Text(coordinator.activeEngine.badgeTitle)
                            .font(.caption.weight(.bold))
                            .foregroundColor(engineBadgeColor)
                        Spacer()
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(engineBadgeColor.opacity(0.12), in: Capsule())

                    if let subtitle = coordinator.activeEngine.helperSubtitle {
                        Text(subtitle)
                            .font(.caption)
                            .foregroundColor(PhotoHubPalette.muted)
                    }
                }

                let diagNote = coordinator.activeEngine.fallbackReason ?? coordinator.schedulerDiagnosticNote
                if let diagNote, !diagNote.isEmpty {
                    let res = coordinator.taskIdResolution
                    let plistList = res.permittedIdentifiers.isEmpty
                        ? "(none)"
                        : res.permittedIdentifiers.joined(separator: ", ")
                    let rawDiag = """
                    \(diagNote)
                    Bundle ID: \(res.bundleIdentifier)
                    BGTaskSchedulerPermittedIdentifiers: \(plistList)
                    """
                    TechnicalDetailsSection(details: rawDiag)
                }
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(PhotoHubPalette.card, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .stroke(PhotoHubPalette.cardBorder, lineWidth: 1)
        )
    }

    private var engineBadgeColor: Color {
        switch coordinator.activeEngine {
        case .continuousBackgroundIOS26:
            return PhotoHubPalette.mint
        case .backgroundSessionAndProcessing:
            return PhotoHubPalette.orange
        case .foregroundFallback:
            return PhotoHubPalette.warmAmber
        case .idle:
            return PhotoHubPalette.muted
        }
    }

    // MARK: - Pre-Start Checklist

    private var preFlightChecklistCard: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("PRE-START CHECKLIST")
                    .font(.caption.weight(.heavy))
                    .foregroundColor(PhotoHubPalette.muted)
                Spacer()
                Button {
                    coordinator.triggerPreFlightRefresh(settings: settings)
                } label: {
                    if coordinator.isScanningPreFlight {
                        ProgressView().scaleEffect(0.75)
                    } else {
                        Label("Rescan", systemImage: "arrow.clockwise")
                            .font(.caption.weight(.semibold))
                    }
                }
                .foregroundColor(PhotoHubPalette.orange)
                .disabled(coordinator.isScanningPreFlight)
            }

            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(coordinator.preFlight.unbackedCount)")
                        .font(.title2.weight(.heavy).monospacedDigit())
                        .foregroundColor(PhotoHubPalette.ink)
                    Text("Unbacked Items")
                        .font(.caption2)
                        .foregroundColor(PhotoHubPalette.muted)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                VStack(alignment: .leading, spacing: 2) {
                    Text(formatBytes(coordinator.preFlight.estimatedTotalBytes))
                        .font(.title2.weight(.heavy).monospacedDigit())
                        .foregroundColor(PhotoHubPalette.orange)
                    Text("Estimated Size")
                        .font(.caption2)
                        .foregroundColor(PhotoHubPalette.muted)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(12)
            .background(PhotoHubPalette.canvas, in: RoundedRectangle(cornerRadius: 12, style: .continuous))

            let bd = coordinator.preFlight.breakdown
            if bd.foundOnPhone > 0 {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Library Breakdown")
                        .font(.caption.weight(.bold))
                        .foregroundColor(PhotoHubPalette.muted)
                    preFlightBreakdownRow("Found on iPhone", "\(bd.foundOnPhone)", PhotoHubPalette.ink)
                    preFlightBreakdownRow("Safely Backed Up", "\(bd.safelyBackedUp)", PhotoHubPalette.mint)
                    if bd.finishingOrWaiting > 0 {
                        preFlightBreakdownRow("Finishing Backup / Waiting", "\(bd.finishingOrWaiting)", PhotoHubPalette.orange)
                    }
                    if bd.matchedDuplicates > 0 {
                        preFlightBreakdownRow("Matched Existing Copy (Duplicates)", "\(bd.matchedDuplicates)", PhotoHubPalette.muted)
                    }
                    if bd.skippedCount > 0 || bd.isLimitedAccess {
                        preFlightBreakdownRow(
                            "Skipped",
                            bd.skippedSummary ?? "\(bd.skippedCount)",
                            PhotoHubPalette.warmAmber
                        )
                    }
                    if bd.failedCount > 0 {
                        preFlightBreakdownRow("Needs Retry", "\(bd.failedCount)", PhotoHubPalette.rose)
                    }

                    Button {
                        runCloudReverifyFromNightSheet()
                    } label: {
                        HStack(spacing: 6) {
                            if isReverifyingCloud {
                                ProgressView().scaleEffect(0.75)
                            } else {
                                Image(systemName: "checkmark.icloud")
                            }
                            Text(isReverifyingCloud ? "Re-verifying Against Cloud…" : "Re-verify Against Cloud")
                                .font(.caption.weight(.semibold))
                        }
                        .foregroundColor(PhotoHubPalette.orange)
                    }
                    .disabled(isReverifyingCloud || coordinator.isScanningPreFlight || !settings.isSignedIn)
                    .padding(.top, 2)

                    if let msg = reverifyFeedback, !msg.isEmpty {
                        Text(msg)
                            .font(.caption2)
                            .foregroundColor(PhotoHubPalette.muted)
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(PhotoHubPalette.canvas, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            }

            VStack(alignment: .leading, spacing: 6) {
                Text("Max Temp Space")
                    .font(.subheadline.weight(.semibold))
                    .foregroundColor(PhotoHubPalette.ink)
                Picker("Max Temp Space", selection: $windowLimitMB) {
                    Text("500 MB").tag(500)
                    Text("750 MB").tag(750)
                    Text("1 GB").tag(1024)
                }
                .pickerStyle(.segmented)
                Text("Not a daily limit — clears automatically as each upload finishes.")
                    .font(.caption2)
                    .foregroundColor(PhotoHubPalette.muted)
            }

            Divider()

            Toggle(isOn: $wifiOnly) {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text("Wi-Fi Only")
                            .font(.subheadline.weight(.medium))
                        statusPill(
                            ok: coordinator.isOnWifi,
                            okText: "Wi-Fi On",
                            warnText: "No Wi-Fi"
                        )
                    }
                    Text("Won't use mobile data")
                        .font(.caption2)
                        .foregroundColor(PhotoHubPalette.muted)
                }
            }
            .tint(PhotoHubPalette.orange)

            Toggle(isOn: $requireCharging) {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text("Only While Plugged In")
                            .font(.subheadline.weight(.medium))
                        statusPill(
                            ok: coordinator.isChargingOrFull,
                            okText: "Plugged In",
                            warnText: "Unplugged"
                        )
                    }
                    Text("Turning on helps big backups finish reliably.")
                        .font(.caption2)
                        .foregroundColor(PhotoHubPalette.muted)
                }
            }
            .tint(PhotoHubPalette.orange)

            Toggle(isOn: $batterySaverDiscretionary) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Battery-Saver Pacing")
                        .font(.subheadline.weight(.medium))
                    Text("Paces uploads for lower heat instead of running at top speed.")
                        .font(.caption2)
                        .foregroundColor(PhotoHubPalette.muted)
                }
            }
            .tint(PhotoHubPalette.orange)

            Divider()

            HStack(alignment: .top, spacing: 8) {
                Image(systemName: "lightbulb.fill")
                    .font(.caption)
                    .foregroundColor(PhotoHubPalette.warmAmber)
                    .padding(.top, 2)
                Text("Keep iPhone plugged in, connected to Wi-Fi, Low Power Mode OFF, Background App Refresh ON (Settings → General), and don't force-close the app.")
                    .font(.caption)
                    .foregroundColor(PhotoHubPalette.muted)
            }
        }
        .padding(16)
        .background(PhotoHubPalette.card, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .stroke(PhotoHubPalette.cardBorder, lineWidth: 1)
        )
    }

    private func preFlightBreakdownRow(_ label: String, _ value: String, _ color: Color) -> some View {
        HStack {
            Text(label)
                .font(.caption)
                .foregroundColor(PhotoHubPalette.muted)
            Spacer()
            Text(value)
                .font(.caption.weight(.bold).monospacedDigit())
                .foregroundColor(color)
        }
    }

    private func runCloudReverifyFromNightSheet() {
        guard !isReverifyingCloud, settings.isSignedIn, settings.normalizedBaseURL != nil else { return }
        isReverifyingCloud = true
        reverifyFeedback = nil
        let apiClient = PhotoHubAPIClient(settings: settings)
        let tracker = LocalProxyTracker.shared
        Task.detached(priority: .userInitiated) {
            let mappings = tracker.allBackedUpAndRestoredAssetMappings()
            guard !mappings.isEmpty else {
                await MainActor.run {
                    isReverifyingCloud = false
                    reverifyFeedback = "No tracked backups to re-verify yet."
                    coordinator.triggerPreFlightRefresh(settings: settings)
                }
                return
            }
            let uniqueHashes = Array(Set(mappings.map { $0.serverHash }))
            var results: [String: CheckResponse] = [:]
            do {
                var idx = 0
                while idx < uniqueHashes.count {
                    let end = min(uniqueHashes.count, idx + 100)
                    let batch = Array(uniqueHashes[idx..<end])
                    let res = try await apiClient.checkHashesBatch(batch)
                    for (k, v) in res { results[k.lowercased()] = v }
                    idx = end
                }
            } catch {
                let friendly = PlainLanguageErrorMapper.format(error.localizedDescription).title
                await MainActor.run {
                    isReverifyingCloud = false
                    reverifyFeedback = friendly
                }
                return
            }
            let missingIds = mappings.compactMap { row -> String? in
                guard let resp = results[row.serverHash] else { return row.assetId }
                return (!resp.exists || resp.inTrash == true) ? row.assetId : nil
            }
            if !missingIds.isEmpty {
                tracker.clearStaleBackupMarks(assetIds: missingIds)
            }
            await MainActor.run {
                isReverifyingCloud = false
                reverifyFeedback = missingIds.isEmpty
                    ? "All \(mappings.count) tracked items confirmed in Cloud."
                    : "Found \(missingIds.count) item\(missingIds.count == 1 ? "" : "s") missing from Cloud — added back to queue."
                coordinator.triggerPreFlightRefresh(settings: settings)
            }
        }
    }

    private func statusPill(ok: Bool, okText: String, warnText: String) -> some View {
        Text(ok ? okText : warnText)
            .font(.caption2.weight(.bold))
            .foregroundColor(ok ? PhotoHubPalette.mint : PhotoHubPalette.warmAmber)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background((ok ? PhotoHubPalette.mint : PhotoHubPalette.warmAmber).opacity(0.14), in: Capsule())
    }

    private var startButtonSection: some View {
        Button {
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            let scope = NightBackupScope(
                wifiOnly: wifiOnly,
                requireCharging: requireCharging,
                windowLimitMB: windowLimitMB,
                batterySaverDiscretionary: batterySaverDiscretionary
            )
            coordinator.triggerStart(settings: settings, scope: scope)
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "moon.stars.fill")
                    .font(.headline)
                Text("Start Overnight Backup")
                    .font(.headline.weight(.heavy))
            }
            .frame(maxWidth: .infinity)
            .frame(height: 26)
        }
        .buttonStyle(PhotoHubPrimaryButtonStyle())
        .disabled(coordinator.isScanningPreFlight || coordinator.preFlight.unbackedCount == 0 || !settings.isSignedIn)
    }

    // MARK: - Live Progress Card

    private var liveProgressCard: some View {
        let total = max(1, cp.totalCandidates)
        let done = min(total, cp.processedCount)
        let progress = min(1.0, max(0.0, Double(done) / Double(total)))
        let capBytes = cp.targetScope.windowLimitBytes
        let stagedUsed = max(cp.currentStagedBytes, coordinator.currentStagingDiskBytes)

        return VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("\(done) / \(total) items")
                    .font(.title3.weight(.heavy).monospacedDigit())
                    .foregroundColor(PhotoHubPalette.ink)
                Spacer()
                Text("\(formatBytes(cp.bytesUploaded)) uploaded")
                    .font(.subheadline.weight(.bold).monospacedDigit())
                    .foregroundColor(PhotoHubPalette.orange)
            }

            ProgressView(value: progress, total: 1.0)
                .tint(cp.pauseReason == nil ? PhotoHubPalette.orange : PhotoHubPalette.warmAmber)

            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Temp Space Used")
                        .font(.caption.weight(.semibold))
                        .foregroundColor(PhotoHubPalette.muted)
                    Text("\(formatBytes(stagedUsed)) of \(capLabel(cp.targetScope.clampedWindowLimitMB))")
                        .font(.subheadline.weight(.bold).monospacedDigit())
                        .foregroundColor(stagedUsed > capBytes ? PhotoHubPalette.warmAmber : PhotoHubPalette.ink)
                    Text("Clears as files finish")
                        .font(.caption2)
                        .foregroundColor(PhotoHubPalette.muted)
                }
                Spacer()
                VStack(alignment: .trailing, spacing: 2) {
                    Text("Queue")
                        .font(.caption.weight(.semibold))
                        .foregroundColor(PhotoHubPalette.muted)
                    Text("\(cp.stagedEntries.count) uploading · \(cp.pendingAssetIDs.count) waiting")
                        .font(.caption.weight(.bold).monospacedDigit())
                        .foregroundColor(PhotoHubPalette.ink)
                }
            }
            .padding(12)
            .background(PhotoHubPalette.canvas, in: RoundedRectangle(cornerRadius: 12, style: .continuous))

            if let pause = cp.pauseReason {
                VStack(alignment: .leading, spacing: 4) {
                    Label(pause.displayTitle, systemImage: "pause.circle.fill")
                        .font(.caption.weight(.bold))
                        .foregroundColor(PhotoHubPalette.warmAmber)
                    Text(pause.detailMessage)
                        .font(.caption2)
                        .foregroundColor(PhotoHubPalette.muted)
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(PhotoHubPalette.warmAmber.opacity(0.12), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            }

            if let err = cp.lastErrorMessage, !err.isEmpty {
                let mapped = PlainLanguageErrorMapper.format(err)
                VStack(alignment: .leading, spacing: 6) {
                    if cp.pauseReason == nil {
                        Text(mapped.title)
                            .font(.caption.weight(.semibold))
                            .foregroundColor(PhotoHubPalette.rose)
                        if let helper = mapped.helper {
                            Text(helper)
                                .font(.caption2)
                                .foregroundColor(PhotoHubPalette.muted)
                        }
                    }
                    TechnicalDetailsSection(details: mapped.technicalDetails ?? err)
                }
            }
        }
        .padding(16)
        .background(PhotoHubPalette.card, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .stroke(PhotoHubPalette.cardBorder, lineWidth: 1)
        )
    }

    private var activeControlsSection: some View {
        VStack(spacing: 10) {
            if cp.pauseReason != nil {
                Button {
                    coordinator.triggerResume(settings: settings)
                } label: {
                    Label("Resume Overnight Backup", systemImage: "play.fill")
                        .font(.subheadline.weight(.bold))
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(PhotoHubPrimaryButtonStyle())
            } else {
                Button {
                    coordinator.triggerPause()
                } label: {
                    Label("Pause", systemImage: "pause.fill")
                        .font(.subheadline.weight(.bold))
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(PhotoHubSoftButtonStyle())
            }

            Button {
                showCancelConfirm = true
            } label: {
                VStack(spacing: 2) {
                    Text("Stop & Clear Temp Files")
                        .font(.subheadline.weight(.semibold))
                        .foregroundColor(PhotoHubPalette.rose)
                    Text("Stops waiting uploads. Your Photos stay safe.")
                        .font(.caption2)
                        .foregroundColor(PhotoHubPalette.muted)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 10)
                .background(PhotoHubPalette.rose.opacity(0.11), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            }
            .buttonStyle(.plain)
        }
    }

    // MARK: - Morning Summary Card

    private var morningSummaryCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Label("Last Overnight Backup Summary", systemImage: "sunrise.fill")
                    .font(.subheadline.weight(.bold))
                    .foregroundColor(PhotoHubPalette.ink)
                Spacer()
                if let finished = cp.sessionFinishedAt {
                    Text(finished, style: .time)
                        .font(.caption2.monospacedDigit())
                        .foregroundColor(PhotoHubPalette.muted)
                }
            }

            VStack(spacing: 8) {
                summaryRow(label: "Uploaded", value: "\(cp.completedCount) (\(formatBytes(cp.bytesUploaded)))", color: PhotoHubPalette.mint)
                summaryRow(label: "Already on Server", value: "\(cp.skippedDuplicateCount)", color: PhotoHubPalette.ink)
                summaryRow(label: "Needs Retry", value: "\(cp.failedCount)", color: cp.failedCount > 0 ? PhotoHubPalette.rose : PhotoHubPalette.muted)
                summaryRow(label: "Temp Space Left on Phone", value: formatBytes(coordinator.currentStagingDiskBytes), color: coordinator.currentStagingDiskBytes == 0 ? PhotoHubPalette.mint : PhotoHubPalette.orange)
            }
            .padding(12)
            .background(PhotoHubPalette.canvas, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
        .padding(16)
        .background(PhotoHubPalette.card, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .stroke(PhotoHubPalette.mint.opacity(0.35), lineWidth: 1)
        )
    }

    private func summaryRow(label: String, value: String, color: Color) -> some View {
        HStack {
            Text(label)
                .font(.caption.weight(.medium))
                .foregroundColor(PhotoHubPalette.muted)
            Spacer()
            Text(value)
                .font(.caption.weight(.bold).monospacedDigit())
                .foregroundColor(color)
        }
    }
}
