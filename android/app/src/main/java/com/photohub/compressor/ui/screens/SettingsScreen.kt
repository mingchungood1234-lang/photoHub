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
fun SettingsScreen(viewModel: SettingsViewModel) {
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
            title = { Text("Clear App Cache?", fontWeight = FontWeight.ExtraBold) },
            text = {
                Text("Removes regenerable cloud thumbnails and cached video proxies from PhotoHub. Your device Gallery and login session are never affected.")
            },
            confirmButton = {
                Button(
                    colors = ButtonDefaults.buttonColors(containerColor = PhotoHubRed, contentColor = Color.White),
                    onClick = {
                        showClearCacheConfirm = false
                        viewModel.clearLocalProxyCache()
                    }
                ) {
                    Text("Clear Cache")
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
    var gatewayDraft by remember(settingsState.activeGatewayDisplayString) {
        mutableStateOf(settingsState.activeGatewayDisplayString)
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
        LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding),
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
                    if (storage != null) {
                        val tint = when {
                            storage.usageFraction >= 0.9f -> PhotoHubRed
                            storage.usageFraction >= 0.75f -> PhotoHubOrange
                            else -> PhotoHubMint
                        }
                        Row(verticalAlignment = Alignment.Bottom, modifier = Modifier.fillMaxWidth()) {
                            Text(
                                text = Formatter.formatFileSize(context, storage.usedBytes),
                                style = MaterialTheme.typography.titleLarge,
                                fontWeight = FontWeight.ExtraBold
                            )
                            Spacer(modifier = Modifier.width(6.dp))
                            val limit = storage.effectiveLimitBytes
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

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(10.dp)
                    ) {
                        SoftOrangeButton(
                            text = if (uiState.isTestingConnection) "Checking…" else "Refresh",
                            icon = Icons.Rounded.Refresh,
                            enabled = !uiState.isTestingConnection,
                            onClick = { viewModel.refreshAccountAndStorage() },
                            modifier = Modifier.weight(1f)
                        )
                        Surface(
                            onClick = { viewModel.signOut() },
                            shape = CircleShape,
                            color = PhotoHubRed.copy(alpha = 0.12f),
                            modifier = Modifier.height(46.dp)
                        ) {
                            Box(
                                modifier = Modifier.padding(horizontal = 18.dp),
                                contentAlignment = Alignment.Center
                            ) {
                                Text(
                                    "Sign Out",
                                    color = PhotoHubRed,
                                    fontWeight = FontWeight.Bold,
                                    style = MaterialTheme.typography.labelLarge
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

            // 1b. Server / Gateway URL
            item {
                SectionBlock(title = "Server / Gateway URL", icon = Icons.Rounded.Dns) {
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        OutlinedTextField(
                            value = gatewayDraft,
                            onValueChange = { gatewayDraft = it },
                            placeholder = { Text("https://photohub.yourdomain.com") },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                            shape = RoundedCornerShape(12.dp)
                        )
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(10.dp)
                        ) {
                            Button(
                                onClick = { viewModel.testAndSaveGatewayUrl(gatewayDraft) },
                                enabled = !uiState.isSavingGateway && gatewayDraft.isNotBlank(),
                                modifier = Modifier.weight(1f),
                                colors = ButtonDefaults.buttonColors(containerColor = PhotoHubOrange)
                            ) {
                                if (uiState.isSavingGateway) {
                                    CircularProgressIndicator(
                                        modifier = Modifier.size(16.dp),
                                        strokeWidth = 2.dp,
                                        color = MaterialTheme.colorScheme.onPrimary
                                    )
                                    Spacer(modifier = Modifier.width(8.dp))
                                }
                                Text(if (uiState.isSavingGateway) "Testing…" else "Test & Save")
                            }
                            OutlinedButton(
                                onClick = { viewModel.resetGatewayUrlToDefault() },
                                enabled = !uiState.isSavingGateway && settingsState.hasCustomGatewayOverride
                            ) {
                                Text("Reset")
                            }
                        }
                        val statusMsg = uiState.gatewayStatusMessage
                        if (!statusMsg.isNullOrBlank()) {
                            Text(
                                text = statusMsg,
                                style = MaterialTheme.typography.bodySmall,
                                color = if (uiState.gatewayStatusIsError) PhotoHubRed else PhotoHubMint
                            )
                        }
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
                SectionBlock(title = "App Storage & About", icon = Icons.Rounded.FolderCopy) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = "App Cache",
                                style = MaterialTheme.typography.bodyMedium,
                                fontWeight = FontWeight.SemiBold
                            )
                            Text(
                                text = "Auto-managed temporary preview & video cache",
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
                        shape = CircleShape,
                        color = PhotoHubRed.copy(alpha = if (uiState.localProxyCacheBytes > 0L) 0.12f else 0.05f),
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(44.dp)
                    ) {
                        Box(contentAlignment = Alignment.Center) {
                            Text(
                                text = "Clear Cache",
                                color = if (uiState.localProxyCacheBytes > 0L) PhotoHubRed else MaterialTheme.colorScheme.onSurfaceVariant,
                                fontWeight = FontWeight.Bold,
                                style = MaterialTheme.typography.labelLarge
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
                            text = "v${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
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
