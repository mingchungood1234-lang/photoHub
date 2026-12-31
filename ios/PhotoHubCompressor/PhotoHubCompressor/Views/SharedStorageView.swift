import SwiftUI
import UIKit

/// Private Shared Storage Pool management screen for iOS (full parity with Android `SharedStorageScreen.kt` & Web).
/// Only storage capacity is shared; every member's photos and videos remain 100% private.
struct SharedStorageView: View {
    @ObservedObject var settings: AppSettings

    @State private var pool: PhotoHubAPIClient.StoragePoolInfo?
    @State private var isLoading: Bool = true
    @State private var isWorking: Bool = false
    @State private var errorMessage: String?
    @State private var toastMessage: String?

    // Owner Invite state
    @State private var showInviteForm: Bool = false
    @State private var inviteCapMode: CapMode = .unlimited
    @State private var inviteCapGbText: String = ""
    @State private var generatedInviteUrl: String?
    @State private var showResetLinkConfirm: Bool = false
    @State private var copiedRecently: Bool = false

    // Owner Edit Cap / Remove Member state
    @State private var editingMember: PhotoHubAPIClient.StoragePoolMember?
    @State private var editCapMode: CapMode = .unlimited
    @State private var editCapGbText: String = ""
    @State private var memberToRemove: PhotoHubAPIClient.StoragePoolMember?

    // Member Leave & Manual Join state
    @State private var showLeaveConfirm: Bool = false
    @State private var joinLinkInput: String = ""

    private enum CapMode: String, CaseIterable {
        case unlimited = "Unlimited"
        case custom = "Custom Cap (GB)"
    }

    private let bytesPerGB: Double = 1_000_000_000.0
    private let selfBarColor = Color(red: 0xD9 / 255.0, green: 0x6B / 255.0, blue: 0x27 / 255.0)
    private let othersBarColor = Color(red: 0x4A / 255.0, green: 0x7C / 255.0, blue: 0x9B / 255.0)

