import Photos
import SwiftUI
import UIKit

struct LibraryView: View {
    @ObservedObject var viewModel: CompressorViewModel
    @ObservedObject private var settings: AppSettings
    @ObservedObject private var bgManager: BackgroundBackupManager
    @ObservedObject private var nightCoordinator: NightBackupCoordinator
    @AppStorage("keepLocalProxyInPhotos") private var keepLocalProxyInPhotos: Bool = true
    @AppStorage("backupStorageMode") private var backupStorageModeRaw: String = BackupStorageMode.optimizeStorage.rawValue
    @State private var showingMoreToolsSheet: Bool = false
    @State private var showingNightBackupSheet: Bool = false
    @State private var showingManualPickerSheet: Bool = false
    @State private var showingProxyDetectorPicker: Bool = false
    @State private var showingCleanupPreviewSheet: Bool = false
    @State private var showingDuplicateCleanerSheet: Bool = false
    @State private var reconciledLocalSavedBytes: Int64 = LocalProxyTracker.shared.reconciledSpaceSavedBytes

    private var isBackupOnlyMode: Bool {
        (BackupStorageMode(rawValue: backupStorageModeRaw) ?? .optimizeStorage) == .backupOnly
    }

    init(viewModel: CompressorViewModel) {
        self.viewModel = viewModel
        self._settings = ObservedObject(wrappedValue: viewModel.settings)
        self._bgManager = ObservedObject(wrappedValue: BackgroundBackupManager.shared)
        self._nightCoordinator = ObservedObject(wrappedValue: NightBackupCoordinator.shared)
    }

    private var activeBgCount: Int {
        max(viewModel.backgroundActiveCount, bgManager.activeBackgroundUploadCount)
    }

    private var pendingCount: Int {
        viewModel.candidates.filter { !$0.state.isFinished }.count
    }

    private var isDenied: Bool {
        viewModel.permissionStatus == .denied || viewModel.permissionStatus == .restricted
    }

    private var isBusy: Bool {
        viewModel.isProcessing || activeBgCount > 0 || viewModel.isScanning
    }

    private var isAutoOn: Bool {
        settings.nightlyAutoBackupEnabled
    }

    private var isCaughtUp: Bool {
        isAutoOn && !isBusy && pendingCount == 0 && !isDenied
    }

    private var heroMood: MascotMood {
        if isDenied {
            return .alert
        }
        if isBusy {
            return .uploading
        }
        if isCaughtUp || !bgManager.stagedItems.isEmpty || viewModel.totalSavedBytes > 0 {
            return .celebrate
        }
        return .happy
    }

    private var heroTitle: String {
        if isDenied { return "Photos Access Needed" }
        if viewModel.isProcessing { return "Backing Up Photos" }
        if activeBgCount > 0 { return "Backing Up in Background" }
        if viewModel.isScanning { return "Checking Library…" }
        if pendingCount > 0 {
            return "\(pendingCount) \(pendingCount == 1 ? "Item" : "Items") Waiting"
        }
        if isAutoOn { return "All Photos Backed Up" }
        return "Auto Backup Paused"
    }

    private var heroSubtitle: String {
        if isDenied {
            return "Allow Photos access so Sunny can keep your memories safe."
        }
        if viewModel.isProcessing {
            return "Backing up \(viewModel.completedCount) of \(max(1, viewModel.totalToProcess)) · tap below to pause."
        }
        if activeBgCount > 0 {
            return "Uploading \(activeBgCount) \(activeBgCount == 1 ? "item" : "items") quietly in the background."
        }
        if viewModel.isScanning {
            return "Looking for new photos and videos to protect."
        }
        if pendingCount > 0 {
            return "Tap Auto Backup to protect them automatically."
        }
        if isAutoOn {
            return "New photos and videos back up automatically."
        }
        return "Turn on Auto Backup to keep your library safe."
    }

