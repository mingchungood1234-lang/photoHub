import AuthenticationServices
import SwiftUI

struct ContentView: View {
    @ObservedObject var settings: AppSettings
    @ObservedObject private var authService: GoogleAuthService
    @ObservedObject private var bgManager: BackgroundBackupManager
    @ObservedObject private var incomingShare: IncomingShareCoordinator
    @StateObject private var viewModel: CompressorViewModel
    @State private var selectedTab: Int = 0

    init(settings: AppSettings) {
        self.settings = settings
        self._authService = ObservedObject(wrappedValue: GoogleAuthService.shared)
        self._bgManager = ObservedObject(wrappedValue: BackgroundBackupManager.shared)
        self._incomingShare = ObservedObject(wrappedValue: IncomingShareCoordinator.shared)
        _viewModel = StateObject(wrappedValue: CompressorViewModel(settings: settings))
    }

    var body: some View {
        Group {
            if !settings.hasCompletedOnboarding {
                OnboardingView(settings: settings)
                    .transition(.opacity)
            } else if settings.isSignedIn {
                TabView(selection: $selectedTab) {
                    LibraryView(viewModel: viewModel)
                        .tabItem {
                            Label("Backup", systemImage: "photo.stack.fill")
                        }
                        .tag(0)

                    ServerGalleryView(settings: settings)
                        .tabItem {
                            Label("Cloud", systemImage: "cloud.fill")
                        }
                        .tag(1)

                    SettingsView(settings: settings)
                        .tabItem {
                            Label("Settings", systemImage: "slider.horizontal.3")
                        }
                        .tag(2)
                }
                .tint(PhotoHubPalette.orange)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .ignoresSafeArea(.keyboard, edges: .bottom)
                .onAppear {
                    Task {
                        await authService.refreshGatewayRouteAndStorage(settings: settings)
                    }
                    LocalProxySyncManager.shared.syncFromServerOnLaunch(settings: settings)
                    if bgManager.pendingOpenCleanupFromNotification {
                        openDeletePromptFromNotification()
                    }
                }
                .onReceive(NotificationCenter.default.publisher(for: .photoHubOpenCleanupPrompt)) { _ in
                    openDeletePromptFromNotification()
                }
                .onChange(of: bgManager.pendingOpenCleanupFromNotification) { pending in
                    if pending {
                        openDeletePromptFromNotification()
                    }
                }
                .sheet(isPresented: $incomingShare.showingInAppPicker) {
                    MultiPhotoPickerSheet(
                        selectionLimit: 25,
                        skipCopyIfTracked: true,
                        onPickPending: { pending in
                            incomingShare.showingInAppPicker = false
                            incomingShare.enqueuePickerSelections(pending)
                        },
                        onPickBatch: { picked in
                            incomingShare.showingInAppPicker = false
                            incomingShare.enqueuePickedResults(picked)
                        },
                        onCancel: {
                            incomingShare.showingInAppPicker = false
                        }
                    )
                }
            } else {
                GoogleSignInGateView(settings: settings, authService: authService)
            }
        }
        .onOpenURL { url in
            incomingShare.handleIncomingURL(url)
        }
        .sheet(item: $incomingShare.activeSession, onDismiss: {
            incomingShare.handleSheetDismissed()
        }) { session in
            ShareOriginalOverlaySheet(
                session: session,
                settings: settings,
                coordinator: incomingShare
            )
        }
    }

    private func openDeletePromptFromNotification() {
        selectedTab = 0
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 350_000_000)
            viewModel.handleNotificationOpenCleanup()
        }
    }
}

private struct GoogleSignInGateView: View {
    @ObservedObject var settings: AppSettings
    @ObservedObject var authService: GoogleAuthService
    @State private var appeared = false
    @State private var showServerEditor = false
    @State private var gatewayURLDraft = ""
    @State private var isTestingGateway = false
    @State private var gatewayMessage: String?
    @State private var gatewayMessageIsError = false