    var body: some View {
        ZStack {
            PhotoHubPalette.canvas.ignoresSafeArea()

            ScrollView {
                VStack(spacing: 16) {
                    privacyBanner

                    if isLoading && pool == nil {
                        VStack(spacing: 10) {
                            ProgressView().tint(PhotoHubPalette.orange)
                            Text("Loading shared storage…")
                                .font(.caption)
                                .foregroundColor(PhotoHubPalette.muted)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 32)
                    } else if let pool {
                        poolSummaryCard(pool)

                        if let err = errorMessage {
                            inlineBanner(text: err, isError: true)
                        }
                        if let toast = toastMessage {
                            inlineBanner(text: toast, isError: false)
                        }

                        if pool.role == "member" {
                            memberControlsCard(pool)
                        } else {
                            ownerInviteCard(pool)
                            if let members = pool.members, !members.isEmpty {
                                ownerMembersCard(pool, members: members)
                            }
                            if pool.effectiveFriendCount == 0 {
                                joinWithLinkCard
                            }
                        }
                    } else if let err = errorMessage {
                        inlineBanner(text: err, isError: true)
                        Button("Retry") {
                            Task { await loadPool() }
                        }
                        .buttonStyle(PhotoHubSoftButtonStyle())
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
        }
        .navigationTitle("Shared Storage")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .navigationBarTrailing) {
                Button {
                    Task { await loadPool() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .foregroundColor(PhotoHubPalette.orange)
                }
                .disabled(isLoading)
            }
        }
        .task {
            await loadPool()
        }
        .alert(
            "Remove Member from Pool?",
            isPresented: Binding(
                get: { memberToRemove != nil },
                set: { if !$0 { memberToRemove = nil } }
            ),
            presenting: memberToRemove
        ) { member in
            Button("Remove", role: .destructive) {
                Task { await removeMember(member) }
            }
            Button("Cancel", role: .cancel) {}
        } message: { member in
            Text("Remove \(member.resolvedName) from your Shared Storage Pool? Their photos and videos will NOT be deleted — they will return to their own storage plan.")
        }
        .alert("Leave Shared Storage Pool?", isPresented: $showLeaveConfirm) {
            Button("Leave Pool", role: .destructive) {
                Task { await leavePool() }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("You will return to your own storage plan. Your photos and videos will NOT be deleted.")
        }
        .alert("Reset Static Invite Link?", isPresented: $showResetLinkConfirm) {
            Button("Reset Link", role: .destructive) {
                Task { await rotateInvite() }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Resetting creates a new static invite link and immediately invalidates the old link for anyone who hasn't joined yet.")
        }
        .sheet(item: $editingMember) { member in
            editCapSheet(member: member)
        }
    }

    // MARK: - Privacy Banner

    private var privacyBanner: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "lock.shield.fill")
                .font(.subheadline.weight(.bold))
                .foregroundColor(PhotoHubPalette.mint)
                .padding(.top, 1)
            Text("Only storage space is shared. Everyone's photos and videos stay 100% private.")
                .font(.caption.weight(.semibold))
                .foregroundColor(PhotoHubPalette.ink)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(12)
        .background(PhotoHubPalette.mint.opacity(0.12), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(PhotoHubPalette.mint.opacity(0.32), lineWidth: 1)
        )
    }

    // MARK: - Multi-Color Segmented Pool Card

    private func poolSummaryCard(_ pool: PhotoHubAPIClient.StoragePoolInfo) -> some View {
        let total = max(0, pool.totalQuotaBytes)
        let selfUsed = pool.effectiveSelfUsedBytes
        let othersUsed = pool.effectiveOthersUsedBytes
        let poolUsed = pool.effectivePoolUsedBytes
        let poolFree = pool.effectivePoolFreeBytes
        let denom = Double(total > 0 ? total : max(1, selfUsed + othersUsed + poolFree))

        return cardContainer {
            HStack(alignment: .firstTextBaseline) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Shared Storage Pool")
                        .font(.headline.weight(.bold))
                        .foregroundColor(PhotoHubPalette.ink)
                    Text("\(formatBytes(poolUsed)) / \(total > 0 ? formatBytes(total) : "Unlimited")")
                        .font(.caption.weight(.bold).monospacedDigit())
                        .foregroundColor(PhotoHubPalette.muted)
                }
                Spacer()
                WarmStatPill(
                    icon: pool.role == "member" ? "person.2.fill" : "person.3.fill",
                    text: pool.role == "member"
                        ? "Pool Member"
                        : "\(pool.effectiveFriendCount) of \(pool.effectiveMaxFriends) friends",
                    tint: PhotoHubPalette.orange
                )
            }

            // Segmented Storage Bar
            GeometryReader { geo in
                let width = max(1, geo.size.width)
                let selfW = selfUsed > 0 ? max(4, width * CGFloat(Double(selfUsed) / denom)) : 0
                let othersW = othersUsed > 0 ? max(4, width * CGFloat(Double(othersUsed) / denom)) : 0
                HStack(spacing: 0) {
                    if selfW > 0 {
                        Rectangle().fill(selfBarColor).frame(width: min(width, selfW))
                    }
                    if othersW > 0 {
                        Rectangle().fill(othersBarColor).frame(width: min(max(0, width - selfW), othersW))
                    }
                    Rectangle().fill(Color.secondary.opacity(0.18))
                }
                .clipShape(Capsule())
            }
            .frame(height: 10)

            // Compact Legend
            HStack(spacing: 12) {
                legendItem(color: selfBarColor, text: "You · \(formatBytes(selfUsed))")
                legendItem(color: othersBarColor, text: "Others · \(formatBytes(othersUsed))")
                legendItem(color: Color.secondary.opacity(0.35), text: "Free · \(formatBytes(poolFree))")
            }
            .font(.caption2.weight(.semibold).monospacedDigit())
            .foregroundColor(PhotoHubPalette.muted)
            .lineLimit(1)
            .minimumScaleFactor(0.85)
        }
    }

    private func legendItem(color: Color, text: String) -> some View {
        HStack(spacing: 5) {
            Circle().fill(color).frame(width: 8, height: 8)
            Text(text)
        }
    }

    // MARK: - Owner Controls

