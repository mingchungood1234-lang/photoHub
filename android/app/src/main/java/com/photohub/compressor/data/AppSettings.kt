package com.photohub.compressor.data

import android.content.Context
import android.content.SharedPreferences
import com.photohub.compressor.BuildConfig
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import java.net.URI

enum class BackupStorageMode(
    val rawValue: String,
    val title: String,
    val shortTitle: String,
    val subtitle: String
) {
    OPTIMIZE_STORAGE(
        rawValue = "optimize_storage",
        title = "Free Up Phone Space",
        shortTitle = "Free Up Space",
        subtitle = "Saves a tiny compressed proxy to Gallery so originals can be deleted to free space."
    ),
    BACKUP_ONLY(
        rawValue = "backup_only",
        title = "Backup Only",
        shortTitle = "Backup Only",
        subtitle = "Backs up originals to your server and keeps them untouched on your phone."
    );

    companion object {
        fun fromRaw(raw: String?): BackupStorageMode =
            entries.firstOrNull { it.rawValue == raw } ?: OPTIMIZE_STORAGE
    }
}

enum class ProxyResolutionPreset(
    val maxPixelSize: Int,
    val title: String,
    val resolutionHint: String
) {
    AUTO_SMART(0, "Auto", "Auto · 720p"),
    P480(854, "480p", "480p · 854 px"),
    P720(1280, "720p", "720p · 1280 px"),
    P1080(1920, "1080p", "1080p · 1920 px"),
    P1440(2560, "1440p", "1440p · 2560 px");

    companion object {
        fun fromStoredPixels(px: Int): ProxyResolutionPreset = when {
            px <= 0 -> AUTO_SMART
            px <= 960 -> P480
            px <= 1440 -> P720
            px <= 2100 -> P1080
            else -> P1440
        }
    }
}

enum class ProxyDetailPreset(
    val qualityValue: Float,
    val title: String
) {
    COMPACT(0.50f, "Smallest"),
    BALANCED(0.68f, "Balance"),
    HIGH_DETAIL(0.85f, "High");

    companion object {
        fun fromStoredQuality(q: Float): ProxyDetailPreset = when {
            q < 0.59f -> COMPACT
            q <= 0.77f -> BALANCED
            else -> HIGH_DETAIL
        }
    }
}

