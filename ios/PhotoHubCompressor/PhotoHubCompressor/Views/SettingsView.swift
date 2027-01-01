import Photos
import SwiftUI
import UIKit

struct SettingsView: View {
    @ObservedObject var settings: AppSettings
    @ObservedObject private var restoreManager: OriginalRestoreManager
    @ObservedObject private var authService: GoogleAuthService
    @ObservedObject private var bgManager: BackgroundBackupManager

    init(settings: AppSettings) {
        self.settings = settings
        self._restoreManager = ObservedObject(wrappedValue: OriginalRestoreManager.shared)
        self._authService = ObservedObject(wrappedValue: GoogleAuthService.shared)
        self._bgManager = ObservedObject(wrappedValue: BackgroundBackupManager.shared)
    }

    @State private var connectionStatus: String?
    @State private var isTesting: Bool = false
    @State private var photosAuthText: String = PhotoLibraryService.currentReadWriteAuthLabel()
    @State private var storageBreakdown: AppStorageBreakdown = .empty
    @State private var isLoadingStorageBreakdown: Bool = false
    @State private var isCleaningStorage: Bool = false
    @State private var showAdvancedCompression: Bool = false
    @State private var showClearCacheConfirm: Bool = false
    @State private var showDeleteAccountConfirm: Bool = false
    @State private var isDeletingAccount: Bool = false
    @State private var accountActionError: String?

    private var detailBinding: Binding<ProxyDetailPreset> {
        Binding(
            get: { ProxyDetailPreset.fromStoredQuality(settings.proxyQuality) },
            set: { settings.proxyQuality = $0.qualityValue }
        )
    }

    private var resolutionBinding: Binding<ProxyResolutionPreset> {
        Binding(
            get: { ProxyResolutionPreset.fromStoredPixels(settings.proxyMaxPixelSize) },
            set: { settings.proxyMaxPixelSize = $0.rawValue }
        )
    }

    private var appVersionLabel: String {
        let short = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "1.0"
        let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "1"
        return "v\(short) (\(build))"
    }

    private var serverDisplayHost: String {
        guard let url = settings.normalizedBaseURL else { return "" }
        return url.host ?? url.absoluteString
    }