    var body: some View {
        AdaptiveNavigationStack {
            ZStack {
                PhotoHubPalette.canvas.ignoresSafeArea()

                VStack(spacing: 0) {
                    Spacer()

                    // 1. Calm Hero Area (Sunny Mascot + Crisp 1-Line Title & Subtitle)
                    VStack(spacing: 12) {
                        SunnyMascotView(mood: heroMood, size: 138)

                        Text(heroTitle)
                            .font(.system(size: 25, weight: .heavy, design: .rounded))
                            .foregroundColor(PhotoHubPalette.ink)
                            .multilineTextAlignment(.center)

                        Text(heroSubtitle)
                            .font(.subheadline)
                            .foregroundColor(PhotoHubPalette.muted)
                            .multilineTextAlignment(.center)
                            .frame(maxWidth: 300)
                    }
                    .padding(.bottom, 24)

                    // 2. Compact Read-Only Status Summary Card (2–3 calm metrics + live progress only while running)
                    statusSummaryCard

                    // 2b. Compact Night Backup Entry Card (rolling overnight upload mode)
                    nightBackupCard
                        .padding(.top, 12)

                    Spacer(minLength: 20)

                    // 3. Single Primary Action Button ("Auto Backup") anchored in the thumb zone
                    primaryAutoBackupButton
                        .padding(.bottom, 14)
                }
                .padding(.horizontal, 24)
                .padding(.vertical, 12)
                .animation(.spring(response: 0.35, dampingFraction: 0.82), value: viewModel.isProcessing)
                .animation(.spring(response: 0.35, dampingFraction: 0.82), value: isCaughtUp)
            }
            .overlay {
                if viewModel.isInspectingGalleryPicks {
                    ZStack {
                        Color.black.opacity(0.40).ignoresSafeArea()
                        VStack(spacing: 12) {
                            SunnyMascotView(mood: .uploading, size: 74)
                            Text("Checking…")
                                .font(.subheadline.weight(.bold))
                                .foregroundColor(PhotoHubPalette.ink)
                        }
                        .padding(24)
                        .background(PhotoHubPalette.card, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
                        .shadow(color: PhotoHubPalette.orange.opacity(0.22), radius: 18, y: 8)
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .navigationTitle("Backup")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarTrailing) {
                    Button {
                        showingMoreToolsSheet = true
                    } label: {
                        Image(systemName: "ellipsis.circle")
                            .font(.title3)
                    }
                    .accessibilityLabel("More Tools")
                }
            }
            .sheet(isPresented: $showingMoreToolsSheet) {
                moreToolsSheet
            }
            .sheet(isPresented: $showingNightBackupSheet) {
                NightBackupSheet(settings: settings)
            }
            .sheet(isPresented: $showingManualPickerSheet) {
                manualPickerSheet
            }
            .sheet(isPresented: $showingCleanupPreviewSheet) {
                CleanupPreviewSheet(
                    stagedItems: bgManager.stagedItems,
                    totalSavedBytes: bgManager.stagedSavedBytes,
                    onConfirmDelete: {
                        showingCleanupPreviewSheet = false
                        viewModel.triggerStagedOvernightCleanupPrompt()
                    },
                    onCancel: {
                        showingCleanupPreviewSheet = false
                    }
                )
            }
            .sheet(isPresented: $showingDuplicateCleanerSheet) {
                DuplicateCleanerSheet(
                    onDuplicatesRemoved: { count, freedBytes in
                        let freedStr = ByteCountFormatter.string(fromByteCount: freedBytes, countStyle: .file)
                        viewModel.recentlyDeletedNoticeCount += count
                        viewModel.recentlyDeletedNoticeBytes += freedBytes
                        viewModel.statusBanner = "Removed \(count) duplicate photo(s) (~\(freedStr) freed)."
                        viewModel.scanLibrary()
                    },
                    onClose: {
                        showingDuplicateCleanerSheet = false
                    }
                )
            }
            .sheet(isPresented: $showingProxyDetectorPicker) {
                MultiPhotoPickerSheet(
                    selectionLimit: 25,
                    onPickBatch: { picked in
                        showingProxyDetectorPicker = false
                        viewModel.inspectPickedGalleryItems(picked)
                    },
                    onCancel: {
                        showingProxyDetectorPicker = false
                    }
                )
            }
            .sheet(isPresented: Binding(
                get: { viewModel.galleryInspectionItems != nil },
                set: { if !$0 { viewModel.dismissGalleryInspection() } }
            )) {
                GalleryProxyInspectionSheet(
                    items: viewModel.galleryInspectionItems ?? [],
                    busyItemId: viewModel.inspectionBusyId,
                    actionMessage: viewModel.inspectorActionMessage,
                    shareSheetItem: $viewModel.inspectorShareItem,
                    onRestore: { item in
                        viewModel.restoreOriginalFromDetectedProxy(
                            itemId: item.id,
                            rawMasterHash: item.masterHash,
                            originalFilename: item.originalName,
                            isVideo: item.isVideo
                        )
                    },
                    onShareOriginal: { item in
                        viewModel.shareOriginalFromDetectedProxy(
                            itemId: item.id,
                            rawMasterHash: item.masterHash,
                            originalFilename: item.originalName,
                            isVideo: item.isVideo
                        )
                    },
                    onClose: {
                        viewModel.dismissGalleryInspection()
                    }
                )
            }
            .alert(
                "Delete Original",
                isPresented: Binding(
                    get: { viewModel.deleteErrorAlertMessage != nil },
                    set: { if !$0 { viewModel.deleteErrorAlertMessage = nil } }
                )
            ) {
                if !viewModel.pendingDeleteAssets.isEmpty {
                    Button("Retry") {
                        viewModel.deleteErrorAlertMessage = nil
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                            viewModel.retryPendingDeleteAlert()
                        }
                    }
                }
                Button("Settings") {
                    viewModel.dismissPendingDeleteAfterError()
                    if let url = URL(string: UIApplication.openSettingsURLString) {
                        UIApplication.shared.open(url)
                    }
                }
                Button("OK", role: .cancel) {
                    viewModel.dismissPendingDeleteAfterError()
                }
            } message: {
                Text(viewModel.deleteErrorAlertMessage ?? "")
            }
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
                viewModel.onAppBecameActive()
                viewModel.syncBackgroundStateToCandidates()
                refreshAuthoritativeServerStorage()
            }
            .onReceive(NotificationCenter.default.publisher(for: .photoHubUploadCoordinatorDidChange)) { _ in
                viewModel.syncBackgroundStateToCandidates()
            }
            .onReceive(NotificationCenter.default.publisher(for: .photoHubSpaceSavedDidChange)) { _ in
                reconciledLocalSavedBytes = LocalProxyTracker.shared.reconciledSpaceSavedBytes
            }
            .onAppear {
                bgManager.pruneMissingAssetsFromStaged()
                refreshAuthoritativeServerStorage()
                if viewModel.candidates.isEmpty {
                    viewModel.scanAndAutoCompressIfEnabled()
                }
            }
        }
    }

    private func refreshAuthoritativeServerStorage() {
        guard settings.isSignedIn, settings.normalizedBaseURL != nil else { return }
        Task {
            if let info = try? await PhotoHubAPIClient(settings: settings).whoami() {
                await MainActor.run {
                    settings.applyServerCapabilities(storage: info.storage, s3Enabled: info.s3Enabled)
                }
            }
        }
    }