data class AppSettingsState(
    val authToken: String = "",
    val assignedServerUrl: String = "",
    val assignedNodeId: String = "primary",
    val userEmail: String = "",
    val userName: String = "",
    val userFolder: String = "",
    val serverStorage: ServerStorageInfo? = null,
    val serverS3Enabled: Boolean = false,
    val userPlan: String = "free",
    val backupStorageMode: BackupStorageMode = BackupStorageMode.OPTIMIZE_STORAGE,
    val hasCompletedOnboarding: Boolean = false,
    val hasSeenTrashPrePrompt: Boolean = false,
    val hasCompletedTestRun: Boolean = false,
    val proxyFormat: ProxyFormat = ProxyFormat.HEIC,
    val proxyMaxPixelSize: Int = 0,
    val proxyQuality: Float = 0.72f,
    val keepLocalProxyInPhotos: Boolean = true,
    val nightlyAutoBackupEnabled: Boolean = true,
    val wifiOnlyBackup: Boolean = false,
    val notifyWhenBackgroundUploadFinishes: Boolean = true,
    val silentAutoDeleteOriginals: Boolean = false,
    val candidateSortMode: CandidateSortMode = CandidateSortMode.LARGEST_VIDEOS_FIRST,
    val cachedServerSpaceSavedBytes: Long = 0L,
    val cachedServerProxiedCount: Int = 0,
    val serverGatewayUrl: String = "",
    val customServerUrl: String = ""
) {
    val uploadMode: UploadMode
        get() = if (serverS3Enabled) UploadMode.S3_PRESIGNED else UploadMode.DIRECT_VPS

    val planDisplayName: String
        get() = when (userPlan.lowercase()) {
            "plus" -> "Plus"
            "pro" -> "Pro"
            "ultra" -> "Ultra"
            "payg" -> "Pay-As-You-Go"
            "custom", "unlimited" -> "Custom"
            else -> "Free"
        }
    val effectiveSpaceSavedBytes: Long
        get() = (serverStorage?.authoritativeSpaceSavedBytes ?: cachedServerSpaceSavedBytes).coerceAtLeast(0L)

    val isSignedIn: Boolean
        get() = authToken.trim().isNotEmpty()

    val isBackupOnlyMode: Boolean
        get() = backupStorageMode == BackupStorageMode.BACKUP_ONLY

    val gatewayUrl: String?
        get() = (if (BuildConfig.DEBUG) normalizeUrl(customServerUrl, defaultScheme = "https") else null)
            ?: validateServerGatewayUrl(serverGatewayUrl)
            ?: normalizeUrl(BuildConfig.DEFAULT_GATEWAY_URL, defaultScheme = "https")
            ?: normalizeUrl(BuildConfig.PHOTOHUB_GATEWAY_URL, defaultScheme = "https")

    val isUsingCustomServer: Boolean
        get() = BuildConfig.DEBUG && normalizeUrl(customServerUrl, defaultScheme = "https") != null

    val normalizedBaseUrl: String?
        get() = normalizeUrl(assignedServerUrl, defaultScheme = "http") ?: gatewayUrl

    val apiKeyCacheScope: String
        get() = when {
            userFolder.isNotEmpty() -> userFolder
            userEmail.isNotEmpty() -> userEmail
            else -> authToken
        }

    companion object {
        /** Optional owner-hosted read-only bootstrap JSON URL (disabled when empty). */
        const val BOOTSTRAP_CONFIG_URL: String = ""

        fun validateServerGatewayUrl(raw: String?): String? {
            val trimmed = raw?.trim()?.trimEnd('/') ?: ""
            if (trimmed.isEmpty()) return null
            return try {
                val uri = URI(trimmed)
                val scheme = uri.scheme?.lowercase() ?: return null
                val host = uri.host?.lowercase() ?: return null
                if (scheme == "https" && host.isNotBlank()) trimmed else null
            } catch (_: Exception) {
                null
            }
        }

        fun normalizeUrl(raw: String?, defaultScheme: String = "https"): String? {
            val trimmed = raw?.trim()?.trimEnd('/') ?: ""
            if (trimmed.isEmpty()) return null
            val candidate = if (
                trimmed.startsWith("http://", ignoreCase = true) ||
                trimmed.startsWith("https://", ignoreCase = true)
            ) {
                trimmed
            } else {
                "$defaultScheme://$trimmed"
            }
            return try {
                val uri = URI(candidate)
                if (uri.host.isNullOrBlank()) null else candidate
            } catch (_: Exception) {
                null
            }
        }
    }
}

class AppSettings private constructor(context: Context) {
    private val appContext = context.applicationContext
    private val prefs: SharedPreferences =
        appContext.getSharedPreferences("photohub_app_settings", Context.MODE_PRIVATE)

    private object SessionKeys {
        const val AUTH_TOKEN = "sessionToken"
        const val ASSIGNED_SERVER_URL = "assignedServerURL"
        const val ASSIGNED_NODE_ID = "assignedNodeId"
        const val USER_EMAIL = "userEmail"
        const val USER_NAME = "userName"
        const val USER_FOLDER = "userFolder"
        val all = listOf(
            AUTH_TOKEN,
            ASSIGNED_SERVER_URL,
            ASSIGNED_NODE_ID,
            USER_EMAIL,
            USER_NAME,
            USER_FOLDER
        )
    }