    var body: some View {
        AdaptiveNavigationStack {
            ZStack {
                PhotoHubPalette.canvas.ignoresSafeArea()

                ScrollView {
                    VStack(spacing: 16) {
                        accountAndStorageSection
                        backupPreferencesSection
                        appStorageAndAboutSection
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                }
            }
            .onAppear {
                photosAuthText = PhotoLibraryService.currentReadWriteAuthLabel()
                Task { await refreshStorageBreakdown() }
                bgManager.refreshNotificationPermissionLabel()
                if settings.isSignedIn {
                    Task { await refreshAccountAndStorage() }
                }
            }
            .onChange(of: settings.nightlyAutoBackupEnabled) { enabled in
                if enabled {
                    bgManager.requestNotificationPermissionAndSchedule(settings: settings)
                    bgManager.triggerSilentAutoUpload(settings: settings, isMovingToBackground: false)
                } else {
                    bgManager.scheduleNightlyBackupIfEnabled(settings: settings)
                }
            }
            .onChange(of: settings.wifiOnlyBackup) { _ in
                bgManager.scheduleNightlyBackupIfEnabled(settings: settings)
                if settings.nightlyAutoBackupEnabled {
                    bgManager.triggerSilentAutoUpload(settings: settings, isMovingToBackground: false)
                }
            }
            .onChange(of: settings.notifyWhenBackgroundUploadFinishes) { enabled in
                if enabled {
                    bgManager.requestNotificationPermissionIfNeeded()
                }
            }
            .onReceive(NotificationCenter.default.publisher(for: .localProxyStoreDidChange)) { _ in
                Task { await refreshStorageBreakdown() }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
        }
    }

    // MARK: - Section Card Helper

    @ViewBuilder
    private func sectionCard<Content: View>(title: String, icon: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: icon)
                    .font(.caption.weight(.bold))
                    .foregroundColor(PhotoHubPalette.orange)
                Text(title)
                    .font(.caption.weight(.heavy))
                    .foregroundColor(PhotoHubPalette.muted)
                    .textCase(.uppercase)
            }
            .padding(.horizontal, 4)

            VStack(alignment: .leading, spacing: 12) {
                content()
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(PhotoHubPalette.card, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 20, style: .continuous)
                    .stroke(PhotoHubPalette.cardBorder, lineWidth: 1)
            )
        }
    }

    // MARK: - 1. Account & Cloud Storage

    private var accountAndStorageSection: some View {
        sectionCard(title: "Account & Cloud Storage", icon: "person.crop.circle.fill") {
            HStack(spacing: 12) {
                SunnyMascotView(
                    mood: bgManager.activeBackgroundUploadCount > 0 ? .uploading : .happy,
                    size: 52
                )

                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(settings.userName.isEmpty ? "Account" : settings.userName)
                            .font(.headline.weight(.bold))
                            .foregroundColor(PhotoHubPalette.ink)
                            .lineLimit(1)

                        WarmStatPill(
                            icon: "sparkles",
                            text: settings.planDisplayName,
                            tint: PhotoHubPalette.orange
                        )
                    }

                    if !settings.userEmail.isEmpty {
                        Text(settings.userEmail)
                            .font(.caption)
                            .foregroundColor(PhotoHubPalette.muted)
                            .lineLimit(1)
                    }

                    if !serverDisplayHost.isEmpty {
                        let isOffline = (connectionStatus == "Offline")
                        HStack(spacing: 4) {
                            Image(systemName: isOffline ? "wifi.slash" : "server.rack")
                                .font(.caption2)
                                .foregroundColor(isOffline ? PhotoHubPalette.rose : PhotoHubPalette.mint)
                            Text(isOffline ? "\(serverDisplayHost) · Offline" : serverDisplayHost)
                                .font(.caption2.monospaced())
                                .foregroundColor(PhotoHubPalette.muted)
                                .lineLimit(1)
                        }
                    }
                }
                Spacer()
            }

            Divider()

            if let storage = settings.serverStorage {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Cloud Space Used")
                        .font(.caption.weight(.semibold))
                        .foregroundColor(PhotoHubPalette.muted)
                    HStack(alignment: .firstTextBaseline) {
                        Text(formatBytes(storage.usedBytes))
                            .font(.title3.weight(.heavy).monospacedDigit())
                            .foregroundColor(PhotoHubPalette.ink)
                        if let limit = storage.effectiveLimitBytes {
                            Text("/ \(formatBytes(limit))")
                                .font(.subheadline.monospacedDigit())
                                .foregroundColor(PhotoHubPalette.muted)
                        }
                        Spacer()
                        if storage.effectiveLimitBytes != nil {
                            Text("\(Int((storage.usageFraction * 100).rounded()))%")
                                .font(.caption.weight(.heavy).monospacedDigit())
                                .foregroundColor(storageTintColor(storage.usageFraction))
                        }
                    }

                    if storage.effectiveLimitBytes != nil {
                        ProgressView(value: storage.usageFraction)
                            .tint(storageTintColor(storage.usageFraction))
                    }

                    HStack {
                        if let remaining = storage.remainingBytes {
                            WarmStatPill(
                                icon: "checkmark.circle.fill",
                                text: "\(formatBytes(remaining)) free",
                                tint: PhotoHubPalette.mint
                            )
                        }
                        Spacer()
                        if let count = storage.itemCount {
                            Text("\(count) items")
                                .font(.caption.weight(.semibold).monospacedDigit())
                                .foregroundColor(PhotoHubPalette.muted)
                        }
                    }
                }
            } else {
                HStack(spacing: 8) {
                    if isTesting {
                        ProgressView().tint(PhotoHubPalette.orange)
                    }
                    Text(isTesting ? "Checking storage…" : "Tap Refresh to check cloud storage")
                        .font(.caption)
                        .foregroundColor(PhotoHubPalette.muted)
                }
            }

            Divider()

            NavigationLink {
                SharedStorageView(settings: settings)
            } label: {
                HStack(spacing: 12) {
                    Image(systemName: "person.2.circle.fill")
                        .font(.title3)
                        .foregroundColor(PhotoHubPalette.orange)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Shared Storage Pool")
                            .font(.subheadline.weight(.bold))
                            .foregroundColor(PhotoHubPalette.ink)
                        Text("Share cloud space privately with family & friends")
                            .font(.caption2)
                            .foregroundColor(PhotoHubPalette.muted)
                    }
                    Spacer()
                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.bold))
                        .foregroundColor(PhotoHubPalette.muted)
                }
                .padding(.vertical, 2)
            }
            .buttonStyle(.plain)

            Divider()

            HStack(spacing: 10) {
                Button {
                    Task { await refreshAccountAndStorage() }
                } label: {
                    HStack(spacing: 6) {
                        if isTesting {
                            ProgressView().tint(PhotoHubPalette.deepOrange)
                        } else {
                            Image(systemName: "arrow.clockwise")
                        }
                        Text("Refresh Status")
                    }
                    .frame(maxWidth: .infinity)
                }
                .buttonStyle(PhotoHubSoftButtonStyle())
                .disabled(isTesting)

                Button {
                    LocalProxySyncManager.shared.cancel()
                    restoreManager.reset()
                    settings.signOut()
                } label: {
                    Text("Sign Out")
                        .font(.subheadline.weight(.semibold))
                        .foregroundColor(PhotoHubPalette.rose)
                        .padding(.horizontal, 18)
                        .padding(.vertical, 12)
                        .background(PhotoHubPalette.rose.opacity(0.11), in: Capsule())
                }
                .buttonStyle(.plain)
            }

            HStack {
                Button {
                    Task {
                        do {
                            try await PhotoHubAPIClient(settings: settings).revokeAllSessions()
                            LocalProxySyncManager.shared.cancel()
                            restoreManager.reset()
                            settings.signOut()
                        } catch {
                            accountActionError = error.localizedDescription
                        }
                    }
                } label: {
                    Text("Sign Out All Devices")
                        .font(.caption.weight(.semibold))
                        .foregroundColor(PhotoHubPalette.muted)
                }
                .buttonStyle(.plain)

                Spacer()

                Button {
                    showDeleteAccountConfirm = true
                } label: {
                    Text(isDeletingAccount ? "Deleting…" : "Delete Account")
                        .font(.caption.weight(.bold))
                        .foregroundColor(PhotoHubPalette.rose)
                }
                .buttonStyle(.plain)
                .disabled(isDeletingAccount)
            }
            .padding(.top, 2)

            if let accountActionError {
                Text(accountActionError)
                    .font(.caption2)
                    .foregroundColor(PhotoHubPalette.rose)
            }
        }
        .alert("Delete Account & Cloud Data?", isPresented: $showDeleteAccountConfirm) {
            Button("Delete Permanently", role: .destructive) {
                isDeletingAccount = true
                accountActionError = nil
                Task {
                    do {
                        try await PhotoHubAPIClient(settings: settings).deleteAccount()
                        LocalProxySyncManager.shared.cancel()
                        restoreManager.reset()
                        settings.signOut()
                    } catch {
                        accountActionError = error.localizedDescription
                    }
                    isDeletingAccount = false
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("This permanently deletes your account, all cloud originals and proxies, albums, share links, and device sessions. This cannot be undone.")
        }
    }

    // MARK: - 2. Backup Preferences

    private var backupPreferencesSection: some View {
        sectionCard(title: "Backup Preferences", icon: "icloud.and.arrow.up.fill") {
            Toggle("Auto Backup", isOn: $settings.nightlyAutoBackupEnabled)
                .tint(PhotoHubPalette.orange)

            let needsPhotosPerm = photosAuthText != "Full Access"
            let notificationsAllowed = bgManager.notificationPermissionLabel == "Allowed"
            let needsNotifPerm = settings.notifyWhenBackgroundUploadFinishes && !notificationsAllowed

            if needsPhotosPerm || needsNotifPerm {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.caption)
                        .foregroundColor(PhotoHubPalette.warmAmber)
                    Text(
                        needsPhotosPerm
                            ? "Photos permission: \(photosAuthText). Allow Full Access for seamless backup."
                            : "Notifications are off in iOS Settings."
                    )
                    .font(.caption)
                    .foregroundColor(PhotoHubPalette.muted)
                    Spacer()
                    Button("Open Settings") {
                        if let url = URL(string: UIApplication.openSettingsURLString) {
                            UIApplication.shared.open(url)
                        }
                    }
                    .font(.caption.weight(.bold))
                    .foregroundColor(PhotoHubPalette.orange)
                }
                .padding(10)
                .background(PhotoHubPalette.warmAmber.opacity(0.10), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            }

            Divider()

            VStack(alignment: .leading, spacing: 8) {
                Text("Storage Mode")
                    .font(.subheadline.weight(.semibold))
                    .foregroundColor(PhotoHubPalette.ink)

                Picker("Storage Mode", selection: Binding(
                    get: { settings.backupStorageMode },
                    set: { settings.applyBackupStorageMode($0) }
                )) {
                    Text("Free Up Space").tag(BackupStorageMode.optimizeStorage)
                    Text("Backup Only").tag(BackupStorageMode.backupOnly)
                }
                .pickerStyle(.segmented)

                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: settings.isBackupOnlyMode ? "lock.shield.fill" : "sparkles")
                        .font(.caption.weight(.bold))
                        .foregroundColor(settings.isBackupOnlyMode ? PhotoHubPalette.mint : PhotoHubPalette.orange)
                        .padding(.top, 2)
                    Text(settings.backupStorageMode.subtitle)
                        .font(.caption)
                        .foregroundColor(PhotoHubPalette.muted)
                }
            }

            Divider()

            Toggle("Wi-Fi Only", isOn: $settings.wifiOnlyBackup)
                .tint(PhotoHubPalette.orange)

            Divider()

            VStack(alignment: .leading, spacing: 8) {
                Text("Overnight Backup Defaults")
                    .font(.subheadline.weight(.semibold))
                    .foregroundColor(PhotoHubPalette.ink)

                pickerRow("Max Temp Space") {
                    Picker("Max Temp Space", selection: $settings.nightBackupWindowLimitMB) {
                        Text("500 MB").tag(500)
                        Text("750 MB").tag(750)
                        Text("1 GB").tag(1024)
                    }
                    .labelsHidden()
                }
                Text("Not a daily limit — clears automatically as each upload finishes.")
                    .font(.caption2)
                    .foregroundColor(PhotoHubPalette.muted)

                Toggle("Wi-Fi Only", isOn: $settings.nightBackupWifiOnly)
                    .tint(PhotoHubPalette.orange)

                Toggle("Only While Plugged In", isOn: $settings.nightBackupRequireCharging)
                    .tint(PhotoHubPalette.orange)
            }

            Divider()

            Toggle("Upload Notifications", isOn: $settings.notifyWhenBackgroundUploadFinishes)
                .tint(PhotoHubPalette.orange)

            if settings.notifyWhenBackgroundUploadFinishes && notificationsAllowed {
                Button {
                    bgManager.sendTestMorningAlert(settings: settings)
                } label: {
                    Label("Test Notification", systemImage: "bell.badge")
                        .font(.caption.weight(.bold))
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(PhotoHubSoftButtonStyle())
            }

            Divider()

            DisclosureGroup("Advanced Compression", isExpanded: $showAdvancedCompression) {
                VStack(alignment: .leading, spacing: 10) {
                    pickerRow("Format") {
                        Picker("Format", selection: $settings.proxyFormatRaw) {
                            ForEach(ProxyFormat.allCases) { fmt in
                                Text(fmt.displayName).tag(fmt.rawValue)
                            }
                        }
                        .labelsHidden()
                    }

                    pickerRow("Resolution") {
                        Picker("Resolution", selection: resolutionBinding) {
                            ForEach(ProxyResolutionPreset.allCases) { preset in
                                Text(preset.title).tag(preset)
                            }
                        }
                        .labelsHidden()
                    }

                    pickerRow("Quality") {
                        Picker("Quality", selection: detailBinding) {
                            ForEach(ProxyDetailPreset.allCases) { detail in
                                Text(detail.title).tag(detail)
                            }
                        }
                        .labelsHidden()
                    }
                }
                .padding(.top, 8)
            }
            .font(.subheadline.weight(.semibold))
            .foregroundColor(PhotoHubPalette.ink)
            .tint(PhotoHubPalette.orange)
        }
    }

    // MARK: - 3. App Storage & About

    private var appStorageAndAboutSection: some View {
        sectionCard(title: "App Storage", icon: "internaldrive.fill") {
            VStack(spacing: 8) {
                storageBucketRow(
                    title: "Leftover Temp Files",
                    subtitle: "Safe to clear",
                    valueText: formatBytes(storageBreakdown.tempOrphanBytes),
                    valueColor: storageBreakdown.tempOrphanBytes > 0 ? PhotoHubPalette.orange : PhotoHubPalette.muted
                )

                storageBucketRow(
                    title: "Waiting to Upload",
                    subtitle: storageBreakdown.activeStagingFileCount == 0
                        ? "Clears automatically once uploads finish"
                        : "\(storageBreakdown.activeStagingFileCount) file(s) waiting — clears automatically once uploads finish",
                    valueText: formatBytes(storageBreakdown.activeStagingBytes),
                    valueColor: PhotoHubPalette.ink
                )

                storageBucketRow(
                    title: "Preview Cache",
                    subtitle: "Small image previews for faster scrolling",
                    valueText: formatBytes(storageBreakdown.thumbnailAndURLCacheBytes),
                    valueColor: PhotoHubPalette.ink
                )

                storageBucketRow(
                    title: "App Data & Logs",
                    subtitle: "Needed for app history — not cleared by cleanup",
                    valueText: formatBytes(storageBreakdown.trackerAndLogsBytes),
                    valueColor: PhotoHubPalette.muted
                )
            }

            let canClean = !isCleaningStorage && storageBreakdown.cleanableBytes > 0
            Button {
                showClearCacheConfirm = true
            } label: {
                VStack(spacing: 2) {
                    HStack(spacing: 8) {
                        if isCleaningStorage {
                            ProgressView()
                                .scaleEffect(0.85)
                                .tint(PhotoHubPalette.rose)
                        }
                        Text(isCleaningStorage ? "Clearing Temporary Files…" : "Clear Temporary Files")
                            .font(.subheadline.weight(.semibold))
                            .foregroundColor(canClean ? PhotoHubPalette.rose : PhotoHubPalette.muted)
                    }
                    Text("Won't delete photos or cancel waiting uploads")
                        .font(.caption2)
                        .foregroundColor(PhotoHubPalette.muted)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 10)
                .background(
                    PhotoHubPalette.rose.opacity(canClean ? 0.11 : 0.05),
                    in: RoundedRectangle(cornerRadius: 16, style: .continuous)
                )
            }
            .buttonStyle(.plain)
            .disabled(!canClean)

            Divider()

            HStack {
                Text("Version")
                    .font(.subheadline)
                    .foregroundColor(PhotoHubPalette.ink)
                Spacer()
                Text(appVersionLabel)
                    .font(.subheadline.monospacedDigit())
                    .foregroundColor(PhotoHubPalette.muted)
            }

            if let gw = settings.gatewayURL?.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")) {
                HStack(spacing: 16) {
                    if let privacyURL = URL(string: "\(gw)/privacy") {
                        Link("Privacy Policy", destination: privacyURL)
                            .font(.caption.weight(.semibold))
                            .foregroundColor(PhotoHubPalette.muted)
                    }
                    if let termsURL = URL(string: "\(gw)/terms") {
                        Link("Terms of Service", destination: termsURL)
                            .font(.caption.weight(.semibold))
                            .foregroundColor(PhotoHubPalette.muted)
                    }
                    Spacer()
                }
            }
        }
        .alert("Clear Temporary Files?", isPresented: $showClearCacheConfirm) {
            Button("Clear Temporary Files", role: .destructive) {
                Task {
                    isCleaningStorage = true
                    LocalProxySyncManager.shared.cancel()
                    let updated = await StorageCleanupService.shared.cleanTempAndCache()
                    storageBreakdown = updated
                    isCleaningStorage = false
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Removes leftover temporary files and preview cache. Waiting uploads, your app history, Photos library, and login session are never touched.")
        }
    }

    private func storageBucketRow(
        title: String,
        subtitle: String,
        valueText: String,
        valueColor: Color
    ) -> some View {
        HStack(alignment: .center, spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundColor(PhotoHubPalette.ink)
                Text(subtitle)
                    .font(.caption2)
                    .foregroundColor(PhotoHubPalette.muted)
            }
            Spacer(minLength: 8)
            Text(isLoadingStorageBreakdown && storageBreakdown == .empty ? "…" : valueText)
                .font(.subheadline.weight(.bold).monospacedDigit())
                .foregroundColor(valueColor)
        }
    }

    private func refreshStorageBreakdown() async {
        isLoadingStorageBreakdown = true
        let breakdown = await StorageCleanupService.shared.calculateStorageBreakdown()
        storageBreakdown = breakdown
        isLoadingStorageBreakdown = false
    }

    @ViewBuilder
    private func pickerRow<Content: View>(_ label: String, @ViewBuilder picker: () -> Content) -> some View {
        HStack {
            Text(label)
                .font(.subheadline)
                .foregroundColor(PhotoHubPalette.ink)
            Spacer()
            picker()
                .tint(PhotoHubPalette.orange)
                .fixedSize(horizontal: true, vertical: false)
        }
    }

    private func refreshAccountAndStorage() async {
        isTesting = true
        connectionStatus = nil
        defer { isTesting = false }

        await authService.refreshGatewayRouteAndStorage(settings: settings)
        guard settings.isSignedIn else { return }

        do {
            let info = try await PhotoHubAPIClient(settings: settings).whoami()
            settings.applyServerCapabilities(storage: info.storage, s3Enabled: info.s3Enabled, plan: info.plan)
            connectionStatus = "Connected · \(info.indexedPhotos) items"
        } catch {
            connectionStatus = "Offline"
        }
    }

    private func formatBytes(_ bytes: Int64) -> String {
        ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file)
    }

    private func storageTintColor(_ fraction: Double) -> Color {
        if fraction >= 0.9 { return PhotoHubPalette.rose }
        if fraction >= 0.75 { return PhotoHubPalette.orange }
        return PhotoHubPalette.mint
    }
}

