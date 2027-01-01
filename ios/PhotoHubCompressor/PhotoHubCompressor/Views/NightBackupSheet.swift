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
            .navigationTitle("Night Backup")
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
            .alert("Cancel Night Backup?", isPresented: $showCancelConfirm) {
                Button("Cancel & Clean Staging", role: .destructive) {
                    coordinator.triggerCancelAndCleanStaging()
                }
                Button("Keep Running", role: .cancel) {}
            } message: {
                Text("Stops queued overnight uploads and deletes staged copies from the app's staging folder. Already uploaded items stay safe on your server and your Apple Photos library is untouched.")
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
                    Text(cp.isActive ? "Night Backup Running" : "Overnight Rolling Backup")
                        .font(.headline.weight(.bold))
                        .foregroundColor(PhotoHubPalette.ink)
                    Text("Uploads originals in a bounded rolling window without bloating phone storage.")
                        .font(.caption)
                        .foregroundColor(PhotoHubPalette.muted)
                }
            }

            if cp.isActive || coordinator.activeEngine != .idle {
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

                let diagNote = coordinator.activeEngine.fallbackReason ?? coordinator.schedulerDiagnosticNote
                if let diagNote, !diagNote.isEmpty {
                    let res = coordinator.taskIdResolution
                    let plistList = res.permittedIdentifiers.isEmpty
                        ? "(none)"
                        : res.permittedIdentifiers.joined(separator: ", ")
                    VStack(alignment: .leading, spacing: 4) {
                        Text(diagNote)
                            .font(.caption2)
                            .foregroundColor(PhotoHubPalette.muted)
                        Text("Bundle ID: \(res.bundleIdentifier)")
                            .font(.caption2.monospaced())
                            .foregroundColor(PhotoHubPalette.muted)
                        Text("Info.plist BGTask IDs: \(plistList)")
                            .font(.caption2.monospaced())
                            .foregroundColor(PhotoHubPalette.muted)
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(PhotoHubPalette.canvas, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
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

            VStack(alignment: .leading, spacing: 6) {
                Text("Rolling Staging Cap")
                    .font(.subheadline.weight(.semibold))
                    .foregroundColor(PhotoHubPalette.ink)
                Picker("Rolling Staging Cap", selection: $windowLimitMB) {
                    Text("500 MB").tag(500)
                    Text("750 MB").tag(750)
                    Text("1 GB").tag(1024)
                }
                .pickerStyle(.segmented)
                Text("Only up to \(capLabel(windowLimitMB)) is staged at once; files delete immediately after each upload confirms.")
                    .font(.caption2)
                    .foregroundColor(PhotoHubPalette.muted)
            }

            Divider()

            Toggle(isOn: $wifiOnly) {
                HStack(spacing: 6) {
                    Text("Wi-Fi Only")
                        .font(.subheadline.weight(.medium))
                    statusPill(
                        ok: coordinator.isOnWifi,
                        okText: "Wi-Fi On",
                        warnText: "No Wi-Fi"
                    )
                }
            }
            .tint(PhotoHubPalette.orange)

            Toggle(isOn: $requireCharging) {
                HStack(spacing: 6) {
                    Text("Require Charging")
                        .font(.subheadline.weight(.medium))
                    statusPill(
                        ok: coordinator.isChargingOrFull,
                        okText: "Plugged In",
                        warnText: "Unplugged"
                    )
                }
            }
            .tint(PhotoHubPalette.orange)

            Toggle(isOn: $batterySaverDiscretionary) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Battery-Saver / Wait for Idle")
                        .font(.subheadline.weight(.medium))
                    Text("Paces transfers for lower heat instead of starting at maximum speed.")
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
                Text("Keep iPhone plugged in, connected to Wi-Fi, Low Power Mode OFF, and don't force-close the app.")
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
                Text("Start Night Backup")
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
                    Text("Current Staging Used")
                        .font(.caption.weight(.semibold))
                        .foregroundColor(PhotoHubPalette.muted)
                    Text("\(formatBytes(stagedUsed)) / \(capLabel(cp.targetScope.clampedWindowLimitMB))")
                        .font(.subheadline.weight(.bold).monospacedDigit())
                        .foregroundColor(stagedUsed > capBytes ? PhotoHubPalette.warmAmber : PhotoHubPalette.ink)
                }
                Spacer()
                VStack(alignment: .trailing, spacing: 2) {
                    Text("Active Files")
                        .font(.caption.weight(.semibold))
                        .foregroundColor(PhotoHubPalette.muted)
                    Text("\(cp.stagedEntries.count) staged · \(cp.pendingAssetIDs.count) queued")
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
                Text(err)
                    .font(.caption2)
                    .foregroundColor(PhotoHubPalette.rose)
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
                    Label("Resume Night Backup", systemImage: "play.fill")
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
                Text("Cancel & Clean Staging")
                    .font(.subheadline.weight(.semibold))
                    .foregroundColor(PhotoHubPalette.rose)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 11)
                    .background(PhotoHubPalette.rose.opacity(0.11), in: Capsule())
            }
            .buttonStyle(.plain)
        }
    }

    // MARK: - Morning Summary Card

    private var morningSummaryCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Label("Last Night Backup Summary", systemImage: "sunrise.fill")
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
                summaryRow(label: "Failed / Retrying", value: "\(cp.failedCount)", color: cp.failedCount > 0 ? PhotoHubPalette.rose : PhotoHubPalette.muted)
                summaryRow(label: "Staging Left on Phone", value: formatBytes(coordinator.currentStagingDiskBytes), color: coordinator.currentStagingDiskBytes == 0 ? PhotoHubPalette.mint : PhotoHubPalette.orange)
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