    private object PrefKeys {
        const val BACKUP_STORAGE_MODE = "backupStorageMode"
        const val HAS_COMPLETED_ONBOARDING = "hasCompletedOnboarding"
        const val HAS_SEEN_TRASH_PRE_PROMPT = "hasSeenTrashPrePrompt"
        const val HAS_COMPLETED_TEST_RUN = "hasCompletedTestRun"
        const val SERVER_S3_ENABLED = "serverS3Enabled"
        const val USER_PLAN = "userPlan"
        const val PROXY_FORMAT = "proxyFormat"
        const val PROXY_MAX_PX = "proxyMaxPixelSize"
        const val PROXY_QUALITY = "proxyQuality"
        const val KEEP_LOCAL_PROXY = "keepLocalProxyInPhotos"
        const val NIGHTLY_BACKUP = "nightlyAutoBackupEnabled"
        const val WIFI_ONLY_BACKUP = "wifiOnlyBackup"
        const val NOTIFY_ON_FINISH = "notifyWhenBackgroundUploadFinishes"
        const val SILENT_AUTO_DELETE = "silentAutoDeleteOriginals"
        const val SORT_MODE = "candidateSortMode"
        const val CACHED_SERVER_SPACE_SAVED = "cachedServerSpaceSavedBytes"
        const val CACHED_SERVER_PROXIED_COUNT = "cachedServerProxiedCount"
        const val SERVER_GATEWAY_URL = "photohub_server_gateway_url"
        const val CUSTOM_SERVER_URL = "photohub_custom_server_url"
        const val LAST_CLIENT_CONFIG_SYNC_MS = "photohub_last_client_config_sync_ms"
    }

    private val _state = MutableStateFlow(loadInitialState())
    val state: StateFlow<AppSettingsState> = _state.asStateFlow()

    val current: AppSettingsState
        get() = _state.value

    val pinnedCertHashes: List<String>
        get() = BuildConfig.PHOTOHUB_PINNED_CERT_SHA256
            .split(',', ';', ' ')
            .map { it.trim() }
            .filter { it.isNotEmpty() }

    private fun loadInitialState(): AppSettingsState = AppSettingsState(
        authToken = SecureTokenStore.get(appContext, SessionKeys.AUTH_TOKEN).orEmpty(),
        assignedServerUrl = SecureTokenStore.get(appContext, SessionKeys.ASSIGNED_SERVER_URL).orEmpty(),
        assignedNodeId = SecureTokenStore.get(appContext, SessionKeys.ASSIGNED_NODE_ID)?.ifBlank { "primary" } ?: "primary",
        userEmail = SecureTokenStore.get(appContext, SessionKeys.USER_EMAIL).orEmpty(),
        userName = SecureTokenStore.get(appContext, SessionKeys.USER_NAME).orEmpty(),
        userFolder = SecureTokenStore.get(appContext, SessionKeys.USER_FOLDER).orEmpty(),
        serverS3Enabled = prefs.getBoolean(PrefKeys.SERVER_S3_ENABLED, false),
        userPlan = prefs.getString(PrefKeys.USER_PLAN, "free").orEmpty().ifBlank { "free" },
        backupStorageMode = BackupStorageMode.fromRaw(
            prefs.getString(PrefKeys.BACKUP_STORAGE_MODE, BackupStorageMode.OPTIMIZE_STORAGE.rawValue)
        ),
        hasCompletedOnboarding = prefs.getBoolean(PrefKeys.HAS_COMPLETED_ONBOARDING, false),
        hasSeenTrashPrePrompt = prefs.getBoolean(PrefKeys.HAS_SEEN_TRASH_PRE_PROMPT, false),
        hasCompletedTestRun = prefs.getBoolean(PrefKeys.HAS_COMPLETED_TEST_RUN, false),
        proxyFormat = ProxyFormat.fromRaw(prefs.getString(PrefKeys.PROXY_FORMAT, ProxyFormat.HEIC.rawValue)),
        proxyMaxPixelSize = prefs.getInt(PrefKeys.PROXY_MAX_PX, 0),
        proxyQuality = prefs.getFloat(PrefKeys.PROXY_QUALITY, 0.72f),
        keepLocalProxyInPhotos = BackupStorageMode.fromRaw(
            prefs.getString(PrefKeys.BACKUP_STORAGE_MODE, BackupStorageMode.OPTIMIZE_STORAGE.rawValue)
        ) == BackupStorageMode.OPTIMIZE_STORAGE,
        nightlyAutoBackupEnabled = prefs.getBoolean(PrefKeys.NIGHTLY_BACKUP, true),
        wifiOnlyBackup = prefs.getBoolean(PrefKeys.WIFI_ONLY_BACKUP, false),
        notifyWhenBackgroundUploadFinishes = prefs.getBoolean(PrefKeys.NOTIFY_ON_FINISH, true),
        silentAutoDeleteOriginals = prefs.getBoolean(PrefKeys.SILENT_AUTO_DELETE, false),
        cachedServerSpaceSavedBytes = prefs.getLong(PrefKeys.CACHED_SERVER_SPACE_SAVED, 0L).coerceAtLeast(0L),
        cachedServerProxiedCount = prefs.getInt(PrefKeys.CACHED_SERVER_PROXIED_COUNT, 0).coerceAtLeast(0),
        candidateSortMode = CandidateSortMode.fromRaw(
            prefs.getString(PrefKeys.SORT_MODE, CandidateSortMode.LARGEST_VIDEOS_FIRST.rawValue)
        ),
        serverGatewayUrl = prefs.getString(PrefKeys.SERVER_GATEWAY_URL, "").orEmpty().trim().trimEnd('/'),
        customServerUrl = if (BuildConfig.DEBUG) {
            prefs.getString(PrefKeys.CUSTOM_SERVER_URL, "").orEmpty().trim().trimEnd('/')
        } else {
            ""
        }
    )