    private var statusSummaryCard: some View {
        let backedUpCountText = settings.serverStorage?.itemCount.map { "\($0)" } ?? "—"
        let rememberedServerSaved = settings.effectiveSpaceSavedBytes
        let totalSaved: Int64 = {
            if let authoritative = settings.serverStorage?.authoritativeSpaceSavedBytes {
                return max(0, authoritative)
            }
            if rememberedServerSaved > 0 {
                return rememberedServerSaved
            }
            return SpaceSavedCalculator.resolveDisplaySavedBytes(
                reconciledLocalBytes: reconciledLocalSavedBytes,
                serverEstimatedSavedBytes: nil,
                stagedSavedBytes: bgManager.stagedSavedBytes
            )
        }()
        let savedText = totalSaved > 0
            ? ByteCountFormatter.string(fromByteCount: totalSaved, countStyle: .file)
            : "0 B"
        let statusText: String = {
            if viewModel.isProcessing || activeBgCount > 0 { return "Syncing" }
            if pendingCount > 0 { return "\(pendingCount) Left" }
            return isAutoOn ? "Auto On" : "Paused"
        }()
        let statusColor: Color = {
            if viewModel.isProcessing || activeBgCount > 0 { return PhotoHubPalette.orange }
            if isCaughtUp { return PhotoHubPalette.mint }
            return PhotoHubPalette.ink
        }()

        return VStack(spacing: 14) {
            HStack(spacing: 8) {
                metricColumn(value: backedUpCountText, label: "Backed Up", color: PhotoHubPalette.ink)
                metricColumn(
                    value: savedText,
                    label: "Space Saved",
                    color: totalSaved > 0 ? PhotoHubPalette.mint : PhotoHubPalette.ink
                )
                metricColumn(value: statusText, label: "Status", color: statusColor)
            }

            if viewModel.isProcessing {
                ProgressView(value: min(1.0, max(0.0, viewModel.overallProgressFraction)), total: 1.0)
                    .tint(PhotoHubPalette.orange)
            } else if activeBgCount > 0 && bgManager.liveBackgroundProgress > 0 {
                ProgressView(value: min(1.0, max(0.0, bgManager.liveBackgroundProgress)), total: 1.0)
                    .tint(PhotoHubPalette.orange)
            } else if activeBgCount > 0 || viewModel.isScanning {
                ProgressView()
                    .tint(PhotoHubPalette.orange)
            }
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 16)
        .frame(maxWidth: .infinity)
        .background(PhotoHubPalette.card, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 22, style: .continuous)
                .stroke(PhotoHubPalette.cardBorder, lineWidth: 1)
        )
    }

    private var nightBackupCard: some View {
        let cp = nightCoordinator.checkpoint
        let subtitle: String = {
            if cp.isActive {
                let done = min(max(1, cp.totalCandidates), cp.processedCount)
                let stagedStr = ByteCountFormatter.string(
                    fromByteCount: max(cp.currentStagedBytes, nightCoordinator.currentStagingDiskBytes),
                    countStyle: .file
                )
                if let pause = cp.pauseReason {
                    return "\(pause.displayTitle) · \(done)/\(max(1, cp.totalCandidates))"
                }
                return "\(done)/\(max(1, cp.totalCandidates)) · Temp space \(stagedStr)"
            }
            if cp.sessionFinishedAt != nil && cp.totalCandidates > 0 {
                return "Last run: \(cp.completedCount) uploaded · 0 B temp space"
            }
            return "Back up large batches while you sleep · max \(settings.nightBackupWindowLimitMB >= 1024 ? "1 GB" : "\(settings.nightBackupWindowLimitMB) MB") temp"
        }()

        return Button {
            showingNightBackupSheet = true
        } label: {
            HStack(spacing: 12) {
                Image(systemName: cp.isActive ? "moon.stars.fill" : "moon.zzz.fill")
                    .font(.title3.weight(.bold))
                    .foregroundColor(PhotoHubPalette.orange)
                    .frame(width: 38, height: 38)
                    .background(PhotoHubPalette.orange.opacity(0.13), in: RoundedRectangle(cornerRadius: 11, style: .continuous))

                VStack(alignment: .leading, spacing: 2) {
                    Text(cp.isActive ? "Overnight Backup Running" : "Overnight Backup")
                        .font(.subheadline.weight(.bold))
                        .foregroundColor(PhotoHubPalette.ink)
                    Text(subtitle)
                        .font(.caption)
                        .foregroundColor(PhotoHubPalette.muted)
                        .lineLimit(1)
                }

                Spacer()

                Image(systemName: "chevron.right")
                    .font(.caption.weight(.bold))
                    .foregroundColor(PhotoHubPalette.muted)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity)
            .background(PhotoHubPalette.card, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .stroke(cp.isActive ? PhotoHubPalette.orange.opacity(0.55) : PhotoHubPalette.cardBorder, lineWidth: 1)
            )
        }
        .buttonStyle(.plain)
    }

    private func reconciliationRow(title: String, value: String, color: Color) -> some View {
        HStack {
            Text(title)
                .font(.subheadline)
                .foregroundColor(PhotoHubPalette.ink)
            Spacer()
            Text(value)
                .font(.subheadline.weight(.bold).monospacedDigit())
                .foregroundColor(color)
        }
    }

    private func metricColumn(value: String, label: String, color: Color) -> some View {
        VStack(spacing: 3) {
            Text(value)
                .font(.headline.weight(.heavy).monospacedDigit())
                .foregroundColor(color)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
            Text(label)
                .font(.caption2.weight(.medium))
                .foregroundColor(PhotoHubPalette.muted)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity)
    }

    @ViewBuilder
    private var primaryAutoBackupButton: some View {
        if isCaughtUp {
            Button {
                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                viewModel.scanAndAutoCompressIfEnabled(forceNow: true)
            } label: {
                HStack(spacing: 10) {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.title3.weight(.bold))
                        .foregroundColor(PhotoHubPalette.mint)
                    Text("Auto Backup On")
                        .font(.headline.weight(.heavy))
                        .foregroundColor(PhotoHubPalette.ink)
                }
                .frame(maxWidth: .infinity)
                .frame(height: 56)
                .background(PhotoHubPalette.mint.opacity(0.15), in: Capsule())
                .overlay(
                    Capsule().stroke(PhotoHubPalette.mint.opacity(0.45), lineWidth: 1.5)
                )
            }
            .buttonStyle(.plain)
        } else {
            let labelText: String = {
                if isDenied { return "Allow Photos Access" }
                if viewModel.isProcessing {
                    return "Backing up \(viewModel.completedCount) / \(max(1, viewModel.totalToProcess))…"
                }
                if viewModel.isScanning { return "Checking Library…" }
                return "Auto Backup"
            }()
            let iconName: String = {
                if isDenied { return "photo.on.rectangle" }
                if viewModel.isProcessing { return "pause.fill" }
                return "bolt.fill"
            }()

            Button {
                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                if isDenied {
                    if let url = URL(string: UIApplication.openSettingsURLString) {
                        UIApplication.shared.open(url)
                    }
                } else if viewModel.isProcessing {
                    viewModel.pauseActiveBackup()
                } else {
                    settings.nightlyAutoBackupEnabled = true
                    bgManager.requestNotificationPermissionAndSchedule(settings: settings)
                    viewModel.scanAndAutoCompressIfEnabled(forceNow: true)
                }
            } label: {
                HStack(spacing: 10) {
                    Image(systemName: iconName)
                        .font(.headline.weight(.bold))
                    Text(labelText)
                        .font(.headline.weight(.heavy))
                }
                .frame(maxWidth: .infinity)
                .frame(height: 26)
            }
            .buttonStyle(PhotoHubPrimaryButtonStyle())
            .disabled(viewModel.isScanning)
        }
    }

    private var moreToolsSheet: some View {
        AdaptiveNavigationStack {
            List {
                Section("Library Tools") {
                    Button {
                        showingMoreToolsSheet = false
                        if viewModel.candidates.isEmpty && !viewModel.isScanning {
                            viewModel.scanLibrary()
                        }
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                            showingManualPickerSheet = true
                        }
                    } label: {
                        Label(
                            pendingCount > 0 ? "Select Photos Manually (\(pendingCount))" : "Select Photos Manually",
                            systemImage: "checklist"
                        )
                    }

                    Button {
                        showingMoreToolsSheet = false
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                            showingDuplicateCleanerSheet = true
                        }
                    } label: {
                        Label("Remove Duplicates", systemImage: "doc.on.doc")
                    }
                    .disabled(viewModel.isProcessing)

                    Button {
                        showingMoreToolsSheet = false
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                            showingProxyDetectorPicker = true
                        }
                    } label: {
                        Label("Check or Restore Small Copy", systemImage: "magnifyingglass")
                    }
                    .disabled(viewModel.isInspectingGalleryPicks || viewModel.isProcessing)

                    if !isBackupOnlyMode && !bgManager.stagedItems.isEmpty && !viewModel.isProcessing {
                        let sizeStr = ByteCountFormatter.string(fromByteCount: bgManager.stagedSavedBytes, countStyle: .file)
                        Button {
                            showingMoreToolsSheet = false
                            DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                                showingCleanupPreviewSheet = true
                            }
                        } label: {
                            Label("Free Space (\(bgManager.stagedItems.count) Ready · ~\(sizeStr))", systemImage: "sparkles")
                                .foregroundColor(PhotoHubPalette.mint)
                        }
                    }

                    if viewModel.recentlyDeletedNoticeCount > 0 {
                        let sizeStr = ByteCountFormatter.string(fromByteCount: viewModel.recentlyDeletedNoticeBytes, countStyle: .file)
                        Button {
                            showingMoreToolsSheet = false
                            if let url = URL(string: "photos-redirect://") {
                                UIApplication.shared.open(url)
                            }
                        } label: {
                            Label("Open Recently Deleted (~\(sizeStr))", systemImage: "trash")
                                .foregroundColor(PhotoHubPalette.orange)
                        }
                    }

                    Button {
                        showingMoreToolsSheet = false
                        viewModel.scanLibrary()
                    } label: {
                        Label("Check New Photos", systemImage: "arrow.clockwise")
                    }
                    .disabled(viewModel.isScanning || viewModel.isProcessing)

                    Button {
                        viewModel.reverifyAgainstCloud()
                    } label: {
                        HStack {
                            Label("Re-verify Against Cloud", systemImage: "checkmark.icloud")
                            if viewModel.isReverifyingCloud {
                                Spacer()
                                ProgressView().scaleEffect(0.8)
                            }
                        }
                    }
                    .disabled(viewModel.isReverifyingCloud || viewModel.isProcessing || !settings.isSignedIn)
                }

                if let breakdown = viewModel.reconciliationBreakdown, breakdown.foundOnPhone > 0 {
                    Section("Backup Summary") {
                        reconciliationRow(title: "Found on iPhone", value: "\(breakdown.foundOnPhone)", color: PhotoHubPalette.ink)
                        reconciliationRow(title: "Safely Backed Up", value: "\(breakdown.safelyBackedUp)", color: PhotoHubPalette.mint)
                        if breakdown.finishingOrWaiting > 0 {
                            reconciliationRow(title: "Finishing Backup / Waiting", value: "\(breakdown.finishingOrWaiting)", color: PhotoHubPalette.orange)
                        }
                        if breakdown.matchedDuplicates > 0 {
                            VStack(alignment: .leading, spacing: 2) {
                                reconciliationRow(title: "Matched Existing Copy (Duplicates)", value: "\(breakdown.matchedDuplicates)", color: PhotoHubPalette.muted)
                                Text("Identical copies on iPhone share one copy in Cloud.")
                                    .font(.caption2)
                                    .foregroundColor(PhotoHubPalette.muted)
                            }
                        }
                        if breakdown.skippedCount > 0 || breakdown.isLimitedAccess {
                            VStack(alignment: .leading, spacing: 2) {
                                reconciliationRow(
                                    title: "Skipped",
                                    value: breakdown.skippedCount > 0 ? "\(breakdown.skippedCount)" : "Limited",
                                    color: PhotoHubPalette.warmAmber
                                )
                                if let reason = breakdown.skippedSummary {
                                    Text(reason)
                                        .font(.caption2)
                                        .foregroundColor(PhotoHubPalette.muted)
                                }
                            }
                        }
                        if breakdown.failedCount > 0 {
                            reconciliationRow(title: "Needs Retry", value: "\(breakdown.failedCount)", color: PhotoHubPalette.rose)
                        }
                        if let msg = viewModel.reverifyStatusMessage, !msg.isEmpty {
                            Text(msg)
                                .font(.caption)
                                .foregroundColor(PhotoHubPalette.orange)
                        }
                    }
                } else if let msg = viewModel.reverifyStatusMessage, !msg.isEmpty {
                    Section("Cloud Check") {
                        Text(msg)
                            .font(.caption)
                            .foregroundColor(PhotoHubPalette.orange)
                    }
                }

                Section("Auto Backup") {
                    Button {
                        showingMoreToolsSheet = false
                        if isAutoOn {
                            settings.nightlyAutoBackupEnabled = false
                            bgManager.scheduleNightlyBackupIfEnabled(settings: settings)
                            if viewModel.isProcessing {
                                viewModel.pauseActiveBackup()
                            }
                        } else {
                            settings.nightlyAutoBackupEnabled = true
                            bgManager.requestNotificationPermissionAndSchedule(settings: settings)
                            viewModel.scanAndAutoCompressIfEnabled(forceNow: true)
                        }
                    } label: {
                        Label(
                            isAutoOn ? "Pause Auto Backup" : "Turn On Auto Backup",
                            systemImage: isAutoOn ? "pause.circle" : "bolt.fill"
                        )
                        .foregroundColor(isAutoOn ? PhotoHubPalette.muted : PhotoHubPalette.orange)
                    }

                    if viewModel.permissionStatus == .limited {
                        Button {
                            showingMoreToolsSheet = false
                            if let url = URL(string: UIApplication.openSettingsURLString) {
                                UIApplication.shared.open(url)
                            }
                        } label: {
                            Label("Allow Full Photos Access", systemImage: "exclamationmark.triangle")
                                .foregroundColor(PhotoHubPalette.warmAmber)
                        }
                    }
                }
            }
            .navigationTitle("More Tools")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarTrailing) {
                    Button("Done") {
                        showingMoreToolsSheet = false
                    }
                }
            }
        }
    }

    private var manualPickerSheet: some View {
        AdaptiveNavigationStack {
            VStack(spacing: 0) {
                if viewModel.candidates.isEmpty {
                    VStack(spacing: 12) {
                        Spacer()
                        SunnyMascotView(mood: viewModel.isScanning ? .uploading : .celebrate, size: 96)
                        Text(viewModel.isScanning ? "Scanning library…" : "Everything is backed up")
                            .font(.headline.weight(.bold))
                            .foregroundColor(PhotoHubPalette.ink)
                        if !isBackupOnlyMode && (viewModel.restoredOriginalsCount > 0 || viewModel.includeRestoredOriginals) {
                            Toggle(isOn: Binding(
                                get: { viewModel.includeRestoredOriginals },
                                set: { newValue in
                                    viewModel.includeRestoredOriginals = newValue
                                    viewModel.scanLibrary()
                                }
                            )) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("Also shrink downloaded originals (\(viewModel.restoredOriginalsCount))")
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundColor(PhotoHubPalette.ink)
                                    Text("Off by default so full-quality copies you downloaded stay untouched")
                                        .font(.caption2)
                                        .foregroundColor(PhotoHubPalette.muted)
                                }
                            }
                            .tint(PhotoHubPalette.orange)
                            .disabled(viewModel.isScanning || viewModel.isProcessing)
                            .padding(.horizontal, 28)
                            .padding(.top, 6)
                        }
                        Spacer()
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(PhotoHubPalette.canvas)
                } else {
                    summaryHeader
                    List {
                        ForEach(viewModel.candidates) { item in
                            PhotoCandidateRow(
                                item: item,
                                onToggleSelect: {
                                    viewModel.toggleSelection(for: item.id)
                                }
                            )
                            .listRowBackground(PhotoHubPalette.card)
                            .onAppear {
                                viewModel.loadThumbnailIfNeeded(for: item.id)
                            }
                        }
                    }
                    .listStyle(.plain)
                }
            }
            .navigationTitle("Select Photos")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarLeading) {
                    Button("Close") {
                        showingManualPickerSheet = false
                    }
                }
                ToolbarItemGroup(placement: .navigationBarTrailing) {
                    Button {
                        viewModel.scanLibrary()
                    } label: {
                        if viewModel.isScanning {
                            ProgressView().tint(PhotoHubPalette.orange)
                        } else {
                            Image(systemName: "arrow.clockwise")
                        }
                    }
                    .disabled(viewModel.isScanning || viewModel.isProcessing)

                    if !viewModel.candidates.isEmpty {
                        Menu {
                            Picker("Sort", selection: Binding(
                                get: { viewModel.sortMode },
                                set: { viewModel.setSortMode($0) }
                            )) {
                                ForEach(CandidateSortMode.allCases) { mode in
                                    Text(mode.displayName).tag(mode)
                                }
                            }
                            if !viewModel.pendingVideoCandidates.isEmpty {
                                Button {
                                    viewModel.selectTopVideos()
                                } label: {
                                    Label("Top Videos", systemImage: "video.fill")
                                }
                            }
                            Button("Select All") { viewModel.selectAllEligible(true) }
                            Button("Clear") { viewModel.selectAllEligible(false) }
                        } label: {
                            Image(systemName: "line.3.horizontal.decrease.circle")
                        }
                        .disabled(viewModel.isProcessing)
                    }
                }
            }
            .safeAreaInset(edge: .bottom) {
                if viewModel.selectedCount > 0 {
                    actionBar
                }
            }
        }
    }

    private var summaryHeader: some View {
        VStack(spacing: 10) {
            HStack(spacing: 8) {
                let estStr = ByteCountFormatter.string(fromByteCount: viewModel.totalEligibleEstimatedBytes, countStyle: .file)
                WarmStatPill(icon: "photo.stack", text: "\(viewModel.candidates.count) · ~\(estStr)", tint: PhotoHubPalette.orange)

                if viewModel.totalSavedBytes > 0 {
                    WarmStatPill(
                        icon: "sparkles",
                        text: ByteCountFormatter.string(fromByteCount: viewModel.totalSavedBytes, countStyle: .file),
                        tint: PhotoHubPalette.mint
                    )
                }

                Spacer()

                if !viewModel.pendingVideoCandidates.isEmpty && !viewModel.isProcessing {
                    let vidStr = ByteCountFormatter.string(fromByteCount: viewModel.pendingVideoEstimatedBytes, countStyle: .file)
                    Button {
                        viewModel.selectTopVideos()
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "video.fill")
                                .font(.caption2)
                            Text(vidStr)
                                .font(.caption2.weight(.bold))
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(PhotoHubPalette.softPeach, in: Capsule())
                        .foregroundColor(PhotoHubPalette.deepOrange)
                    }
                    .buttonStyle(.plain)
                }
            }

            if viewModel.isCheckingServerProxies {
                HStack(spacing: 6) {
                    ProgressView()
                        .controlSize(.mini)
                        .tint(PhotoHubPalette.orange)
                    Text("Checking proxies…")
                        .font(.caption2)
                        .foregroundColor(PhotoHubPalette.muted)
                    Spacer()
                }
            }

            if isBackupOnlyMode {
                HStack(spacing: 8) {
                    Image(systemName: "checkmark.shield.fill")
                        .font(.caption.weight(.bold))
                        .foregroundColor(PhotoHubPalette.mint)
                    Text("Backup Only · Full originals stay untouched on iPhone")
                        .font(.caption.weight(.semibold))
                        .foregroundColor(PhotoHubPalette.ink)
                    Spacer()
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(PhotoHubPalette.mint.opacity(0.12), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            } else {
                VStack(alignment: .leading, spacing: 4) {
                    Text("After backing up, keep:")
                        .font(.caption.weight(.semibold))
                        .foregroundColor(PhotoHubPalette.muted)
                    Picker("After backing up, keep:", selection: $keepLocalProxyInPhotos) {
                        Text("Small copy").tag(true)
                        Text("Cloud only").tag(false)
                    }
                    .pickerStyle(.segmented)
                    Text(keepLocalProxyInPhotos
                         ? "Browse photos offline. Turn off to store in Cloud only."
                         : "Frees maximum phone space. Full quality stays in Cloud.")
                        .font(.caption2)
                        .foregroundColor(PhotoHubPalette.muted)
                }

                if viewModel.restoredOriginalsCount > 0 || viewModel.includeRestoredOriginals {
                    Toggle(isOn: Binding(
                        get: { viewModel.includeRestoredOriginals },
                        set: { newValue in
                            viewModel.includeRestoredOriginals = newValue
                            viewModel.scanLibrary()
                        }
                    )) {
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text("Also shrink downloaded originals")
                                    .font(.caption.weight(.semibold))
                                    .foregroundColor(PhotoHubPalette.ink)
                                if viewModel.restoredOriginalsCount > 0 {
                                    Text("(\(viewModel.restoredOriginalsCount))")
                                        .font(.caption.weight(.bold))
                                        .foregroundColor(PhotoHubPalette.orange)
                                }
                            }
                            Text("Off by default so full-quality copies you downloaded stay untouched")
                                .font(.caption2)
                                .foregroundColor(PhotoHubPalette.muted)
                        }
                    }
                    .tint(PhotoHubPalette.orange)
                    .disabled(viewModel.isScanning || viewModel.isProcessing)
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(PhotoHubPalette.card)
    }

    private var actionBar: some View {
        Button {
            showingManualPickerSheet = false
            viewModel.startProcessingSelectedPhotos()
        } label: {
            HStack(spacing: 8) {
                Image(systemName: (!isBackupOnlyMode && keepLocalProxyInPhotos) ? "sparkles" : "icloud.and.arrow.up.fill")
                Text(
                    isBackupOnlyMode
                    ? "Back Up \(viewModel.selectedCount) (Full Quality)"
                    : (keepLocalProxyInPhotos ? "Back Up & Free Space (\(viewModel.selectedCount))" : "Back Up \(viewModel.selectedCount)")
                )
                .font(.headline.weight(.bold))
            }
            .frame(maxWidth: .infinity)
        }
        .buttonStyle(PhotoHubPrimaryButtonStyle())
        .disabled(viewModel.isProcessing)
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(.ultraThinMaterial)
    }
}

private struct PhotoCandidateRow: View {
    let item: PhotoCandidate
    let onToggleSelect: () -> Void

    private static let dateFormatter: DateFormatter = {
        let df = DateFormatter()
        df.dateStyle = .medium
        df.timeStyle = .none
        return df
    }()

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: item.isSelected ? "checkmark.circle.fill" : "circle")
                .foregroundColor(item.isSelected ? PhotoHubPalette.orange : PhotoHubPalette.muted.opacity(0.55))
                .font(.title3)
                .scaleEffect(item.isSelected ? 1.08 : 1.0)
                .animation(.spring(response: 0.22, dampingFraction: 0.65), value: item.isSelected)
                .opacity(item.state.isFinished ? 0.3 : 1.0)

            ZStack(alignment: .bottomTrailing) {
                if let thumb = item.thumbnail {
                    Image(uiImage: thumb)
                        .resizable()
                        .scaledToFill()
                        .frame(width: 56, height: 56)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                } else {
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(PhotoHubPalette.softPeach)
                        .frame(width: 56, height: 56)
                }

                if item.isVideo {
                    Image(systemName: "video.fill")
                        .font(.system(size: 9, weight: .bold))
                        .foregroundStyle(.white)
                        .padding(4)
                        .background(PhotoHubPalette.orange)
                        .clipShape(Circle())
                        .padding(3)
                }
            }

            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(item.filename)
                        .font(.subheadline.weight(.semibold))
                        .foregroundColor(PhotoHubPalette.ink)
                        .lineLimit(1)
                    Spacer()
                    Text(item.estimatedSizeLabel)
                        .font(.caption.monospacedDigit().weight(.bold))
                        .foregroundColor(item.isVideo ? PhotoHubPalette.orange : PhotoHubPalette.muted)
                        .lineLimit(1)
                }

                Text(subtitleLineText)
                    .font(.caption2)
                    .foregroundColor(PhotoHubPalette.muted)
                    .lineLimit(1)

                if item.state != .pending || item.isBackedUpOnServer {
                    HStack(spacing: 5) {
                        if item.state.isIntegrityVerified || item.isBackedUpOnServer {
                            Image(systemName: "checkmark.seal.fill")
                                .font(.caption2)
                                .foregroundColor(PhotoHubPalette.mint)
                        }
                        Text(statusLineText)
                            .font(.caption2.weight(.bold))
                            .foregroundColor(item.state == .pending && item.isBackedUpOnServer ? PhotoHubPalette.mint : badgeColor(for: item.state))
                            .lineLimit(1)
                    }
                }
            }
        }
        .contentShape(Rectangle())
        .onTapGesture {
            if !item.state.isFinished {
                onToggleSelect()
            }
        }
        .padding(.vertical, 4)
    }

    private var subtitleLineText: String {
        if let date = item.creationDate {
            return "\(item.resolutionLabel) · \(Self.dateFormatter.string(from: date))"
        }
        return item.resolutionLabel
    }

    private var statusLineText: String {
        if item.state == .pending && item.isBackedUpOnServer {
            return "Backed Up"
        }
        return item.state.label
    }

    private func badgeColor(for state: PhotoCompressionState) -> Color {
        switch state {
        case .completed: return PhotoHubPalette.mint
        case .readyToDelete: return PhotoHubPalette.warmAmber
        case .alreadyProxy: return PhotoHubPalette.orange
        case .skipped: return PhotoHubPalette.muted
        case .failed: return PhotoHubPalette.rose
        case .uploading, .uploadingInBackground, .hashing, .verifyingChecksum, .creatingProxy, .replacingInPhotos:
            return PhotoHubPalette.orange
        case .pending: return PhotoHubPalette.muted
        }
    }
}

