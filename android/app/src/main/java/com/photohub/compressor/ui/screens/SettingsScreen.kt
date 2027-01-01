package com.photohub.compressor.ui.screens

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.text.format.Formatter
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.photohub.compressor.BuildConfig
import com.photohub.compressor.data.*
import com.photohub.compressor.network.PhotoHubApiClient
import com.photohub.compressor.ui.components.*
import com.photohub.compressor.ui.theme.*
import com.photohub.compressor.viewmodel.SettingsViewModel
import kotlinx.coroutines.launch
import java.net.URI
import kotlin.math.roundToInt

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SettingsScreen(
    viewModel: SettingsViewModel,
    onReplayTutorial: () -> Unit = {},
    onOpenSharedStorage: () -> Unit = {}
) {
    val context = LocalContext.current
    val uiState by viewModel.uiState.collectAsStateWithLifecycle()
    val settingsState by viewModel.settings.state.collectAsStateWithLifecycle()
    val bgState by viewModel.bgManager.state.collectAsStateWithLifecycle()

    var showAdvancedCompression by remember { mutableStateOf(false) }
    var showFormatMenu by remember { mutableStateOf(false) }
    var showResMenu by remember { mutableStateOf(false) }
    var showDetailMenu by remember { mutableStateOf(false) }
    var showClearCacheConfirm by remember { mutableStateOf(false) }
    var showDeleteAccountConfirm by remember { mutableStateOf(false) }
    var isDeletingAccount by remember { mutableStateOf(false) }
    var accountActionError by remember { mutableStateOf<String?>(null) }
    val accountScope = rememberCoroutineScope()

    val notifPermLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission()
    ) { _ ->
        viewModel.bgManager.refreshNotificationPermissionLabel()
    }

    if (showDeleteAccountConfirm) {
        AlertDialog(
            onDismissRequest = { if (!isDeletingAccount) showDeleteAccountConfirm = false },
            title = { Text("Delete Account & Cloud Data?", fontWeight = FontWeight.ExtraBold) },
            text = {
                Text("This permanently deletes your account, all cloud originals and proxies, albums, share links, and device sessions. This cannot be undone.")
            },
            confirmButton = {
                Button(
                    enabled = !isDeletingAccount,
                    colors = ButtonDefaults.buttonColors(containerColor = PhotoHubRed, contentColor = Color.White),
                    onClick = {
                        isDeletingAccount = true
                        accountActionError = null
                        accountScope.launch {
                            try {
                                PhotoHubApiClient(context, viewModel.settings).deleteAccount()
                                showDeleteAccountConfirm = false
                                viewModel.signOut()
                            } catch (err: Exception) {
                                accountActionError = err.localizedMessage ?: "Account deletion failed"
                            } finally {
                                isDeletingAccount = false
                            }
                        }
                    }
                ) {
                    Text(if (isDeletingAccount) "Deleting…" else "Delete Permanently")
                }
            },
            dismissButton = {
                TextButton(enabled = !isDeletingAccount, onClick = { showDeleteAccountConfirm = false }) {
                    Text("Cancel")
                }
            }
        )
    }

    if (showClearCacheConfirm) {
        AlertDialog(
            onDismissRequest = { showClearCacheConfirm = false },
            title = { Text("Clear Temporary Files?", fontWeight = FontWeight.ExtraBold) },
            text = {
                Text("Removes leftover temporary files and preview cache. Waiting uploads, your Gallery, and login session are never touched.")
            },
            confirmButton = {
                Button(
                    colors = ButtonDefaults.buttonColors(containerColor = PhotoHubRed, contentColor = Color.White),
                    onClick = {
                        showClearCacheConfirm = false
                        viewModel.clearLocalProxyCache()
                    }
                ) {
                    Text("Clear Temporary Files")
                }
            },
            dismissButton = {
                TextButton(onClick = { showClearCacheConfirm = false }) {
                    Text("Cancel")
                }
            }
        )
    }

    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                viewModel.onAppear()
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    LaunchedEffect(Unit) {
        viewModel.onAppear()
        if (settingsState.isSignedIn && settingsState.serverStorage == null) {
            viewModel.refreshAccountAndStorage()
        }
    }

    val serverHost = remember(settingsState.normalizedBaseUrl) {
        val raw = settingsState.normalizedBaseUrl ?: return@remember ""
        runCatching { URI(raw).host }.getOrNull()?.takeIf { it.isNotBlank() } ?: raw
    }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        topBar = {
            TopAppBar(
                title = { Text("Settings", fontWeight = FontWeight.Bold) },
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = MaterialTheme.colorScheme.background
                )
            )
        }
    ) { padding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .imePadding(),
            contentAlignment = Alignment.TopCenter
        ) {
            LazyColumn(
                modifier = Modifier
                    .fillMaxSize()
                    .widthIn(max = 560.dp),
                contentPadding = PaddingValues(16.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp)
            ) {
            // 1. Account & Cloud Storage
            item {
                SectionBlock(title = "Account & Cloud Storage", icon = Icons.Rounded.AccountCircle) {
                    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                        SunnyMascot(
                            mood = if (bgState.activeBackgroundCount > 0) MascotMood.UPLOADING else MascotMood.HAPPY,
                            size = 52.dp
                        )
                        Spacer(modifier = Modifier.width(12.dp))
                        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp)
                            ) {
                                Text(
                                    text = settingsState.userName.ifBlank { "Account" },
                                    style = MaterialTheme.typography.titleMedium,
                                    fontWeight = FontWeight.Bold,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f, fill = false)
                                )
                                WarmStatChip(
                                    text = settingsState.planDisplayName,
                                    tint = PhotoHubOrange,
                                    icon = Icons.Rounded.AutoAwesome
                                )
                            }
                            if (settingsState.userEmail.isNotBlank()) {
                                Text(
                                    text = settingsState.userEmail,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                            if (serverHost.isNotBlank()) {
                                val isOffline = uiState.connectionStatus?.startsWith("Offline") == true
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(4.dp)
                                ) {
                                    Icon(
                                        imageVector = if (isOffline) Icons.Rounded.CloudOff else Icons.Rounded.Dns,
                                        contentDescription = null,
                                        tint = if (isOffline) PhotoHubRed else PhotoHubMint,
                                        modifier = Modifier.size(13.dp)
                                    )
                                    Text(
                                        text = if (isOffline) "$serverHost · Offline" else serverHost,
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                }
                            }
                        }
                    }

                    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f))

                    val storage = settingsState.serverStorage
                    var billingStatus by remember { mutableStateOf<PhotoHubApiClient.BillingStatusSummary?>(null) }
                    var showBillingHookDialog by remember { mutableStateOf(false) }
                    LaunchedEffect(settingsState.isSignedIn, settingsState.normalizedBaseUrl) {
                        if (settingsState.isSignedIn) {
                            billingStatus = PhotoHubApiClient(context, viewModel.settings).fetchBillingStatus()
                        }
                    }

                    if (showBillingHookDialog) {
                        AlertDialog(
                            onDismissRequest = { showBillingHookDialog = false },
                            title = { Text("Upgrade Plan", fontWeight = FontWeight.ExtraBold) },
                            text = {
                                Text(
                                    if (!BuildConfig.ALLOW_ALL_FILES_ACCESS) {
                                        "In-app plan upgrades via Google Play Billing are coming soon. Your current tier is ${billingStatus?.planName ?: settingsState.planDisplayName}."
                                    } else {
                                        "Manage or upgrade your storage tier on the photoHub web dashboard."
                                    }
                                )
                            },
                            confirmButton = {
                                TextButton(onClick = {
                                    showBillingHookDialog = false
                                    if (BuildConfig.ALLOW_ALL_FILES_ACCESS) {
                                        settingsState.gatewayUrl?.trimEnd('/')?.takeIf { it.isNotBlank() }?.let { gw ->
                                            runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(gw))) }
                                        }
                                    }
                                }) {
                                    Text(if (!BuildConfig.ALLOW_ALL_FILES_ACCESS) "OK" else "Open Web Billing")
                                }
                            },
                            dismissButton = if (BuildConfig.ALLOW_ALL_FILES_ACCESS) {
                                {
                                    TextButton(onClick = { showBillingHookDialog = false }) { Text("Cancel") }
                                }
                            } else null
                        )
                    }

                    Surface(
                        shape = RoundedCornerShape(16.dp),
                        color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Column(
                            modifier = Modifier.padding(14.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween
                            ) {
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        text = "Plan & Storage",
                                        style = MaterialTheme.typography.labelLarge,
                                        fontWeight = FontWeight.Bold,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                    Text(
                                        text = "Tier: ${billingStatus?.planName ?: settingsState.planDisplayName}",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                }
                                OutlinedButton(
                                    onClick = { showBillingHookDialog = true },
                                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                                    modifier = Modifier.heightIn(min = 36.dp)
                                ) {
                                    Text(
                                        text = "Upgrade Plan",
                                        style = MaterialTheme.typography.labelMedium,
                                        fontWeight = FontWeight.Bold,
                                        maxLines = 1,
                                        softWrap = false
                                    )
                                }
                            }

                            if (storage != null) {
                                val tint = when {
                                    storage.usageFraction >= 0.9f -> PhotoHubRed
                                    storage.usageFraction >= 0.75f -> PhotoHubOrange
                                    else -> PhotoHubMint
                                }
                                Text(
                                    text = "Cloud Space Used",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    fontWeight = FontWeight.SemiBold
                                )
                                Row(verticalAlignment = Alignment.Bottom, modifier = Modifier.fillMaxWidth()) {
                                    Text(
                                        text = Formatter.formatFileSize(context, storage.usedBytes),
                                        style = MaterialTheme.typography.titleLarge,
                                        fontWeight = FontWeight.ExtraBold
                                    )
                                    Spacer(modifier = Modifier.width(6.dp))
                                    val limit = storage.effectiveLimitBytes ?: billingStatus?.quotaBytes
                                    Text(
                                        text = if (limit != null) "/ ${Formatter.formatFileSize(context, limit)}" else "used",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        modifier = Modifier.weight(1f)
                                    )
                                    if (limit != null) {
                                        Text(
                                            text = "${(storage.usageFraction * 100f).roundToInt()}%",
                                            style = MaterialTheme.typography.labelLarge,
                                            color = tint,
                                            fontWeight = FontWeight.ExtraBold
                                        )
                                    }
                                }

                                if (storage.effectiveLimitBytes != null) {
                                    LinearProgressIndicator(
                                        progress = { storage.usageFraction },
                                        color = tint,
                                        trackColor = tint.copy(alpha = 0.15f),
                                        modifier = Modifier.fillMaxWidth().height(8.dp)
                                    )
                                }

                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    storage.remainingBytes?.let { rem ->
                                        WarmStatChip(
                                            text = "${Formatter.formatFileSize(context, rem)} free",
                                            tint = PhotoHubMint,
                                            icon = Icons.Rounded.CheckCircle
                                        )
                                    }
                                    Spacer(modifier = Modifier.weight(1f))
                                    storage.itemCount?.let { count ->
                                        Text(
                                            "$count items",
                                            style = MaterialTheme.typography.labelMedium,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant
                                        )
                                    }
                                }
                            } else {
                                Text(
                                    text = if (uiState.isTestingConnection) "Checking storage…" else "Tap Refresh to check cloud storage",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant
                                )
                            }
                        }
                    }

                    Surface(
                        onClick = onOpenSharedStorage,
                        shape = RoundedCornerShape(14.dp),
                        color = MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.55f),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 14.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp)
                        ) {
                            Icon(
                                Icons.Rounded.Groups,
                                contentDescription = null,
                                tint = PhotoHubOrange,
                                modifier = Modifier.size(20.dp)
                            )
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = "Shared Storage",
                                    style = MaterialTheme.typography.bodyMedium,
                                    fontWeight = FontWeight.Bold,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                                Text(
                                    text = "Invite friends or join a private storage pool",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                            Icon(
                                Icons.Rounded.ChevronRight,
                                contentDescription = null,
                                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.size(18.dp)
                            )
                        }
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(10.dp)
                    ) {
                        SoftOrangeButton(
                            text = if (uiState.isTestingConnection) "Checking…" else "Refresh Status",
                            icon = Icons.Rounded.Refresh,
                            enabled = !uiState.isTestingConnection,
                            onClick = { viewModel.refreshAccountAndStorage() },
                            modifier = Modifier.weight(1f)
                        )
                        Surface(
                            onClick = { viewModel.signOut() },
                            shape = CircleShape,
                            color = PhotoHubRed.copy(alpha = 0.12f),
                            modifier = Modifier.heightIn(min = 46.dp)
                        ) {
                            Box(
                                modifier = Modifier.padding(horizontal = 18.dp, vertical = 10.dp),
                                contentAlignment = Alignment.Center
                            ) {
                                Text(
                                    "Sign Out",
                                    color = PhotoHubRed,
                                    fontWeight = FontWeight.Bold,
                                    style = MaterialTheme.typography.labelLarge,
                                    maxLines = 1,
                                    softWrap = false
                                )
                            }
                        }
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        TextButton(
                            onClick = {
                                accountScope.launch {
                                    try {
                                        PhotoHubApiClient(context, viewModel.settings).revokeAllSessions()
                                        viewModel.signOut()
                                    } catch (err: Exception) {
                                        accountActionError = err.localizedMessage ?: "Could not sign out all devices"
                                    }
                                }
                            }
                        ) {
                            Text(
                                "Sign Out All Devices",
                                style = MaterialTheme.typography.labelMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                        }
                        TextButton(
                            enabled = !isDeletingAccount,
                            onClick = { showDeleteAccountConfirm = true }
                        ) {
                            Text(
                                "Delete Account",
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.Bold,
                                color = PhotoHubRed
                            )
                        }
                    }

                    accountActionError?.let { err ->
                        Text(err, style = MaterialTheme.typography.labelSmall, color = PhotoHubRed)
                    }
                }
            }

            // 2. Backup Preferences
            item {
                SectionBlock(title = "Backup Preferences", icon = Icons.Rounded.CloudUpload) {
                    SwitchRow("Auto Backup", settingsState.nightlyAutoBackupEnabled) { enabled ->
                        viewModel.settings.setNightlyAutoBackupEnabled(enabled)
                        viewModel.bgManager.scheduleBackgroundWorkersIfEnabled()
                        if (enabled) viewModel.bgManager.triggerSilentAutoUpload(isMovingToBackground = false)
                    }

                    if (uiState.mediaPermissionLabel != "Full Access") {
                        Surface(
                            shape = RoundedCornerShape(12.dp),
                            color = PhotoHubAmber.copy(alpha = 0.12f),
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                Icon(
                                    Icons.Rounded.Warning,
                                    contentDescription = null,
                                    tint = PhotoHubAmber,
                                    modifier = Modifier.size(16.dp)
                                )
                                Text(
                                    text = "Photos permission: ${uiState.mediaPermissionLabel}. Allow Full Access for seamless backup.",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.weight(1f)
                                )
                                TextButton(
                                    onClick = {
                                        val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                                            data = Uri.fromParts("package", context.packageName, null)
                                            flags = Intent.FLAG_ACTIVITY_NEW_TASK
                                        }
                                        context.startActivity(intent)
                                    }
                                ) {
                                    Text("Settings", fontWeight = FontWeight.Bold)
                                }
                            }
                        }
                    }

                    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f))

                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(
                            text = "Storage Mode",
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = FontWeight.SemiBold
                        )

                        SingleChoiceSegmentedButtonRow(modifier = Modifier.fillMaxWidth()) {
                            SegmentedButton(
                                selected = !settingsState.isBackupOnlyMode,
                                onClick = { viewModel.setBackupStorageMode(BackupStorageMode.OPTIMIZE_STORAGE) },
                                shape = SegmentedButtonDefaults.itemShape(index = 0, count = 2)
                            ) {
                                Text("Free Up Space", style = MaterialTheme.typography.labelMedium, maxLines = 1)
                            }
                            SegmentedButton(
                                selected = settingsState.isBackupOnlyMode,
                                onClick = { viewModel.setBackupStorageMode(BackupStorageMode.BACKUP_ONLY) },
                                shape = SegmentedButtonDefaults.itemShape(index = 1, count = 2)
                            ) {
                                Text("Backup Only", style = MaterialTheme.typography.labelMedium, maxLines = 1)
                            }
                        }

                        Row(
                            verticalAlignment = Alignment.Top,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Icon(
                                imageVector = if (settingsState.isBackupOnlyMode) Icons.Rounded.Lock else Icons.Rounded.AutoAwesome,
                                contentDescription = null,
                                tint = if (settingsState.isBackupOnlyMode) PhotoHubMint else PhotoHubOrange,
                                modifier = Modifier
                                    .padding(top = 2.dp)
                                    .size(16.dp)
                            )
                            Text(
                                text = settingsState.backupStorageMode.subtitle,
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                        }
                    }

                    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f))

                    SwitchRow(
                        label = "Wi-Fi Only",
                        checked = settingsState.wifiOnlyBackup
                    ) {
                        viewModel.settings.setWifiOnlyBackup(it)
                        viewModel.bgManager.scheduleBackgroundWorkersIfEnabled()
                        viewModel.bgManager.scheduleMediaContentTriggerIfEnabled(replaceExisting = true)
                    }

                    SwitchRow(
                        label = "Upload Progress Notifications",
                        checked = settingsState.notifyWhenBackgroundUploadFinishes
                    ) { enabled ->
                        viewModel.settings.setNotifyWhenBackgroundUploadFinishes(enabled)
                        if (enabled && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                            val granted = ContextCompat.checkSelfPermission(
                                context,
                                Manifest.permission.POST_NOTIFICATIONS
                            ) == PackageManager.PERMISSION_GRANTED
                            if (!granted) {
                                notifPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                            }
                        }
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = "Background Battery Usage",
                                style = MaterialTheme.typography.bodyMedium,
                                fontWeight = FontWeight.SemiBold
                            )
                            Text(
                                text = "Set to Unrestricted if Samsung, Xiaomi, OPPO, or OnePlus pauses background uploads.",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                        }
                        TextButton(onClick = { viewModel.bgManager.openBatteryOptimizationSettings(context) }) {
                            Text("Settings", fontWeight = FontWeight.SemiBold)
                        }
                    }

                    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f))

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text(
                            text = "Advanced Compression",
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.weight(1f)
                        )
                        TextButton(onClick = { showAdvancedCompression = !showAdvancedCompression }) {
                            Text(if (showAdvancedCompression) "Hide" else "Show")
                            Spacer(modifier = Modifier.width(4.dp))
                            Icon(
                                imageVector = if (showAdvancedCompression) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore,
                                contentDescription = null,
                                modifier = Modifier.size(18.dp)
                            )
                        }
                    }

                    AnimatedVisibility(visible = showAdvancedCompression) {
                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Box {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Text("Format", modifier = Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
                                    TextButton(onClick = { showFormatMenu = true }) {
                                        Text(settingsState.proxyFormat.displayName, fontWeight = FontWeight.SemiBold)
                                    }
                                }
                                DropdownMenu(expanded = showFormatMenu, onDismissRequest = { showFormatMenu = false }) {
                                    ProxyFormat.entries.forEach { fmt ->
                                        DropdownMenuItem(
                                            text = { Text(fmt.displayName) },
                                            onClick = {
                                                viewModel.settings.setProxyFormat(fmt)
                                                showFormatMenu = false
                                            }
                                        )
                                    }
                                }
                            }

                            val resPreset = ProxyResolutionPreset.fromStoredPixels(settingsState.proxyMaxPixelSize)
                            val detailPreset = ProxyDetailPreset.fromStoredQuality(settingsState.proxyQuality)

                            Box {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Text("Resolution", modifier = Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
                                    TextButton(onClick = { showResMenu = true }) {
                                        Text(resPreset.title, fontWeight = FontWeight.SemiBold)
                                    }
                                }
                                DropdownMenu(expanded = showResMenu, onDismissRequest = { showResMenu = false }) {
                                    ProxyResolutionPreset.entries.forEach { preset ->
                                        DropdownMenuItem(
                                            text = { Text(preset.title) },
                                            onClick = {
                                                viewModel.settings.setProxyMaxPixelSize(preset.maxPixelSize)
                                                showResMenu = false
                                            }
                                        )
                                    }
                                }
                            }

                            Box {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Text("Quality", modifier = Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
                                    TextButton(onClick = { showDetailMenu = true }) {
                                        Text(detailPreset.title, fontWeight = FontWeight.SemiBold)
                                    }
                                }
                                DropdownMenu(expanded = showDetailMenu, onDismissRequest = { showDetailMenu = false }) {
                                    ProxyDetailPreset.entries.forEach { detail ->
                                        DropdownMenuItem(
                                            text = { Text(detail.title) },
                                            onClick = {
                                                viewModel.settings.setProxyQuality(detail.qualityValue)
                                                showDetailMenu = false
                                            }
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // 3. App Storage & About
            item {
                SectionBlock(title = "App Storage", icon = Icons.Rounded.FolderCopy) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = "Preview Cache & Temp Files",
                                style = MaterialTheme.typography.bodyMedium,
                                fontWeight = FontWeight.SemiBold
                            )
                            Text(
                                text = "Small image previews & leftover temp files (safe to clear)",
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                        }
                        Text(
                            text = Formatter.formatFileSize(context, uiState.localProxyCacheBytes),
                            style = MaterialTheme.typography.titleSmall,
                            color = PhotoHubOrange,
                            fontWeight = FontWeight.Bold
                        )
                    }

                    Surface(
                        onClick = { showClearCacheConfirm = true },
                        enabled = uiState.localProxyCacheBytes > 0L,
                        shape = RoundedCornerShape(16.dp),
                        color = PhotoHubRed.copy(alpha = if (uiState.localProxyCacheBytes > 0L) 0.12f else 0.05f),
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 48.dp)
                    ) {
                        Column(
                            modifier = Modifier.padding(horizontal = 16.dp, vertical = 10.dp),
                            horizontalAlignment = Alignment.CenterHorizontally
                        ) {
                            Text(
                                text = "Clear Temporary Files",
                                color = if (uiState.localProxyCacheBytes > 0L) PhotoHubRed else MaterialTheme.colorScheme.onSurfaceVariant,
                                fontWeight = FontWeight.Bold,
                                style = MaterialTheme.typography.labelLarge,
                                maxLines = 1,
                                softWrap = false
                            )
                            Text(
                                text = "Won't delete photos or cancel waiting uploads",
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                        }
                    }

                    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f))

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text("Version", modifier = Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
                        Text(
                            text = "v${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE}) · ${if (BuildConfig.ALLOW_ALL_FILES_ACCESS) "Direct" else "Play"}",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    }

                    // Debug-only Custom Server override (completely absent in Play Store release builds)
                    if (BuildConfig.DEBUG) {
                        var showCustomServerSection by remember { mutableStateOf(false) }
                        var customServerInput by remember(settingsState.customServerUrl) {
                            mutableStateOf(settingsState.customServerUrl)
                        }
                        var customServerMsg by remember { mutableStateOf<String?>(null) }

                        TextButton(
                            onClick = { showCustomServerSection = !showCustomServerSection },
                            contentPadding = PaddingValues(horizontal = 0.dp, vertical = 4.dp)
                        ) {
                            Text(
                                text = "Self-Hosted / Custom Server (Debug)",
                                style = MaterialTheme.typography.labelMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                            Spacer(modifier = Modifier.width(4.dp))
                            Icon(
                                imageVector = if (showCustomServerSection) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore,
                                contentDescription = null,
                                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.size(18.dp)
                            )
                        }

                        AnimatedVisibility(visible = showCustomServerSection) {
                            Column(
                                modifier = Modifier.fillMaxWidth(),
                                verticalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                OutlinedTextField(
                                    value = customServerInput,
                                    onValueChange = {
                                        customServerInput = it
                                        customServerMsg = null
                                    },
                                    label = { Text("Custom Server URL") },
                                    placeholder = { Text("https://photos.yourdomain.com") },
                                    singleLine = true,
                                    modifier = Modifier.fillMaxWidth()
                                )
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                                ) {
                                    OutlinedButton(
                                        onClick = {
                                            viewModel.settings.setCustomServerUrl("")
                                            customServerInput = ""
                                            customServerMsg = "Reset to default cloud endpoint."
                                        },
                                        modifier = Modifier.weight(1f)
                                    ) {
                                        Text("Reset Default")
                                    }
                                    Button(
                                        onClick = {
                                            val ok = viewModel.settings.setCustomServerUrl(customServerInput)
                                            customServerMsg = if (ok) {
                                                "Saved. Sign out & back in to switch servers."
                                            } else {
                                                "Enter a valid https:// server URL."
                                            }
                                        },
                                        modifier = Modifier.weight(1f)
                                    ) {
                                        Text("Save")
                                    }
                                }
                                customServerMsg?.let { msg ->
                                    Text(
                                        text = msg,
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant
                                    )
                                }
                            }
                        }
                    }

                    Surface(
                        onClick = onReplayTutorial,
                        shape = RoundedCornerShape(14.dp),
                        color = MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.55f),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 14.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp)
                        ) {
                            Icon(
                                Icons.Rounded.AutoStories,
                                contentDescription = null,
                                tint = PhotoHubOrange,
                                modifier = Modifier.size(20.dp)
                            )
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = "How PhotoHub Works / Replay Tutorial",
                                    style = MaterialTheme.typography.bodyMedium,
                                    fontWeight = FontWeight.Bold
                                )
                                Text(
                                    text = "Review safety steps or run a 1-photo test anytime",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant
                                )
                            }
                            Icon(
                                Icons.Rounded.ChevronRight,
                                contentDescription = null,
                                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.size(18.dp)
                            )
                        }
                    }

                    settingsState.gatewayUrl?.trimEnd('/')?.takeIf { it.isNotBlank() }?.let { gw ->
                        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            TextButton(
                                onClick = {
                                    runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("$gw/privacy"))) }
                                }
                            ) {
                                Text("Privacy Policy", style = MaterialTheme.typography.labelSmall)
                            }
                            TextButton(
                                onClick = {
                                    runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("$gw/terms"))) }
                                }
                            ) {
                                Text("Terms of Service", style = MaterialTheme.typography.labelSmall)
                            }
                        }
                    }
                }
            }
        }
        }
    }
}

@Composable
private fun SectionBlock(
    title: String,
    icon: ImageVector,
    content: @Composable ColumnScope.() -> Unit
) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(
            modifier = Modifier.padding(horizontal = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            Icon(icon, contentDescription = null, tint = PhotoHubOrange, modifier = Modifier.size(15.dp))
            Text(
                text = title.uppercase(),
                style = MaterialTheme.typography.labelMedium,
                fontWeight = FontWeight.ExtraBold,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
        }
        WarmCard(content = content)
    }
}

@Composable
private fun SwitchRow(
    label: String,
    checked: Boolean,
    enabled: Boolean = true,
    onCheckedChange: (Boolean) -> Unit
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.bodyMedium,
            color = if (enabled) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.weight(1f)
        )
        Switch(checked = checked, onCheckedChange = onCheckedChange, enabled = enabled)
    }
}