    fun applyGoogleSession(
        token: String,
        serverUrl: String,
        nodeId: String?,
        email: String,
        name: String,
        folderName: String
    ) {
        val cleanToken = token.trim()
        val cleanServer = serverUrl.trim().trimEnd('/')
        val cleanNode = (nodeId ?: "primary").trim().ifEmpty { "primary" }
        val cleanEmail = email.trim()
        val cleanName = name.trim()
        val cleanFolder = folderName.trim()

        SecureTokenStore.set(appContext, SessionKeys.AUTH_TOKEN, cleanToken)
        SecureTokenStore.set(appContext, SessionKeys.ASSIGNED_SERVER_URL, cleanServer)
        SecureTokenStore.set(appContext, SessionKeys.ASSIGNED_NODE_ID, cleanNode)
        SecureTokenStore.set(appContext, SessionKeys.USER_EMAIL, cleanEmail)
        SecureTokenStore.set(appContext, SessionKeys.USER_NAME, cleanName)
        SecureTokenStore.set(appContext, SessionKeys.USER_FOLDER, cleanFolder)

        _state.update {
            it.copy(
                authToken = cleanToken,
                assignedServerUrl = cleanServer,
                assignedNodeId = cleanNode,
                userEmail = cleanEmail,
                userName = cleanName,
                userFolder = cleanFolder
            )
        }
    }