extension View {
    func restoreOriginalsConfirmAlert(
        prompt: Binding<RestoreConfirmPrompt?>,
        onDeleteLeftoverProxies: ((_ hashes: Set<String>) -> Void)? = nil,
        onConfirm: @escaping (_ targets: [ServerPhoto], _ prompt: RestoreConfirmPrompt) -> Void
    ) -> some View {
        alert(
            prompt.wrappedValue?.effectiveTitle ?? "Restore Originals",
            isPresented: Binding(
                get: { prompt.wrappedValue != nil },
                set: { if !$0 { prompt.wrappedValue = nil } }
            ),
            presenting: prompt.wrappedValue
        ) { current in
            if !current.unrestoredTargets.isEmpty {
                if current.hasEnoughStorageForUnrestored {
                    Button("Restore \(current.unrestoredTargets.count)") {
                        onConfirm(current.unrestoredTargets, current)
                    }
                    if current.skippedCount > 0 && current.hasEnoughStorageForAll {
                        Button("All (\(current.allTargets.count))") {
                            onConfirm(current.allTargets, current)
                        }
                    }
                }
            } else {
                if current.isRestoreAll, current.leftoverProxyCount > 0, let onDeleteLeftoverProxies {
                    Button(
                        "Remove \(current.leftoverProxyCount) Small Copies",
                        role: .destructive
                    ) {
                        onDeleteLeftoverProxies(current.leftoverProxyHashes)
                    }
                }
                if current.hasEnoughStorageForAll {
                    Button("Re-download (\(current.allTargets.count))") {
                        onConfirm(current.allTargets, current)
                    }
                }
            }
            Button(
                (!current.unrestoredTargets.isEmpty && !current.hasEnoughStorageForUnrestored) ? "OK" : "Cancel",
                role: .cancel
            ) {
                prompt.wrappedValue = nil
            }
        } message: { current in
            Text(current.messageText)
        }
    }
}