private struct GalleryProxyInspectionSheet: View {
    let items: [GalleryProxyInspectionItem]
    let busyItemId: String?
    let actionMessage: String?
    @Binding var shareSheetItem: ShareSheetItem?
    let onRestore: (GalleryProxyInspectionItem) -> Void
    let onShareOriginal: (GalleryProxyInspectionItem) -> Void
    let onClose: () -> Void

    private var proxyCount: Int {
        items.filter { $0.kind == .proxy }.count
    }

    var body: some View {
        AdaptiveNavigationStack {
            List {
                if let actionMessage, !actionMessage.isEmpty {
                    Section {
                        HStack(spacing: 8) {
                            Image(systemName: "sparkles")
                                .foregroundColor(PhotoHubPalette.orange)
                            Text(actionMessage)
                                .font(.caption)
                        }
                    }
                }

                Section {
                    ForEach(items) { item in
                        VStack(alignment: .leading, spacing: 8) {
                            HStack(spacing: 12) {
                                PHAssetThumbView(assetId: item.assetId, isVideo: item.isVideo)

                                VStack(alignment: .leading, spacing: 4) {
                                    Text(item.originalName ?? item.displayName)
                                        .font(.subheadline.weight(.semibold))
                                        .lineLimit(1)

                                    verdictBadge(for: item.kind)
                                }
                            }

                            let localStr = ByteCountFormatter.string(fromByteCount: item.localSizeBytes, countStyle: .file)
                            let origStr = item.originalSizeBytes.flatMap { sz in
                                sz > 0 ? " → \(ByteCountFormatter.string(fromByteCount: sz, countStyle: .file))" : nil
                            } ?? ""

                            Text("\(localStr)\(origStr)")
                                .font(.caption.monospacedDigit())
                                .foregroundColor(PhotoHubPalette.muted)

                            if item.kind == .proxy, item.masterHash != nil {
                                HStack(spacing: 10) {
                                    Button {
                                        onShareOriginal(item)
                                    } label: {
                                        Label("Share", systemImage: "square.and.arrow.up")
                                            .font(.caption.weight(.bold))
                                    }
                                    .buttonStyle(PhotoHubSoftButtonStyle())
                                    .disabled(busyItemId != nil)

                                    Button {
                                        onRestore(item)
                                    } label: {
                                        if busyItemId == item.id {
                                            ProgressView()
                                                .tint(.white)
                                        } else {
                                            Label(
                                                item.isProtectedOriginal ? "Restored" : "Restore",
                                                systemImage: "icloud.and.arrow.down"
                                            )
                                            .font(.caption.weight(.bold))
                                        }
                                    }
                                    .buttonStyle(PhotoHubPrimaryButtonStyle())
                                    .disabled(busyItemId != nil)
                                }
                                .padding(.top, 2)
                            }
                        }
                        .padding(.vertical, 4)
                    }
                } header: {
                    Text(proxyCount > 0 ? "\(proxyCount) Small Copy · \(items.count) Checked" : "\(items.count) Full Quality")
                }
            }
            .navigationTitle("Small Copy Check")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarTrailing) {
                    Button("Done") { onClose() }
                        .font(.body.weight(.semibold))
                }
            }
        }
        .sheet(item: $shareSheetItem) { item in
            ShareSheet(activityItems: item.fileURLs) {
                scheduleTempShareCleanup(item.fileURLs)
                shareSheetItem = nil
            }
        }
    }

    @ViewBuilder
    private func verdictBadge(for kind: GalleryMediaKind) -> some View {
        let (title, color): (String, Color) = {
            switch kind {
            case .proxy: return ("SMALL COPY", PhotoHubPalette.orange)
            case .originalBackedUp: return ("FULL QUALITY · BACKED UP", PhotoHubPalette.mint)
            case .originalUnbacked: return ("FULL QUALITY", PhotoHubPalette.muted)
            case .unknown: return ("UNKNOWN", PhotoHubPalette.muted)
            }
        }()
        Text(title)
            .font(.caption2.bold())
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(color.opacity(0.15), in: Capsule())
            .foregroundColor(color)
    }
}