    fun updateResolvedNode(
        serverUrl: String,
        nodeId: String?,
        folderName: String?,
        email: String?,
        name: String?,
        refreshedToken: String? = null
    ) {
        val cleanServer = serverUrl.trim().trimEnd('/')
        val cleanToken = refreshedToken?.trim().orEmpty()
        _state.update { prev ->
            var nextToken = prev.authToken
            var nextServer = prev.assignedServerUrl
            var nextNode = prev.assignedNodeId
            var nextFolder = prev.userFolder
            var nextEmail = prev.userEmail
            var nextName = prev.userName

            var scopeChanged = false
            if (cleanToken.isNotEmpty() && cleanToken != prev.authToken) {
                SecureTokenStore.set(appContext, SessionKeys.AUTH_TOKEN, cleanToken)
                nextToken = cleanToken
            }
            if (cleanServer.isNotEmpty() && cleanServer != prev.assignedServerUrl) {
                SecureTokenStore.set(appContext, SessionKeys.ASSIGNED_SERVER_URL, cleanServer)
                nextServer = cleanServer
                scopeChanged = true
            }
            if (!nodeId.isNullOrBlank() && nodeId != prev.assignedNodeId) {
                SecureTokenStore.set(appContext, SessionKeys.ASSIGNED_NODE_ID, nodeId)
                nextNode = nodeId
            }
            if (folderName != null && folderName != prev.userFolder) {
                SecureTokenStore.set(appContext, SessionKeys.USER_FOLDER, folderName)
                nextFolder = folderName
                scopeChanged = true
            }
            if (!email.isNullOrBlank() && email != prev.userEmail) {
                SecureTokenStore.set(appContext, SessionKeys.USER_EMAIL, email)
                nextEmail = email
                scopeChanged = true
            }
            if (!name.isNullOrBlank() && name != prev.userName) {
                SecureTokenStore.set(appContext, SessionKeys.USER_NAME, name)
                nextName = name
            }
            if (scopeChanged) {
                prefs.edit()
                    .remove(PrefKeys.CACHED_SERVER_SPACE_SAVED)
                    .remove(PrefKeys.CACHED_SERVER_PROXIED_COUNT)
                    .apply()
            }
            prev.copy(
                authToken = nextToken,
                assignedServerUrl = nextServer,
                assignedNodeId = nextNode,
                userFolder = nextFolder,
                userEmail = nextEmail,
                userName = nextName,
                cachedServerSpaceSavedBytes = if (scopeChanged) 0L else prev.cachedServerSpaceSavedBytes,
                cachedServerProxiedCount = if (scopeChanged) 0 else prev.cachedServerProxiedCount
            )
        }
    }

    fun updateServerStorage(storage: ServerStorageInfo?) {
        if (storage != null) {
            val saved = storage.authoritativeSpaceSavedBytes?.coerceAtLeast(0L)
            val count = storage.proxiedItemCount?.coerceAtLeast(0)
            if (saved != null || count != null) {
                prefs.edit().apply {
                    if (saved != null) putLong(PrefKeys.CACHED_SERVER_SPACE_SAVED, saved)
                    if (count != null) putInt(PrefKeys.CACHED_SERVER_PROXIED_COUNT, count)
                }.apply()
            }
            _state.update {
                it.copy(
                    serverStorage = storage,
                    cachedServerSpaceSavedBytes = saved ?: it.cachedServerSpaceSavedBytes,
                    cachedServerProxiedCount = count ?: it.cachedServerProxiedCount
                )
            }
        } else {
            _state.update { it.copy(serverStorage = null) }
        }
    }

    fun addIncrementalSpaceSavedBytes(deltaBytes: Long) {
        if (deltaBytes <= 0L) return
        val nextSaved = (_state.value.cachedServerSpaceSavedBytes + deltaBytes).coerceAtLeast(0L)
        val nextCount = (_state.value.cachedServerProxiedCount + 1).coerceAtLeast(0)
        prefs.edit()
            .putLong(PrefKeys.CACHED_SERVER_SPACE_SAVED, nextSaved)
            .putInt(PrefKeys.CACHED_SERVER_PROXIED_COUNT, nextCount)
            .apply()
        _state.update {
            it.copy(
                cachedServerSpaceSavedBytes = nextSaved,
                cachedServerProxiedCount = nextCount
            )
        }
    }