    private func ownerInviteCard(_ pool: PhotoHubAPIClient.StoragePoolInfo) -> some View {
        let freeGb = Double(pool.effectivePoolFreeBytes) / bytesPerGB
        let slotsFull = pool.effectiveRemainingSlots <= 0
        let staticLink = generatedInviteUrl ?? pool.resolvedStaticShareUrl

        return cardContainer {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Static Pool Invite Link")
                        .font(.subheadline.weight(.bold))
                        .foregroundColor(PhotoHubPalette.ink)
                    Text(slotsFull ? "All \(pool.effectiveMaxFriends) friend slots are full." : String(format: "Reusable link · Up to %.1f GB available", freeGb))
                        .font(.caption)
                        .foregroundColor(PhotoHubPalette.muted)
                }
                Spacer()
                Menu {
                    Button {
                        withAnimation(.easeInOut(duration: 0.2)) {
                            showInviteForm.toggle()
                        }
                    } label: {
                        Label(showInviteForm ? "Hide Cap Options" : "Custom Cap Link…", systemImage: "slider.horizontal.3")
                    }
                    .disabled(slotsFull || isWorking)

                    Button(role: .destructive) {
                        showResetLinkConfirm = true
                    } label: {
                        Label("Reset Link", systemImage: "arrow.triangle.2.circlepath")
                    }
                    .disabled(isWorking)
                } label: {
                    Image(systemName: "ellipsis.circle")
                        .font(.title3)
                        .foregroundColor(PhotoHubPalette.orange)
                }
            }