private struct CleanupPreviewSheet: View {
    let stagedItems: [StagedCleanupItem]
    let totalSavedBytes: Int64
    let onConfirmDelete: () -> Void
    let onCancel: () -> Void

    private let columns = [
        GridItem(.flexible(), spacing: 8),
        GridItem(.flexible(), spacing: 8),
        GridItem(.flexible(), spacing: 8),
    ]

    var body: some View {
        let sizeStr = ByteCountFormatter.string(fromByteCount: max(0, totalSavedBytes), countStyle: .file)
        AdaptiveNavigationStack {
            VStack(spacing: 0) {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 10) {
                        Image(systemName: "checkmark.seal.fill")
                            .font(.title2)
                            .foregroundColor(PhotoHubPalette.mint)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Confirm Photos to Remove")
                                .font(.headline.weight(.heavy))
                                .foregroundColor(PhotoHubPalette.ink)
                            Text("Full quality is already safe in Cloud · frees ~\(sizeStr)")
                                .font(.caption)
                                .foregroundColor(PhotoHubPalette.muted)
                        }
                        Spacer()
                    }
                    Text("Review \(stagedItems.count) backed-up item\(stagedItems.count == 1 ? "" : "s") below before Photos asks to remove the phone copies (recoverable from Recently Deleted).")
                        .font(.caption)
                        .foregroundColor(PhotoHubPalette.muted)
                }
                .padding(16)
                .background(PhotoHubPalette.card)