    fun updateServerCapabilities(storage: ServerStorageInfo?, s3Enabled: Boolean?, plan: String? = null) {
        if (storage != null) {
            updateServerStorage(storage)
        }
        val cleanPlan = plan?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
        if (s3Enabled != null || cleanPlan != null) {
            prefs.edit().apply {
                if (s3Enabled != null) putBoolean(PrefKeys.SERVER_S3_ENABLED, s3Enabled)
                if (cleanPlan != null) putString(PrefKeys.USER_PLAN, cleanPlan)
            }.apply()
            _state.update {
                it.copy(
                    serverS3Enabled = s3Enabled ?: it.serverS3Enabled,
                    userPlan = cleanPlan ?: it.userPlan
                )
            }
        }
    }

    fun signOut() {
        SecureTokenStore.clearKeys(appContext, SessionKeys.all)
        prefs.edit()
            .remove(PrefKeys.CACHED_SERVER_SPACE_SAVED)
            .remove(PrefKeys.CACHED_SERVER_PROXIED_COUNT)
            .remove(PrefKeys.USER_PLAN)
            .apply()
        _state.update {
            it.copy(
                authToken = "",
                assignedServerUrl = "",
                assignedNodeId = "primary",
                userEmail = "",
                userName = "",
                userFolder = "",
                serverStorage = null,
                userPlan = "free",
                cachedServerSpaceSavedBytes = 0L,
                cachedServerProxiedCount = 0
            )
        }
    }