    var body: some View {
        ZStack {
            PhotoHubPalette.sunriseBackdrop.ignoresSafeArea()

            VStack(spacing: 28) {
                Spacer()

                VStack(spacing: 16) {
                    SunnyMascotView(
                        mood: authService.isAuthenticating ? .uploading : .happy,
                        size: 132
                    )
                    .scaleEffect(appeared ? 1.0 : 0.85)
                    .opacity(appeared ? 1.0 : 0.0)

                    Text("photoHub")
                        .font(.system(size: 36, weight: .heavy, design: .rounded))
                        .foregroundColor(PhotoHubPalette.ink)

                    HStack(spacing: 8) {
                        WarmStatPill(icon: "icloud.and.arrow.up", text: "Backup", tint: PhotoHubPalette.orange)
                        WarmStatPill(icon: "sparkles", text: "Compress", tint: PhotoHubPalette.warmAmber)
                        WarmStatPill(icon: "checkmark.seal.fill", text: "Free", tint: PhotoHubPalette.mint)
                    }
                }

                Spacer()

                VStack(spacing: 12) {
                    Button {
                        Task { await authService.signInWithGoogle(settings: settings) }
                    } label: {
                        HStack(spacing: 10) {
                            if authService.isAuthenticating {
                                ProgressView()
                                    .tint(.white)
                            } else {
                                Image(systemName: "g.circle.fill")
                                    .font(.title3)
                            }
                            Text(authService.isAuthenticating ? "Signing in…" : "Continue with Google")
                                .font(.headline.weight(.bold))
                        }
                        .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(PhotoHubPrimaryButtonStyle())
                    .disabled(authService.isAuthenticating || settings.gatewayURL == nil)

                    SignInWithAppleButton(.continue) { request in
                        request.requestedScopes = [.fullName, .email]
                    } onCompletion: { result in
                        switch result {
                        case .success(let auth):
                            guard let credential = auth.credential as? ASAuthorizationAppleIDCredential,
                                  let tokenData = credential.identityToken,
                                  let tokenStr = String(data: tokenData, encoding: .utf8) else {
                                authService.errorMessage = "Could not read Apple identity token."
                                return
                            }
                            let fullName = [credential.fullName?.givenName, credential.fullName?.familyName]
                                .compactMap { $0 }
                                .joined(separator: " ")
                            Task {
                                await authService.signInWithApple(
                                    identityToken: tokenStr,
                                    fullName: fullName.isEmpty ? nil : fullName,
                                    settings: settings
                                )
                            }
                        case .failure(let err):
                            let nsErr = err as NSError
                            if nsErr.code != ASAuthorizationError.canceled.rawValue {
                                authService.errorMessage = err.localizedDescription
                            }
                        }
                    }
                    .signInWithAppleButtonStyle(.black)
                    .frame(height: 50)
                    .clipShape(Capsule())
                    .disabled(authService.isAuthenticating || settings.gatewayURL == nil)

                    if let errorMessage = authService.errorMessage, !errorMessage.isEmpty {
                        Text(errorMessage)
                            .font(.caption)
                            .foregroundColor(PhotoHubPalette.rose)
                            .multilineTextAlignment(.center)
                    }

                    if settings.gatewayURL == nil {
                        Text("Server URL not configured")
                            .font(.caption)
                            .foregroundColor(PhotoHubPalette.orange)
                    }

                    Button {
                        withAnimation(.easeInOut(duration: 0.2)) {
                            showServerEditor.toggle()
                            if showServerEditor && gatewayURLDraft.isEmpty {
                                gatewayURLDraft = settings.activeGatewayDisplayString
                            }
                        }
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "network")
                                .font(.caption2.weight(.bold))
                            Text(showServerEditor ? "Hide Server Settings" : "Change Server")
                                .font(.caption.weight(.bold))
                        }
                        .foregroundColor(PhotoHubPalette.muted)
                    }
                    .buttonStyle(.plain)
                    .padding(.top, 4)

                    if showServerEditor {
                        VStack(alignment: .leading, spacing: 8) {
                            TextField("https://photohub.yourdomain.com", text: $gatewayURLDraft)
                                .font(.caption.monospaced())
                                .autocapitalization(.none)
                                .disableAutocorrection(true)
                                .keyboardType(.URL)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 9)
                                .background(PhotoHubPalette.card, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                                        .stroke(PhotoHubPalette.cardBorder, lineWidth: 1)
                                )

                            HStack(spacing: 8) {
                                Button {
                                    Task { await testAndSaveSignInGateway() }
                                } label: {
                                    Text(isTestingGateway ? "Testing…" : "Test & Save")
                                        .font(.caption.weight(.bold))
                                        .frame(maxWidth: .infinity)
                                        .padding(.vertical, 8)
                                }
                                .buttonStyle(PhotoHubPrimaryButtonStyle())
                                .disabled(isTestingGateway || gatewayURLDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                                Button("Reset") {
                                    settings.resetGatewayURLToDefault()
                                    gatewayURLDraft = settings.activeGatewayDisplayString
                                    gatewayMessageIsError = false
                                    gatewayMessage = "Reset to default server."
                                }
                                .font(.caption.weight(.bold))
                                .buttonStyle(PhotoHubSoftButtonStyle())
                                .disabled(isTestingGateway || !settings.hasCustomGatewayOverride)
                            }

                            if let gatewayMessage, !gatewayMessage.isEmpty {
                                Text(gatewayMessage)
                                    .font(.caption2)
                                    .foregroundColor(gatewayMessageIsError ? PhotoHubPalette.rose : PhotoHubPalette.mint)
                            }
                        }
                        .padding(12)
                        .background(PhotoHubPalette.card.opacity(0.8), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    }
                }
                .padding(.horizontal, 28)
                .padding(.bottom, 32)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .onAppear {
            gatewayURLDraft = settings.activeGatewayDisplayString
            withAnimation(.spring(response: 0.55, dampingFraction: 0.72)) {
                appeared = true
            }
        }
    }

    private func testAndSaveSignInGateway() async {
        gatewayMessage = nil
        gatewayMessageIsError = false
        guard let candidateURL = AppSettings.validateGatewayURL(gatewayURLDraft) else {
            gatewayMessageIsError = true
            gatewayMessage = "Enter a valid https:// server URL."
            return
        }
        isTestingGateway = true
        defer { isTestingGateway = false }
        do {
            let client = PhotoHubAPIClient(settings: settings)
            let cfg = try await client.testGatewayConnection(to: candidateURL)
            let target = (cfg.gatewayUrl?.isEmpty == false ? cfg.gatewayUrl! : candidateURL.absoluteString)
            settings.updateGatewayURL(target, resetNodeIfChanged: true)
            gatewayURLDraft = settings.activeGatewayDisplayString
            gatewayMessageIsError = false
            gatewayMessage = "Connected to \(candidateURL.host ?? target)."
        } catch {
            gatewayMessageIsError = true
            gatewayMessage = "Unreachable: \(error.localizedDescription)"
        }
    }
}