                Divider()

                ScrollView {
                    LazyVGrid(columns: columns, spacing: 10) {
                        ForEach(stagedItems) { item in
                            let ext = URL(fileURLWithPath: item.filename).pathExtension.lowercased()
                            let isVid = ["mov", "mp4", "m4v", "3gp", "avi"].contains(ext)
                            VStack(spacing: 4) {
                                ZStack(alignment: .topTrailing) {
                                    PHAssetThumbView(assetId: item.id, isVideo: isVid, size: 96)
                                    Image(systemName: "checkmark.circle.fill")
                                        .font(.caption)
                                        .foregroundColor(PhotoHubPalette.mint)
                                        .background(Color.white, in: Circle())
                                        .padding(5)
                                }
                                Text(item.filename)
                                    .font(.caption2.weight(.medium))
                                    .foregroundColor(PhotoHubPalette.ink)
                                    .lineLimit(1)
                                Text(ByteCountFormatter.string(fromByteCount: max(0, item.savedBytes), countStyle: .file))
                                    .font(.caption2.weight(.bold).monospacedDigit())
                                    .foregroundColor(PhotoHubPalette.mint)
                            }
                        }
                    }
                    .padding(16)
                }
                .background(PhotoHubPalette.canvas)

                VStack(spacing: 8) {
                    Button {
                        onConfirmDelete()
                    } label: {
                        Label("Remove from iPhone (~\(sizeStr))", systemImage: "trash")
                            .font(.headline.weight(.bold))
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(PhotoHubPrimaryButtonStyle())

                    Button("Keep on iPhone for Now") {
                        onCancel()
                    }
                    .font(.subheadline.weight(.semibold))
                    .foregroundColor(PhotoHubPalette.muted)
                    .padding(.vertical, 4)
                }
                .padding(16)
                .background(PhotoHubPalette.card)
            }
            .navigationTitle("Confirm Photos to Remove")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarTrailing) {
                    Button("Cancel") { onCancel() }
                }
            }
        }
    }
}

private struct PHAssetThumbView: View {
    let assetId: String?
    let isVideo: Bool
    var size: CGFloat = 48
    @State private var image: UIImage?

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(PhotoHubPalette.softPeach)
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFill()
                    .frame(width: size, height: size)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            } else {
                Image(systemName: isVideo ? "video.fill" : "photo.fill")
                    .foregroundColor(PhotoHubPalette.orange.opacity(0.7))
            }
        }
        .frame(width: size, height: size)
        .task(id: assetId ?? "") {
            guard image == nil, let assetId else { return }
            guard let asset = PHAsset.fetchAssets(withLocalIdentifiers: [assetId], options: nil).firstObject else {
                return
            }
            let opts = PHImageRequestOptions()
            opts.deliveryMode = .opportunistic
            opts.resizeMode = .fast
            opts.isNetworkAccessAllowed = true
            let px = max(120, size * 2)
            PHImageManager.default().requestImage(
                for: asset,
                targetSize: CGSize(width: px, height: px),
                contentMode: .aspectFill,
                options: opts
            ) { img, _ in
                if let img {
                    DispatchQueue.main.async {
                        self.image = img
                    }
                }
            }
        }
    }
}