    fun setCustomServerUrl(raw: String): Boolean {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) {
            prefs.edit().remove(PrefKeys.CUSTOM_SERVER_URL).apply()
            _state.update { it.copy(customServerUrl = "") }
            return true
        }
        val normalized = AppSettingsState.normalizeUrl(trimmed, defaultScheme = "https") ?: return false
        prefs.edit().putString(PrefKeys.CUSTOM_SERVER_URL, normalized).apply()
        _state.update { it.copy(customServerUrl = normalized) }
        return true
    }

    fun markTrashPrePromptSeen() {
        prefs.edit().putBoolean(PrefKeys.HAS_SEEN_TRASH_PRE_PROMPT, true).apply()
        _state.update { it.copy(hasSeenTrashPrePrompt = true) }
    }

    fun markTestRunCompleted() {
        prefs.edit().putBoolean(PrefKeys.HAS_COMPLETED_TEST_RUN, true).apply()
        _state.update { it.copy(hasCompletedTestRun = true) }
    }

    fun setBackupStorageMode(mode: BackupStorageMode) {
        val keepProxy = (mode == BackupStorageMode.OPTIMIZE_STORAGE)
        prefs.edit()
            .putString(PrefKeys.BACKUP_STORAGE_MODE, mode.rawValue)
            .putBoolean(PrefKeys.KEEP_LOCAL_PROXY, keepProxy)
            .apply()
        _state.update {
            it.copy(
                backupStorageMode = mode,
                keepLocalProxyInPhotos = keepProxy
            )
        }
    }

    fun completeOnboarding(mode: BackupStorageMode) {
        val keepProxy = (mode == BackupStorageMode.OPTIMIZE_STORAGE)
        prefs.edit()
            .putString(PrefKeys.BACKUP_STORAGE_MODE, mode.rawValue)
            .putBoolean(PrefKeys.KEEP_LOCAL_PROXY, keepProxy)
            .putBoolean(PrefKeys.HAS_COMPLETED_ONBOARDING, true)
            .apply()
        _state.update {
            it.copy(
                backupStorageMode = mode,
                hasCompletedOnboarding = true,
                keepLocalProxyInPhotos = keepProxy
            )
        }
    }

    fun setProxyFormat(format: ProxyFormat) {
        prefs.edit().putString(PrefKeys.PROXY_FORMAT, format.rawValue).apply()
        _state.update { it.copy(proxyFormat = format) }
    }

    fun setProxyMaxPixelSize(maxPx: Int) {
        prefs.edit().putInt(PrefKeys.PROXY_MAX_PX, maxPx).apply()
        _state.update { it.copy(proxyMaxPixelSize = maxPx) }
    }

    fun setProxyQuality(quality: Float) {
        val clamped = quality.coerceIn(0.4f, 0.95f)
        prefs.edit().putFloat(PrefKeys.PROXY_QUALITY, clamped).apply()
        _state.update { it.copy(proxyQuality = clamped) }
    }

    fun setKeepLocalProxyInPhotos(enabled: Boolean) {
        prefs.edit().putBoolean(PrefKeys.KEEP_LOCAL_PROXY, enabled).apply()
        _state.update { it.copy(keepLocalProxyInPhotos = enabled) }
    }

    fun setNightlyAutoBackupEnabled(enabled: Boolean) {
        prefs.edit().putBoolean(PrefKeys.NIGHTLY_BACKUP, enabled).apply()
        _state.update { it.copy(nightlyAutoBackupEnabled = enabled) }
    }

    fun setWifiOnlyBackup(enabled: Boolean) {
        prefs.edit().putBoolean(PrefKeys.WIFI_ONLY_BACKUP, enabled).apply()
        _state.update { it.copy(wifiOnlyBackup = enabled) }
    }

    fun setNotifyWhenBackgroundUploadFinishes(enabled: Boolean) {
        prefs.edit().putBoolean(PrefKeys.NOTIFY_ON_FINISH, enabled).apply()
        _state.update { it.copy(notifyWhenBackgroundUploadFinishes = enabled) }
    }

    fun setSilentAutoDeleteOriginals(enabled: Boolean) {
        prefs.edit().putBoolean(PrefKeys.SILENT_AUTO_DELETE, enabled).apply()
        _state.update { it.copy(silentAutoDeleteOriginals = enabled) }
    }

    fun setCandidateSortMode(mode: CandidateSortMode) {
        prefs.edit().putString(PrefKeys.SORT_MODE, mode.rawValue).apply()
        _state.update { it.copy(candidateSortMode = mode) }
    }

    var lastClientConfigSyncMs: Long
        get() = prefs.getLong(PrefKeys.LAST_CLIENT_CONFIG_SYNC_MS, 0L)
        set(value) {
            prefs.edit().putLong(PrefKeys.LAST_CLIENT_CONFIG_SYNC_MS, value).apply()
        }

    /**
     * Internal-only: persists an authoritative `https://` Gateway URL received from the server
     * (never exposed in Settings or Sign-In UI).
     */
    fun applyServerGatewayUrl(raw: String, resetNodeIfChanged: Boolean = false): String? {
        val validated = AppSettingsState.validateServerGatewayUrl(raw) ?: return null
        val normalized = validated.trimEnd('/')
        val previous = current.gatewayUrl?.trimEnd('/').orEmpty()
        val defaultGw = BuildConfig.DEFAULT_GATEWAY_URL.trim().trimEnd('/')
        val isSameAsDefault = defaultGw.isNotEmpty() && normalized.equals(defaultGw, ignoreCase = true)

        if (isSameAsDefault) {
            prefs.edit().remove(PrefKeys.SERVER_GATEWAY_URL).apply()
        } else {
            prefs.edit().putString(PrefKeys.SERVER_GATEWAY_URL, normalized).apply()
        }

        val shouldResetNode = resetNodeIfChanged && !normalized.equals(previous, ignoreCase = true)
        if (shouldResetNode) {
            SecureTokenStore.set(appContext, SessionKeys.ASSIGNED_SERVER_URL, normalized)
            SecureTokenStore.set(appContext, SessionKeys.ASSIGNED_NODE_ID, "primary")
        }

        _state.update {
            it.copy(
                serverGatewayUrl = if (isSameAsDefault) "" else normalized,
                assignedServerUrl = if (shouldResetNode) normalized else it.assignedServerUrl,
                assignedNodeId = if (shouldResetNode) "primary" else it.assignedNodeId
            )
        }
        return normalized
    }

    companion object {
        @Volatile
        private var instance: AppSettings? = null

        fun getInstance(context: Context): AppSettings =
            instance ?: synchronized(this) {
                instance ?: AppSettings(context).also { instance = it }
            }
    }
}