            if let link = staticLink {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Reusable — stays active until you reset it")
                        .font(.caption2.weight(.semibold))
                        .foregroundColor(PhotoHubPalette.muted)
                    Text(link)
                        .font(.caption2.monospaced())
                        .foregroundColor(PhotoHubPalette.ink)
                        .lineLimit(2)
                        .textSelection(.enabled)
                    HStack(spacing: 8) {
                        Button {
                            UIPasteboard.general.string = link
                            copiedRecently = true
                            toastMessage = "Link copied"
                            DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) {
                                copiedRecently = false
                            }
                        } label: {
                            Label(copiedRecently ? "Link copied" : "Copy Link", systemImage: copiedRecently ? "checkmark" : "doc.on.doc")
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(PhotoHubPrimaryButtonStyle())

                        if #available(iOS 16.0, *) {
                            ShareLink(item: link) {
                                Image(systemName: "square.and.arrow.up")
                                    .frame(minWidth: 44, minHeight: 38)
                            }
                            .buttonStyle(PhotoHubSoftButtonStyle())
                        } else {
                            Button {
                                presentLegacyShareSheet(link)
                            } label: {
                                Image(systemName: "square.and.arrow.up")
                                    .frame(minWidth: 44, minHeight: 38)
                            }
                            .buttonStyle(PhotoHubSoftButtonStyle())
                        }
                    }
                }
                .padding(10)
                .background(PhotoHubPalette.orange.opacity(0.08), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            } else if !slotsFull {
                Button {
                    Task { await fetchStaticInvite() }
                } label: {
                    Label("Load Static Invite Link", systemImage: "link")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(PhotoHubSoftButtonStyle())
                .disabled(isWorking)
            }

            if showInviteForm && !slotsFull {
                Picker("Quota Cap", selection: $inviteCapMode) {
                    ForEach(CapMode.allCases, id: \.self) { mode in
                        Text(mode.rawValue).tag(mode)
                    }
                }
                .pickerStyle(.segmented)

                if inviteCapMode == .custom {
                    TextField(String(format: "Cap in GB (max %.1f)", freeGb), text: $inviteCapGbText)
                        .keyboardType(.decimalPad)
                        .textFieldStyle(.roundedBorder)
                }

                let capValidation = validateCapInput(mode: inviteCapMode, text: inviteCapGbText, maxBytes: pool.effectivePoolFreeBytes)
                if let validationErr = capValidation.error {
                    Text(validationErr)
                        .font(.caption2.weight(.semibold))
                        .foregroundColor(PhotoHubPalette.rose)
                }

                Button {
                    Task { await createInvite(capBytes: capValidation.bytes) }
                } label: {
                    HStack(spacing: 6) {
                        if isWorking { ProgressView().tint(.white) }
                        Text("Get Static Link for This Cap")
                    }
                    .frame(maxWidth: .infinity)
                }
                .buttonStyle(PhotoHubSoftButtonStyle())
                .disabled(isWorking || capValidation.error != nil)
            }
        }
    }

    private func ownerMembersCard(_ pool: PhotoHubAPIClient.StoragePoolInfo, members: [PhotoHubAPIClient.StoragePoolMember]) -> some View {
        cardContainer {
            Text("Pool Members (\(members.count))")
                .font(.subheadline.weight(.bold))
                .foregroundColor(PhotoHubPalette.ink)

            ForEach(members) { member in
                HStack(spacing: 10) {
                    Circle()
                        .fill(PhotoHubPalette.orange.opacity(0.16))
                        .frame(width: 36, height: 36)
                        .overlay(
                            Text(String(member.resolvedName.prefix(1)).uppercased())
                                .font(.subheadline.weight(.heavy))
                                .foregroundColor(PhotoHubPalette.orange)
                        )

                    VStack(alignment: .leading, spacing: 2) {
                        Text(member.resolvedName)
                            .font(.subheadline.weight(.bold))
                            .foregroundColor(PhotoHubPalette.ink)
                            .lineLimit(1)
                        if let email = member.email, !email.isEmpty {
                            Text(email)
                                .font(.caption2)
                                .foregroundColor(PhotoHubPalette.muted)
                                .lineLimit(1)
                        }
                        HStack(spacing: 6) {
                            Text("\(formatBytes(member.usedBytes)) used")
                                .font(.caption2.monospacedDigit())
                                .foregroundColor(PhotoHubPalette.muted)
                            Text(member.personalCapBytes.map { "Cap: \(formatBytes($0))" } ?? "Unlimited")
                                .font(.caption2.weight(.bold))
                                .foregroundColor(PhotoHubPalette.orange)
                        }
                    }

                    Spacer(minLength: 4)

                    Menu {
                        Button {
                            if let cap = member.personalCapBytes, cap > 0 {
                                editCapMode = .custom
                                editCapGbText = String(format: "%.1f", Double(cap) / bytesPerGB)
                            } else {
                                editCapMode = .unlimited
                                editCapGbText = ""
                            }
                            editingMember = member
                        } label: {
                            Label("Edit Cap", systemImage: "slider.horizontal.3")
                        }
                        Button(role: .destructive) {
                            memberToRemove = member
                        } label: {
                            Label("Remove", systemImage: "person.badge.minus")
                        }
                    } label: {
                        Image(systemName: "ellipsis.circle.fill")
                            .font(.title3)
                            .foregroundColor(PhotoHubPalette.muted)
                    }
                }
                .padding(.vertical, 4)
            }
        }
    }

    // MARK: - Member View (Strict Privacy: Zero Other Members' Names/Emails)

    private func memberControlsCard(_ pool: PhotoHubAPIClient.StoragePoolInfo) -> some View {
        cardContainer {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Membership")
                        .font(.subheadline.weight(.bold))
                        .foregroundColor(PhotoHubPalette.ink)
                    Text(
                        pool.personalCapBytes.map { "Your personal cap: \(formatBytes($0))" }
                            ?? "Shared pool · No personal cap"
                    )
                    .font(.caption)
                    .foregroundColor(PhotoHubPalette.muted)
                }
                Spacer()
                Button("Leave Pool") {
                    showLeaveConfirm = true
                }
                .font(.caption.weight(.bold))
                .foregroundColor(PhotoHubPalette.rose)
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(PhotoHubPalette.rose.opacity(0.12), in: Capsule())
                .disabled(isWorking)
            }
        }
    }

    // MARK: - Join with Invite Link

    private var joinWithLinkCard: some View {
        cardContainer {
            Text("Join a Friend's Pool")
                .font(.subheadline.weight(.bold))
                .foregroundColor(PhotoHubPalette.ink)
            Text("Have an invite link from a friend? Paste it below to share their cloud storage space.")
                .font(.caption)
                .foregroundColor(PhotoHubPalette.muted)

            TextField("Paste invite link or token…", text: $joinLinkInput)
                .textInputAutocapitalization(.never)
                .compatibleAutocorrectionDisabled()
                .textFieldStyle(.roundedBorder)

            Button {
                Task { await joinWithInput() }
            } label: {
                HStack(spacing: 6) {
                    if isWorking { ProgressView().tint(PhotoHubPalette.deepOrange) }
                    Image(systemName: "link")
                    Text("Join Pool")
                }
                .frame(maxWidth: .infinity)
            }
            .buttonStyle(PhotoHubSoftButtonStyle())
            .disabled(isWorking || joinLinkInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
    }

    // MARK: - Edit Cap Sheet

    private func editCapSheet(member: PhotoHubAPIClient.StoragePoolMember) -> some View {
        let maxBytes = (pool?.effectivePoolFreeBytes ?? 0) + max(0, member.usedBytes)
        let maxGb = Double(maxBytes) / bytesPerGB
        let validation = validateCapInput(mode: editCapMode, text: editCapGbText, maxBytes: maxBytes)

        return NavigationView {
            VStack(alignment: .leading, spacing: 14) {
                Text("Storage Cap for \(member.resolvedName)")
                    .font(.headline.weight(.bold))
                Text(String(format: "Available limit: up to %.1f GB", maxGb))
                    .font(.caption)
                    .foregroundColor(PhotoHubPalette.muted)

                Picker("Cap Mode", selection: $editCapMode) {
                    ForEach(CapMode.allCases, id: \.self) { mode in
                        Text(mode.rawValue).tag(mode)
                    }
                }
                .pickerStyle(.segmented)

                if editCapMode == .custom {
                    TextField(String(format: "Cap in GB (max %.1f)", maxGb), text: $editCapGbText)
                        .keyboardType(.decimalPad)
                        .textFieldStyle(.roundedBorder)
                }

                if let err = validation.error {
                    Text(err)
                        .font(.caption.weight(.semibold))
                        .foregroundColor(PhotoHubPalette.rose)
                }

                Spacer()

                Button {
                    Task {
                        await saveMemberCap(member: member, capBytes: validation.bytes)
                    }
                } label: {
                    Text("Save Cap").frame(maxWidth: .infinity)
                }
                .buttonStyle(PhotoHubPrimaryButtonStyle())
                .disabled(isWorking || validation.error != nil)
            }
            .padding(20)
            .navigationTitle("Edit Storage Cap")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { editingMember = nil }
                }
            }
        }
    }

    // MARK: - Helpers & Actions

    @ViewBuilder
    private func cardContainer<Content: View>(@ViewBuilder content: () -> Content) -> some View {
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

    private func inlineBanner(text: String, isError: Bool) -> some View {
        let color = isError ? PhotoHubPalette.rose : PhotoHubPalette.mint
        return HStack(spacing: 8) {
            Image(systemName: isError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                .foregroundColor(color)
            Text(text)
                .font(.caption.weight(.semibold))
                .foregroundColor(PhotoHubPalette.ink)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(12)
        .background(color.opacity(0.12), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    private func validateCapInput(mode: CapMode, text: String, maxBytes: Int64) -> (bytes: Int64?, error: String?) {
        if mode == .unlimited { return (nil, nil) }
        guard maxBytes > 0 else {
            return (nil, "No free storage available to allocate a custom cap.")
        }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let gb = Double(trimmed), gb.isFinite, gb > 0 else {
            return (nil, "Enter a cap greater than 0 GB.")
        }
        let bytes = Int64((gb * bytesPerGB).rounded())
        if bytes > maxBytes {
            return (nil, String(format: "Cap exceeds available space (max %.1f GB).", Double(maxBytes) / bytesPerGB))
        }
        return (bytes, nil)
    }

    private func extractInviteToken(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if let comps = URLComponents(string: trimmed),
           let tokenItem = comps.queryItems?.first(where: { $0.name == "token" }),
           let val = tokenItem.value, !val.isEmpty {
            return val.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return trimmed
    }

    private func formatBytes(_ bytes: Int64) -> String {
        ByteCountFormatter.string(fromByteCount: max(0, bytes), countStyle: .file)
    }

    @MainActor
    private func loadPool() async {
        isLoading = true
        errorMessage = nil
        defer { isLoading = false }
        do {
            let api = PhotoHubAPIClient(settings: settings)
            let fetched = try await api.fetchStoragePool()
            pool = fetched
            if fetched.role != "member" {
                if let existing = fetched.resolvedStaticShareUrl {
                    generatedInviteUrl = existing
                } else if fetched.effectiveRemainingSlots > 0,
                          let inv = try? await api.fetchStoragePoolInvite() {
                    generatedInviteUrl = inv.shareUrl ?? "https://page.mingchun.us.ci/join-storage?token=\(inv.token)"
                }
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    @MainActor
    private func fetchStaticInvite() async {
        isWorking = true
        errorMessage = nil
        defer { isWorking = false }
        do {
            let invite = try await PhotoHubAPIClient(settings: settings).fetchStoragePoolInvite()
            generatedInviteUrl = invite.shareUrl ?? "https://page.mingchun.us.ci/join-storage?token=\(invite.token)"
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    @MainActor
    private func rotateInvite() async {
        isWorking = true
        errorMessage = nil
        toastMessage = nil
        defer { isWorking = false }
        do {
            let result = try await PhotoHubAPIClient(settings: settings).rotateStoragePoolInvite()
            generatedInviteUrl = result.invite.shareUrl ?? "https://page.mingchun.us.ci/join-storage?token=\(result.invite.token)"
            if let updated = result.pool {
                pool = updated
            }
            toastMessage = "Static link reset. Old link revoked."
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    @MainActor
    private func createInvite(capBytes: Int64?) async {
        isWorking = true
        errorMessage = nil
        toastMessage = nil
        defer { isWorking = false }
        do {
            let invite = try await PhotoHubAPIClient(settings: settings).createStoragePoolInvite(personalCapBytes: capBytes)
            generatedInviteUrl = invite.shareUrl ?? "https://page.mingchun.us.ci/join-storage?token=\(invite.token)"
            toastMessage = "Static invite link ready."
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    @MainActor
    private func joinWithInput() async {
        let token = extractInviteToken(joinLinkInput)
        guard !token.isEmpty else {
            errorMessage = "Paste a valid invite link or token first."
            return
        }
        isWorking = true
        errorMessage = nil
        toastMessage = nil
        defer { isWorking = false }
        do {
            let res = try await PhotoHubAPIClient(settings: settings).joinStoragePool(token: token)
            joinLinkInput = ""
            if let updated = res.pool {
                pool = updated
            } else {
                await loadPool()
            }
            toastMessage = (res.alreadyMember == true)
                ? "You are already a member of \(res.ownerName ?? "this") storage pool."
                : "Joined \(res.ownerName ?? "shared") storage pool!"
            if let who = try? await PhotoHubAPIClient(settings: settings).whoami(), let s = who.storage {
                settings.serverStorage = s
            }
        } catch {
            // Preserves exact server message such as "You cannot access admin-only storage node."
            errorMessage = error.localizedDescription
        }
    }

    @MainActor
    private func saveMemberCap(member: PhotoHubAPIClient.StoragePoolMember, capBytes: Int64?) async {
        isWorking = true
        errorMessage = nil
        toastMessage = nil
        defer { isWorking = false }
        do {
            pool = try await PhotoHubAPIClient(settings: settings).updateStoragePoolMemberCap(
                userId: member.userId,
                personalCapBytes: capBytes
            )
            editingMember = nil
            toastMessage = "Storage cap updated."
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    @MainActor
    private func removeMember(_ member: PhotoHubAPIClient.StoragePoolMember) async {
        isWorking = true
        errorMessage = nil
        toastMessage = nil
        defer { isWorking = false }
        do {
            pool = try await PhotoHubAPIClient(settings: settings).removeStoragePoolMember(userId: member.userId)
            toastMessage = "\(member.resolvedName) removed from pool."
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    @MainActor
    private func leavePool() async {
        isWorking = true
        errorMessage = nil
        toastMessage = nil
        defer { isWorking = false }
        do {
            pool = try await PhotoHubAPIClient(settings: settings).leaveStoragePool()
            toastMessage = "Left the shared storage pool."
            if let who = try? await PhotoHubAPIClient(settings: settings).whoami(), let s = who.storage {
                settings.serverStorage = s
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    @MainActor
    private func presentLegacyShareSheet(_ text: String) {
        let activityVC = UIActivityViewController(activityItems: [text], applicationActivities: nil)
        guard let scene = UIApplication.shared.connectedScenes.first as? UIWindowScene,
              let root = scene.windows.first(where: { $0.isKeyWindow })?.rootViewController else {
            UIPasteboard.general.string = text
            toastMessage = "Link copied"
            return
        }
        var top = root
        while let presented = top.presentedViewController {
            top = presented
        }
        if let popover = activityVC.popoverPresentationController {
            popover.sourceView = top.view
            popover.sourceRect = CGRect(x: top.view.bounds.midX, y: top.view.bounds.midY, width: 1, height: 1)
            popover.permittedArrowDirections = []
        }
        top.present(activityVC, animated: true)
    }
}
