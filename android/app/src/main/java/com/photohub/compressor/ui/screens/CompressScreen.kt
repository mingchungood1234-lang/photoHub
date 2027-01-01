package com.photohub.compressor.ui.screens

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import android.text.format.Formatter
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.photohub.compressor.background.BackgroundBackupManager
import com.photohub.compressor.data.*
import com.photohub.compressor.media.*
import com.photohub.compressor.ui.components.*
import com.photohub.compressor.ui.theme.*
import com.photohub.compressor.viewmodel.CompressViewModel

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun CompressScreen(
    viewModel: CompressViewModel,
    settings: AppSettings,
    bgManager: BackgroundBackupManager
) {
    val context = LocalContext.current
    val haptic = LocalHapticFeedback.current
    val tracker = remember(context) { com.photohub.compressor.sync.LocalProxyTracker.getInstance(context) }
    val reconciledLocalSavedBytes by tracker.reconciledSpaceSavedFlow.collectAsStateWithLifecycle()
    val uiState by viewModel.uiState.collectAsStateWithLifecycle()
    val duplicateState by viewModel.duplicateCleanerState.collectAsStateWithLifecycle()
    val settingsState by settings.state.collectAsStateWithLifecycle()
    val bgState by bgManager.state.collectAsStateWithLifecycle()

    var showMoreToolsSheet by remember { mutableStateOf(false) }
    var showManualPickerDialog by remember { mutableStateOf(false) }
    var showSortMenu by remember { mutableStateOf(false) }

    val activeBgCount = maxOf(uiState.backgroundActiveCount, bgState.activeBackgroundCount)
    val pendingCount = uiState.candidates.count { !it.state.isFinished }
    val isBusy = uiState.isProcessing || activeBgCount > 0 || uiState.isScanning
    val isAutoOn = settingsState.nightlyAutoBackupEnabled
    val isCaughtUp = isAutoOn && !isBusy && pendingCount == 0 && uiState.accessLevel != MediaAccessLevel.DENIED

    val heroMood = when {
        uiState.accessLevel == MediaAccessLevel.DENIED -> MascotMood.ALERT
        isBusy -> MascotMood.UPLOADING
        isCaughtUp || bgState.stagedItems.isNotEmpty() || uiState.totalSavedBytes > 0L -> MascotMood.CELEBRATE
        else -> MascotMood.HAPPY
    }

    val heroTitle = when {
        uiState.accessLevel == MediaAccessLevel.DENIED -> "Photos Access Needed"
        uiState.isProcessing -> "Backing Up Photos"
        activeBgCount > 0 -> "Backing Up in Background"
        uiState.isScanning -> "Checking Library…"
        pendingCount > 0 -> "$pendingCount ${if (pendingCount == 1) "Item" else "Items"} Waiting"
        isAutoOn -> "All Photos Backed Up"
        else -> "Auto Backup Paused"
    }

    val heroSubtitle = when {
        uiState.accessLevel == MediaAccessLevel.DENIED ->
            "Allow gallery access so Sunny can keep your photos safe."
        uiState.isProcessing ->
            "Backing up ${uiState.completedCount} of ${maxOf(1, uiState.totalToProcess)} · tap below to pause."
        activeBgCount > 0 ->
            "Uploading $activeBgCount ${if (activeBgCount == 1) "item" else "items"} quietly in the background."
        uiState.isScanning ->
            "Looking for new photos and videos to protect."
        pendingCount > 0 ->
            "Tap Auto Backup to protect them automatically."
        isAutoOn ->
            "New photos and videos back up automatically."
        else ->
            "Turn on Auto Backup to keep your library safe."
    }

    val detectProxyPicker = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.PickMultipleVisualMedia(25)
    ) { uris ->
        if (uris.isNotEmpty()) {
            viewModel.inspectGalleryUris(uris)
        }
    }

    LaunchedEffect(uiState.shareFileReady) {
        val f = uiState.shareFileReady ?: return@LaunchedEffect
        shareFileViaChooser(context, f)
        viewModel.clearShareFileReady()
    }

    var pendingPrePromptIds by remember { mutableStateOf<List<String>?>(null) }

    uiState.cleanupPreviewItems?.let { previewItems ->
        ReviewBeforeFreeingSpaceSheet(
            items = previewItems,
            onDismiss = { viewModel.dismissCleanupPreview() },
            onKeepAlways = { assetId -> viewModel.keepOriginalAlways(assetId) },
            onConfirmSelected = { selectedIds ->
                if (!settingsState.hasSeenTrashPrePrompt) {
                    pendingPrePromptIds = selectedIds
                } else {
                    viewModel.confirmCleanupPreviewAndDelete(selectedIds)
                }
            }
        )
    }

    pendingPrePromptIds?.let { selectedIds ->
        TrashPrePromptDialog(
            onContinue = {
                settings.markTrashPrePromptSeen()
                pendingPrePromptIds = null
                viewModel.confirmCleanupPreviewAndDelete(selectedIds)
            },
            onDismiss = {
                pendingPrePromptIds = null
            }
        )
    }

    uiState.galleryInspectionResults?.let { inspectionList ->
        GalleryProxyInspectionDialog(
            items = inspectionList,
            busyItemId = uiState.inspectionBusyId,
            onRestore = { item ->
                viewModel.restoreOriginalFromDetectedProxy(
                    itemId = item.id,
                    rawMasterHash = item.masterHash,
                    originalFilename = item.originalName,
                    isVideo = item.isVideo
                )
            },
            onShareOriginal = { item ->
                viewModel.shareOriginalFromDetectedProxy(
                    itemId = item.id,
                    rawMasterHash = item.masterHash,
                    originalFilename = item.originalName,
                    isVideo = item.isVideo
                )
            },
            onDismiss = { viewModel.dismissGalleryInspection() }
        )
    }

    val trashLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.StartIntentSenderForResult()
    ) { result ->
        val pendingIds = uiState.trashPromptRequest?.targetIds ?: uiState.pendingDeleteIds
        viewModel.clearTrashPromptRequest()
        if (result.resultCode == Activity.RESULT_OK) {
            viewModel.onTrashConfirmed(pendingIds)
        } else {
            viewModel.onTrashCancelled(pendingIds)
        }
    }

    LaunchedEffect(uiState.trashPromptRequest) {
        val req = uiState.trashPromptRequest ?: return@LaunchedEffect
        trashLauncher.launch(IntentSenderRequest.Builder(req.intentSender).build())
    }

    val duplicateTrashLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.StartIntentSenderForResult()
    ) { result ->
        val pendingIds = duplicateState.trashPromptRequest?.targetIds ?: emptyList()
        viewModel.clearDuplicateTrashPrompt()
        if (result.resultCode == Activity.RESULT_OK) {
            viewModel.onDuplicateTrashConfirmed(pendingIds)
        } else {
            viewModel.onDuplicateTrashCancelled()
        }
    }

    LaunchedEffect(duplicateState.trashPromptRequest) {
        val req = duplicateState.trashPromptRequest ?: return@LaunchedEffect
        duplicateTrashLauncher.launch(IntentSenderRequest.Builder(req.intentSender).build())
    }

    if (duplicateState.isOpen) {
        DuplicateCleanerDialog(
            state = duplicateState,
            onRescan = { viewModel.startDuplicateScan() },
            onToggleItem = { viewModel.toggleDuplicateItemSelection(it) },
            onLoadThumb = { viewModel.loadDuplicateThumbnailIfNeeded(it) },
            onAutoRemove = { viewModel.removeSelectedDuplicates() },
            onDismiss = { viewModel.dismissDuplicateCleaner() }
        )
    }

    LaunchedEffect(Unit) {
        viewModel.refreshPermissionsAndSync()
        if (uiState.candidates.isEmpty()) {
            viewModel.scanAndAutoCompressIfEnabled()
        }
    }

    if (uiState.deleteErrorAlertMessage != null) {
        AlertDialog(
            onDismissRequest = { viewModel.clearDeleteError() },
            title = { Text("Delete Original") },
            text = { Text(uiState.deleteErrorAlertMessage.orEmpty()) },
            confirmButton = {
                if (uiState.pendingDeleteIds.isNotEmpty()) {
                    TextButton(onClick = {
                        viewModel.clearDeleteError()
                        viewModel.triggerTrashConfirmation(uiState.pendingDeleteIds)
                    }) {
                        Text("Retry")
                    }
                }
            },
            dismissButton = {
                Row {
                    TextButton(onClick = {
                        viewModel.dismissPendingDeleteAfterError()
                        openAppSettings(context)
                    }) {
                        Text("Settings")
                    }
                    TextButton(onClick = { viewModel.dismissPendingDeleteAfterError() }) {
                        Text("OK")
                    }
                }
            }
        )
    }

    if (showMoreToolsSheet) {
        ModalBottomSheet(
            onDismissRequest = { showMoreToolsSheet = false },
            containerColor = MaterialTheme.colorScheme.surface
        ) {
            Box(
                modifier = Modifier.fillMaxWidth(),
                contentAlignment = Alignment.TopCenter
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .widthIn(max = 560.dp)
                        .verticalScroll(rememberScrollState())
                        .navigationBarsPadding()
                        .padding(horizontal = 20.dp)
                        .padding(bottom = 24.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                Text(
                    text = "More Tools",
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.ExtraBold,
                    modifier = Modifier.padding(bottom = 6.dp)
                )

                MoreToolRow(
                    icon = Icons.Rounded.Checklist,
                    title = "Select Photos Manually",
                    subtitle = if (pendingCount > 0) "$pendingCount items ready to review" else "Scan and pick specific items",
                    onClick = {
                        showMoreToolsSheet = false
                        if (uiState.candidates.isEmpty() && !uiState.isScanning) {
                            viewModel.scanLibrary()
                        }
                        showManualPickerDialog = true
                    }
                )

                MoreToolRow(
                    icon = Icons.Rounded.ContentCopy,
                    title = "Remove Duplicates",
                    subtitle = "Find and clean identical photos on phone",
                    enabled = !uiState.isProcessing,
                    onClick = {
                        showMoreToolsSheet = false
                        viewModel.openDuplicateCleaner()
                    }
                )

                MoreToolRow(
                    icon = Icons.Rounded.ImageSearch,
                    title = "Check or Restore Small Copy",
                    subtitle = "Inspect local copies and restore full originals",
                    enabled = !uiState.isInspectingGalleryUris && !uiState.isProcessing,
                    onClick = {
                        showMoreToolsSheet = false
                        detectProxyPicker.launch(
                            androidx.activity.result.PickVisualMediaRequest(
                                ActivityResultContracts.PickVisualMedia.ImageAndVideo
                            )
                        )
                    }
                )

                if (!settingsState.isBackupOnlyMode && bgState.stagedItems.isNotEmpty() && !uiState.isProcessing) {
                    val stagedStr = Formatter.formatFileSize(context, bgState.stagedSavedBytes)
                    MoreToolRow(
                        icon = Icons.Rounded.CleaningServices,
                        title = "Free Space (${bgState.stagedItems.size} Ready)",
                        subtitle = "Reclaim ~$stagedStr from already backed-up originals",
                        tint = PhotoHubMint,
                        onClick = {
                            showMoreToolsSheet = false
                            viewModel.openStagedCleanupPreview()
                        }
                    )
                }

                if (uiState.recentlyDeletedNoticeCount > 0) {
                    val trashStr = Formatter.formatFileSize(context, uiState.recentlyDeletedNoticeBytes)
                    MoreToolRow(
                        icon = Icons.Rounded.DeleteSweep,
                        title = "Open Gallery Trash",
                        subtitle = "Empty ~$trashStr from Recently Deleted",
                        tint = PhotoHubAmber,
                        onClick = {
                            showMoreToolsSheet = false
                            runCatching {
                                val intent = Intent(Intent.ACTION_VIEW).apply {
                                    type = "image/*"
                                    flags = Intent.FLAG_ACTIVITY_NEW_TASK
                                }
                                context.startActivity(intent)
                            }
                        }
                    )
                }

                MoreToolRow(
                    icon = Icons.Rounded.Refresh,
                    title = "Scan Library Now",
                    subtitle = "Refresh pending photo and video counts",
                    enabled = !uiState.isScanning && !uiState.isProcessing,
                    onClick = {
                        showMoreToolsSheet = false
                        viewModel.scanLibrary()
                    }
                )

                MoreToolRow(
                    icon = Icons.Rounded.CloudDone,
                    title = if (uiState.isReverifyingCloud) "Re-verifying Against Cloud…" else "Re-verify Against Cloud",
                    subtitle = uiState.reverifyStatusMessage
                        ?: "Check tracked backups against Cloud to catch any missing items",
                    enabled = !uiState.isReverifyingCloud && !uiState.isProcessing && settingsState.isSignedIn,
                    onClick = {
                        viewModel.reverifyAgainstCloud()
                    }
                )

                uiState.reconciliationBreakdown?.takeIf { it.foundOnPhone > 0 }?.let { bd ->
                    Surface(
                        shape = RoundedCornerShape(14.dp),
                        color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f),
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 4.dp)
                    ) {
                        Column(
                            modifier = Modifier.padding(12.dp),
                            verticalArrangement = Arrangement.spacedBy(4.dp)
                        ) {
                            Text(
                                text = "Backup Summary",
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.Bold,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                Text("Found on Phone", style = MaterialTheme.typography.bodySmall)
                                Text("${bd.foundOnPhone}", style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Bold)
                            }
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                Text("Safely Backed Up", style = MaterialTheme.typography.bodySmall)
                                Text("${bd.safelyBackedUp}", style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Bold, color = PhotoHubMint)
                            }
                            if (bd.finishingOrWaiting > 0) {
                                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                    Text("Finishing Backup / Waiting", style = MaterialTheme.typography.bodySmall)
                                    Text("${bd.finishingOrWaiting}", style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Bold, color = PhotoHubOrange)
                                }
                            }
                            if (bd.matchedDuplicates > 0) {
                                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                    Text("Matched Existing Copy (Duplicates)", style = MaterialTheme.typography.bodySmall)
                                    Text("${bd.matchedDuplicates}", style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Bold)
                                }
                                Text(
                                    text = "Identical copies on your phone share one copy in Cloud.",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant
                                )
                            }
                            if (bd.skippedCount > 0 || bd.isLimitedAccess) {
                                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                    Text("Skipped", style = MaterialTheme.typography.bodySmall)
                                    Text(
                                        text = if (bd.skippedCount > 0) "${bd.skippedCount}" else "Limited",
                                        style = MaterialTheme.typography.bodySmall,
                                        fontWeight = FontWeight.Bold,
                                        color = PhotoHubAmber
                                    )
                                }
                                bd.skippedSummary?.let { reason ->
                                    Text(
                                        text = reason,
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant
                                    )
                                }
                            }
                            if (bd.failedCount > 0) {
                                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                    Text("Needs Retry", style = MaterialTheme.typography.bodySmall)
                                    Text("${bd.failedCount}", style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Bold, color = MaterialTheme.colorScheme.error)
                                }
                            }
                        }
                    }
                }

                HorizontalDivider(modifier = Modifier.padding(vertical = 4.dp))

                MoreToolRow(
                    icon = if (isAutoOn) Icons.Rounded.PauseCircleOutline else Icons.Rounded.Bolt,
                    title = if (isAutoOn) "Pause Auto Backup" else "Turn On Auto Backup",
                    subtitle = if (isAutoOn) "Stop automatic background uploads" else "Automatically back up new photos and videos",
                    tint = if (isAutoOn) MaterialTheme.colorScheme.onSurfaceVariant else PhotoHubOrange,
                    onClick = {
                        showMoreToolsSheet = false
                        if (isAutoOn) {
                            settings.setNightlyAutoBackupEnabled(false)
                            bgManager.disableAutoBackup()
                            if (uiState.isProcessing) viewModel.pauseActiveBackup()
                        } else {
                            settings.setNightlyAutoBackupEnabled(true)
                            bgManager.scheduleBackgroundWorkersIfEnabled()
                            viewModel.scanAndAutoCompressIfEnabled(forceNow = true)
                        }
                    }
                )
                }
            }
        }
    }

    if (showManualPickerDialog) {
        Dialog(
            onDismissRequest = { showManualPickerDialog = false },
            properties = DialogProperties(usePlatformDefaultWidth = false)
        ) {
            Scaffold(
                containerColor = MaterialTheme.colorScheme.background,
                topBar = {
                    TopAppBar(
                        title = { Text("Select Photos", fontWeight = FontWeight.Bold) },
                        navigationIcon = {
                            IconButton(onClick = { showManualPickerDialog = false }) {
                                Icon(Icons.Rounded.Close, contentDescription = "Close")
                            }
                        },
                        actions = {
                            IconButton(
                                onClick = { viewModel.scanLibrary() },
                                enabled = !uiState.isScanning && !uiState.isProcessing
                            ) {
                                if (uiState.isScanning) {
                                    CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp)
                                } else {
                                    Icon(Icons.Rounded.Refresh, contentDescription = "Rescan")
                                }
                            }
                            if (uiState.candidates.isNotEmpty()) {
                                Box {
                                    IconButton(
                                        onClick = { showSortMenu = true },
                                        enabled = !uiState.isProcessing
                                    ) {
                                        Icon(Icons.Rounded.FilterList, contentDescription = "Sort")
                                    }
                                    DropdownMenu(
                                        expanded = showSortMenu,
                                        onDismissRequest = { showSortMenu = false }
                                    ) {
                                        CandidateSortMode.entries.forEach { mode ->
                                            DropdownMenuItem(
                                                text = { Text(mode.displayName) },
                                                leadingIcon = {
                                                    if (uiState.sortMode == mode) {
                                                        Icon(Icons.Rounded.Check, contentDescription = null)
                                                    }
                                                },
                                                onClick = {
                                                    viewModel.setSortMode(mode)
                                                    showSortMenu = false
                                                }
                                            )
                                        }
                                        HorizontalDivider()
                                        if (uiState.pendingVideoCandidates.isNotEmpty()) {
                                            DropdownMenuItem(
                                                text = { Text("Top Videos") },
                                                leadingIcon = { Icon(Icons.Rounded.Videocam, contentDescription = null) },
                                                onClick = {
                                                    viewModel.selectTopVideos()
                                                    showSortMenu = false
                                                }
                                            )
                                        }
                                        DropdownMenuItem(
                                            text = { Text("Select All") },
                                            onClick = {
                                                viewModel.selectAllEligible(true)
                                                showSortMenu = false
                                            }
                                        )
                                        DropdownMenuItem(
                                            text = { Text("Clear") },
                                            onClick = {
                                                viewModel.selectAllEligible(false)
                                                showSortMenu = false
                                            }
                                        )
                                    }
                                }
                            }
                        }
                    )
                },
                bottomBar = {
                    if (uiState.selectedCount > 0) {
                        Surface(
                            color = MaterialTheme.colorScheme.surface,
                            tonalElevation = 4.dp,
                            shadowElevation = 8.dp
                        ) {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 16.dp, vertical = 10.dp)
                            ) {
                                val n = uiState.selectedCount
                                val label = when {
                                    settingsState.isBackupOnlyMode -> "Back Up $n (Full Quality)"
                                    settingsState.keepLocalProxyInPhotos -> "Back Up & Free Space ($n)"
                                    else -> "Back Up $n"
                                }
                                GradientPrimaryButton(
                                    text = label,
                                    icon = if (!settingsState.isBackupOnlyMode && settingsState.keepLocalProxyInPhotos) {
                                        Icons.Rounded.AutoAwesome
                                    } else {
                                        Icons.Rounded.CloudUpload
                                    },
                                    enabled = !uiState.isProcessing,
                                    onClick = {
                                        showManualPickerDialog = false
                                        viewModel.startProcessingSelectedPhotos()
                                    },
                                    modifier = Modifier.fillMaxWidth()
                                )
                            }
                        }
                    }
                }
            ) { dialogPadding ->
                Column(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(dialogPadding)
                ) {
                    if (uiState.candidates.isEmpty()) {
                        Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                            Column(
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(10.dp),
                                modifier = Modifier.padding(horizontal = 24.dp)
                            ) {
                                SunnyMascot(mood = if (uiState.isScanning) MascotMood.UPLOADING else MascotMood.CELEBRATE, size = 96.dp)
                                Text(
                                    text = if (uiState.isScanning) "Scanning library…" else "Everything is backed up",
                                    style = MaterialTheme.typography.titleMedium,
                                    fontWeight = FontWeight.Bold
                                )
                                if (!settingsState.isBackupOnlyMode && (uiState.restoredOriginalsCount > 0 || uiState.includeRestoredOriginals)) {
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(10.dp)
                                    ) {
                                        Column(modifier = Modifier.weight(1f)) {
                                            Text(
                                                text = "Also shrink downloaded originals (${uiState.restoredOriginalsCount})",
                                                style = MaterialTheme.typography.labelLarge,
                                                fontWeight = FontWeight.SemiBold
                                            )
                                            Text(
                                                text = "Off by default so full-quality copies you downloaded stay untouched",
                                                style = MaterialTheme.typography.labelSmall,
                                                color = MaterialTheme.colorScheme.onSurfaceVariant
                                            )
                                        }
                                        Switch(
                                            checked = uiState.includeRestoredOriginals,
                                            onCheckedChange = { viewModel.setIncludeRestoredOriginals(it) },
                                            enabled = !uiState.isScanning && !uiState.isProcessing
                                        )
                                    }
                                }
                            }
                        }
                    } else {
                        SummaryHeader(
                            uiState = uiState,
                            isBackupOnlyMode = settingsState.isBackupOnlyMode,
                            keepLocalProxy = settingsState.keepLocalProxyInPhotos,
                            onToggleKeepLocal = { settings.setKeepLocalProxyInPhotos(it) },
                            onToggleIncludeRestored = { viewModel.setIncludeRestoredOriginals(it) },
                            onSelectVideos = { viewModel.selectTopVideos() }
                        )
                        LazyColumn(modifier = Modifier.fillMaxSize()) {
                            items(uiState.candidates, key = { it.id }) { item ->
                                LaunchedEffect(item.id) {
                                    viewModel.loadThumbnailIfNeeded(item)
                                }
                                CandidateRow(
                                    item = item,
                                    thumbnail = uiState.thumbnails[item.id],
                                    onClick = { viewModel.toggleSelection(item.id) }
                                )
                                HorizontalDivider(
                                    thickness = 0.5.dp,
                                    color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.6f)
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        topBar = {
            TopAppBar(
                title = { Text("Backup", fontWeight = FontWeight.Bold) },
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = MaterialTheme.colorScheme.background
                ),
                actions = {
                    IconButton(onClick = { showMoreToolsSheet = true }) {
                        Icon(Icons.Rounded.MoreHoriz, contentDescription = "More tools")
                    }
                }
            )
        }
    ) { padding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding),
            contentAlignment = Alignment.TopCenter
        ) {
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .widthIn(max = 560.dp)
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 24.dp, vertical = 16.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(16.dp)
            ) {
                Spacer(modifier = Modifier.height(8.dp))

                // 1. Calm Hero Area (Sunny Mascot + Crisp Status Title & Subtitle)
                SunnyMascot(mood = heroMood, size = 132.dp)
                Text(
                    text = heroTitle,
                    style = MaterialTheme.typography.headlineSmall,
                    fontWeight = FontWeight.ExtraBold,
                    textAlign = TextAlign.Center,
                    color = MaterialTheme.colorScheme.onBackground
                )
                Text(
                    text = heroSubtitle,
                    style = MaterialTheme.typography.bodyMedium,
                    textAlign = TextAlign.Center,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.widthIn(max = 320.dp)
                )

                // 2. Compact Read-Only Status Summary Card (2–3 calm metrics + live progress only while running)
                Surface(
                    shape = RoundedCornerShape(22.dp),
                    color = MaterialTheme.colorScheme.surface,
                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Column(
                        modifier = Modifier.padding(horizontal = 18.dp, vertical = 16.dp),
                        verticalArrangement = Arrangement.spacedBy(14.dp)
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceEvenly,
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            val backedUpCount = settingsState.serverStorage?.itemCount
                            BackupMetricItem(
                                label = "Backed Up",
                                value = backedUpCount?.toString() ?: "—",
                                modifier = Modifier.weight(1f)
                            )
                            val rememberedServerSaved = settingsState.effectiveSpaceSavedBytes
                            val savedTotal = when {
                                settingsState.serverStorage?.authoritativeSpaceSavedBytes != null ->
                                    settingsState.serverStorage!!.authoritativeSpaceSavedBytes!!.coerceAtLeast(0L)
                                rememberedServerSaved > 0L -> rememberedServerSaved
                                else -> com.photohub.compressor.sync.SpaceSavedCalculator.resolveDisplaySavedBytes(
                                    reconciledLocalBytes = reconciledLocalSavedBytes,
                                    serverEstimatedSavedBytes = null,
                                    stagedSavedBytes = bgState.stagedSavedBytes
                                )
                            }
                            BackupMetricItem(
                                label = "Space Saved",
                                value = if (savedTotal > 0L) Formatter.formatFileSize(context, savedTotal) else "0 B",
                                valueColor = if (savedTotal > 0L) PhotoHubMint else MaterialTheme.colorScheme.onSurface,
                                modifier = Modifier.weight(1f)
                            )
                            BackupMetricItem(
                                label = "Status",
                                value = when {
                                    uiState.isProcessing || activeBgCount > 0 -> "Syncing"
                                    pendingCount > 0 -> "$pendingCount Left"
                                    isAutoOn -> "Auto On"
                                    else -> "Paused"
                                },
                                valueColor = when {
                                    uiState.isProcessing || activeBgCount > 0 -> PhotoHubOrange
                                    isCaughtUp -> PhotoHubMint
                                    else -> MaterialTheme.colorScheme.onSurface
                                },
                                modifier = Modifier.weight(1f)
                            )
                        }

                        AnimatedVisibility(visible = uiState.isProcessing || activeBgCount > 0 || uiState.isScanning) {
                            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                if (uiState.isProcessing) {
                                    val animatedProgress by animateFloatAsState(
                                        targetValue = uiState.overallProgressFraction.coerceIn(0f, 1f),
                                        label = "backupProgress"
                                    )
                                    LinearProgressIndicator(
                                        progress = { animatedProgress },
                                        color = PhotoHubOrange,
                                        trackColor = PhotoHubOrange.copy(alpha = 0.16f),
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .height(7.dp)
                                            .clip(CircleShape)
                                    )
                                } else {
                                    LinearProgressIndicator(
                                        color = PhotoHubOrange,
                                        trackColor = PhotoHubOrange.copy(alpha = 0.16f),
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .height(7.dp)
                                            .clip(CircleShape)
                                    )
                                }
                            }
                        }
                    }
                }

                Spacer(modifier = Modifier.height(8.dp))

                // 3. Single Primary Action Button ("Auto Backup") in the thumb zone
                val primaryLabel = when {
                    uiState.accessLevel == MediaAccessLevel.DENIED -> "Allow Photos Access"
                    uiState.isProcessing -> "Backing up ${uiState.completedCount} / ${maxOf(1, uiState.totalToProcess)}…"
                    uiState.isScanning -> "Checking Library…"
                    isCaughtUp -> "Auto Backup On"
                    else -> "Auto Backup"
                }
                val primaryIcon = when {
                    uiState.accessLevel == MediaAccessLevel.DENIED -> Icons.Rounded.PhotoLibrary
                    uiState.isProcessing -> Icons.Rounded.Pause
                    isCaughtUp -> Icons.Rounded.CheckCircle
                    else -> Icons.Rounded.Bolt
                }

                if (isCaughtUp) {
                    Surface(
                        onClick = {
                            haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                            viewModel.scanAndAutoCompressIfEnabled(forceNow = true)
                        },
                        shape = CircleShape,
                        color = PhotoHubMint.copy(alpha = 0.15f),
                        border = BorderStroke(1.5.dp, PhotoHubMint.copy(alpha = 0.45f)),
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 58.dp)
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 20.dp, vertical = 14.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.Center
                        ) {
                            Icon(
                                imageVector = primaryIcon,
                                contentDescription = null,
                                tint = PhotoHubMint,
                                modifier = Modifier.size(22.dp)
                            )
                            Spacer(modifier = Modifier.width(10.dp))
                            Text(
                                text = primaryLabel,
                                style = MaterialTheme.typography.titleMedium,
                                fontWeight = FontWeight.ExtraBold,
                                color = MaterialTheme.colorScheme.onSurface,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                    }
                } else {
                    GradientPrimaryButton(
                        text = primaryLabel,
                        icon = primaryIcon,
                        enabled = !uiState.isScanning,
                        onClick = {
                            haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                            when {
                                uiState.accessLevel == MediaAccessLevel.DENIED -> openAppSettings(context)
                                uiState.isProcessing -> viewModel.pauseActiveBackup()
                                else -> {
                                    settings.setNightlyAutoBackupEnabled(true)
                                    bgManager.scheduleBackgroundWorkersIfEnabled()
                                    viewModel.scanAndAutoCompressIfEnabled(forceNow = true)
                                }
                            }
                        },
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 58.dp)
                    )
                }

                Spacer(modifier = Modifier.height(10.dp))
            }

            if (uiState.isInspectingGalleryUris) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(Color.Black.copy(alpha = 0.40f)),
                    contentAlignment = Alignment.Center
                ) {
                    Surface(shape = RoundedCornerShape(24.dp), tonalElevation = 6.dp) {
                        Column(
                            modifier = Modifier.padding(24.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(10.dp)
                        ) {
                            SunnyMascot(mood = MascotMood.UPLOADING, size = 76.dp)
                            Text("Checking…", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.Bold)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun BackupMetricItem(
    label: String,
    value: String,
    valueColor: Color = MaterialTheme.colorScheme.onSurface,
    modifier: Modifier = Modifier
) {
    Column(
        modifier = modifier,
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(3.dp)
    ) {
        Text(
            text = value,
            style = MaterialTheme.typography.titleMedium,
            fontWeight = FontWeight.ExtraBold,
            color = valueColor,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
        )
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            maxLines = 1
        )
    }
}

@Composable
private fun MoreToolRow(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    title: String,
    subtitle: String,
    tint: Color = PhotoHubOrange,
    enabled: Boolean = true,
    onClick: () -> Unit
) {
    Surface(
        onClick = onClick,
        enabled = enabled,
        shape = RoundedCornerShape(16.dp),
        color = Color.Transparent,
        modifier = Modifier.fillMaxWidth()
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 8.dp, vertical = 12.dp)
                .alpha(if (enabled) 1f else 0.45f),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(14.dp)
        ) {
            Surface(
                shape = CircleShape,
                color = tint.copy(alpha = 0.14f),
                modifier = Modifier.size(40.dp)
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(icon, contentDescription = null, tint = tint, modifier = Modifier.size(20.dp))
                }
            }
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    text = title,
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.Bold,
                    color = MaterialTheme.colorScheme.onSurface
                )
                Text(
                    text = subtitle,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
            Icon(
                imageVector = Icons.Rounded.ChevronRight,
                contentDescription = null,
                tint = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.6f),
                modifier = Modifier.size(18.dp)
            )
        }
    }
}

@Composable
private fun SummaryHeader(
    uiState: com.photohub.compressor.viewmodel.CompressUiState,
    isBackupOnlyMode: Boolean,
    keepLocalProxy: Boolean,
    onToggleKeepLocal: (Boolean) -> Unit,
    onToggleIncludeRestored: (Boolean) -> Unit,
    onSelectVideos: () -> Unit
) {
    val context = LocalContext.current
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(MaterialTheme.colorScheme.surface)
            .padding(horizontal = 14.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp)
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            modifier = Modifier.fillMaxWidth()
        ) {
            val estStr = Formatter.formatFileSize(context, uiState.totalEligibleEstimatedBytes)
            WarmStatChip(
                text = "${uiState.candidates.size} · ~$estStr",
                tint = PhotoHubOrange,
                icon = Icons.Rounded.PhotoLibrary
            )

            if (uiState.totalSavedBytes > 0L) {
                WarmStatChip(
                    text = Formatter.formatFileSize(context, uiState.totalSavedBytes),
                    tint = PhotoHubMint,
                    icon = Icons.Rounded.AutoAwesome
                )
            }

            Spacer(modifier = Modifier.weight(1f))

            if (uiState.pendingVideoCandidates.isNotEmpty() && !uiState.isProcessing) {
                val vidStr = Formatter.formatFileSize(context, uiState.pendingVideoEstimatedBytes)
                Surface(
                    onClick = onSelectVideos,
                    shape = CircleShape,
                    color = MaterialTheme.colorScheme.primaryContainer
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp)
                    ) {
                        Icon(Icons.Rounded.Videocam, null, tint = MaterialTheme.colorScheme.onPrimaryContainer, modifier = Modifier.size(14.dp))
                        Text(vidStr, style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.Bold, color = MaterialTheme.colorScheme.onPrimaryContainer)
                    }
                }
            }
        }

        if (uiState.isCheckingServerProxies) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                CircularProgressIndicator(modifier = Modifier.size(13.dp), strokeWidth = 2.dp, color = PhotoHubOrange)
                Text("Checking proxies…", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }

        if (isBackupOnlyMode) {
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = PhotoHubMint.copy(alpha = 0.12f),
                modifier = Modifier.fillMaxWidth()
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Icon(
                        Icons.Rounded.VerifiedUser,
                        contentDescription = null,
                        tint = PhotoHubMint,
                        modifier = Modifier.size(16.dp)
                    )
                    Text(
                        text = "Backup Only · Full originals stay untouched on phone",
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = MaterialTheme.colorScheme.onSurface
                    )
                }
            }
        } else {
            Text(
                text = "After backing up, keep:",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                fontWeight = FontWeight.SemiBold
            )
            SingleChoiceSegmentedButtonRow(modifier = Modifier.fillMaxWidth()) {
                SegmentedButton(
                    selected = keepLocalProxy,
                    onClick = { onToggleKeepLocal(true) },
                    shape = SegmentedButtonDefaults.itemShape(index = 0, count = 2)
                ) {
                    Text("Small copy", style = MaterialTheme.typography.labelMedium, maxLines = 1)
                }
                SegmentedButton(
                    selected = !keepLocalProxy,
                    onClick = { onToggleKeepLocal(false) },
                    shape = SegmentedButtonDefaults.itemShape(index = 1, count = 2)
                ) {
                    Text("Cloud only", style = MaterialTheme.typography.labelMedium, maxLines = 1)
                }
            }
            Text(
                text = if (keepLocalProxy) {
                    "Browse photos offline. Turn off to store in Cloud only."
                } else {
                    "Frees maximum phone space. Full quality stays in Cloud."
                },
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )

            if (uiState.restoredOriginalsCount > 0 || uiState.includeRestoredOriginals) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp)
                        ) {
                            Text(
                                text = "Also shrink downloaded originals",
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.SemiBold
                            )
                            if (uiState.restoredOriginalsCount > 0) {
                                Text(
                                    text = "(${uiState.restoredOriginalsCount})",
                                    style = MaterialTheme.typography.labelMedium,
                                    fontWeight = FontWeight.Bold,
                                    color = PhotoHubOrange
                                )
                            }
                        }
                        Text(
                            text = "Off by default so full-quality copies you downloaded stay untouched",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    }
                    Switch(
                        checked = uiState.includeRestoredOriginals,
                        onCheckedChange = onToggleIncludeRestored,
                        enabled = !uiState.isScanning && !uiState.isProcessing
                    )
                }
            }
        }
    }
}

@Composable
private fun CandidateRow(
    item: PhotoCandidate,
    thumbnail: android.graphics.Bitmap?,
    onClick: () -> Unit
) {
    val context = LocalContext.current
    val checkScale by animateFloatAsState(
        targetValue = if (item.isSelected) 1.08f else 1f,
        animationSpec = spring(dampingRatio = 0.6f, stiffness = 450f),
        label = "checkScale"
    )
    val badgeColor = when (item.state) {
        is PhotoCompressionState.Completed -> PhotoHubMint
        is PhotoCompressionState.ReadyToDelete -> PhotoHubAmber
        is PhotoCompressionState.AlreadyProxy -> PhotoHubOrange
        is PhotoCompressionState.Skipped, is PhotoCompressionState.Pending ->
            MaterialTheme.colorScheme.onSurfaceVariant
        is PhotoCompressionState.Failed -> PhotoHubRed
        else -> PhotoHubOrange
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(MaterialTheme.colorScheme.surface)
            .clickable(enabled = !item.state.isFinished, onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Icon(
            imageVector = if (item.isSelected) Icons.Rounded.CheckCircle else Icons.Rounded.RadioButtonUnchecked,
            contentDescription = null,
            tint = if (item.isSelected) PhotoHubOrange else MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.6f),
            modifier = Modifier
                .size(25.dp)
                .scale(checkScale)
                .alpha(if (item.state.isFinished) 0.3f else 1f)
        )

        Spacer(modifier = Modifier.width(12.dp))

        Box(
            modifier = Modifier
                .size(56.dp)
                .clip(RoundedCornerShape(12.dp))
                .background(MaterialTheme.colorScheme.surfaceVariant),
            contentAlignment = Alignment.BottomEnd
        ) {
            if (thumbnail != null) {
                Image(
                    bitmap = thumbnail.asImageBitmap(),
                    contentDescription = item.filename,
                    contentScale = ContentScale.Crop,
                    modifier = Modifier.fillMaxSize()
                )
            }
            if (item.isVideo) {
                Box(
                    modifier = Modifier
                        .padding(3.dp)
                        .clip(CircleShape)
                        .background(PhotoHubOrange)
                        .padding(4.dp)
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Videocam,
                        contentDescription = null,
                        tint = Color.White,
                        modifier = Modifier.size(10.dp)
                    )
                }
            }
        }

        Spacer(modifier = Modifier.width(12.dp))

        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    text = item.filename,
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f)
                )
                Spacer(modifier = Modifier.width(8.dp))
                Text(
                    text = item.estimatedSizeLabel(context),
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.Bold,
                    color = if (item.isVideo) PhotoHubOrange else MaterialTheme.colorScheme.onSurfaceVariant
                )
            }

            val dateSuffix = item.creationDateMs?.let { ms ->
                remember(ms) {
                    " · ${java.text.DateFormat.getDateInstance(java.text.DateFormat.MEDIUM).format(java.util.Date(ms))}"
                }
            }.orEmpty()
            Text(
                text = "${item.resolutionLabel}$dateSuffix",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )

            if (item.state !is PhotoCompressionState.Pending || item.isBackedUpOnServer) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                    if (item.state.isIntegrityVerified || item.isBackedUpOnServer) {
                        Icon(
                            imageVector = Icons.Rounded.Verified,
                            contentDescription = null,
                            tint = PhotoHubMint,
                            modifier = Modifier.size(14.dp)
                        )
                    }

                    val statusText = if (item.state is PhotoCompressionState.Pending && item.isBackedUpOnServer) {
                        "Backed Up"
                    } else {
                        item.state.label(context)
                    }
                    Text(
                        text = statusText,
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.Bold,
                        color = if (item.state is PhotoCompressionState.Pending && item.isBackedUpOnServer) PhotoHubMint else badgeColor,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }
        }
    }
}

@Composable
private fun GalleryProxyInspectionDialog(
    items: List<GalleryProxyInspectionItem>,
    busyItemId: String?,
    onRestore: (GalleryProxyInspectionItem) -> Unit,
    onShareOriginal: (GalleryProxyInspectionItem) -> Unit,
    onDismiss: () -> Unit
) {
    val context = LocalContext.current
    val proxyCount = items.count { it.kind == GalleryMediaKind.PROXY }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Text(
                text = if (proxyCount > 0) "$proxyCount Small Copy · ${items.size} Checked" else "${items.size} Full Quality",
                fontWeight = FontWeight.Bold
            )
        },
        text = {
            LazyColumn(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 420.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                items(items, key = { it.id }) { item ->
                    val isBusy = busyItemId == item.id
                    Surface(
                        shape = RoundedCornerShape(16.dp),
                        color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.55f),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Column(
                            modifier = Modifier.padding(10.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp)
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp)
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(48.dp)
                                        .clip(RoundedCornerShape(10.dp))
                                        .background(MaterialTheme.colorScheme.surface),
                                    contentAlignment = Alignment.Center
                                ) {
                                    if (item.thumbnail != null) {
                                        Image(
                                            bitmap = item.thumbnail.asImageBitmap(),
                                            contentDescription = item.displayName,
                                            contentScale = ContentScale.Crop,
                                            modifier = Modifier.fillMaxSize()
                                        )
                                    } else {
                                        Icon(
                                            if (item.isVideo) Icons.Rounded.Videocam else Icons.Rounded.Photo,
                                            contentDescription = null,
                                            tint = PhotoHubOrange
                                        )
                                    }
                                }
                                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                    Text(
                                        item.originalName ?: item.displayName,
                                        style = MaterialTheme.typography.bodyMedium,
                                        fontWeight = FontWeight.SemiBold,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                    val (verdictLabel, verdictColor) = when (item.kind) {
                                        GalleryMediaKind.PROXY -> "SMALL COPY" to PhotoHubOrange
                                        GalleryMediaKind.ORIGINAL_BACKED_UP -> "ORIGINAL · SYNCED" to PhotoHubMint
                                        GalleryMediaKind.ORIGINAL_UNBACKED -> "ORIGINAL" to MaterialTheme.colorScheme.onSurfaceVariant
                                        GalleryMediaKind.UNKNOWN -> "UNKNOWN" to MaterialTheme.colorScheme.onSurfaceVariant
                                    }
                                    WarmStatChip(text = verdictLabel, tint = verdictColor)
                                }
                            }

                            val localStr = Formatter.formatFileSize(context, item.localSizeBytes)
                            val origStr = item.originalSizeBytes?.takeIf { it > 0L }?.let {
                                " → ${Formatter.formatFileSize(context, it)}"
                            }.orEmpty()
                            Text(
                                "$localStr$origStr",
                                style = MaterialTheme.typography.labelMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )

                            if (item.kind == GalleryMediaKind.PROXY && !item.masterHash.isNullOrBlank()) {
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    SoftOrangeButton(
                                        text = "Share",
                                        icon = Icons.Rounded.IosShare,
                                        enabled = busyItemId == null,
                                        onClick = { onShareOriginal(item) },
                                        modifier = Modifier.weight(1f)
                                    )
                                    GradientPrimaryButton(
                                        text = if (item.isProtectedOriginal) "Restored" else "Restore",
                                        icon = Icons.Rounded.CloudDownload,
                                        enabled = busyItemId == null,
                                        loading = isBusy,
                                        onClick = { onRestore(item) },
                                        modifier = Modifier.weight(1f)
                                    )
                                }
                            }
                        }
                    }
                }
            }
        },
        confirmButton = {
            TextButton(onClick = onDismiss) { Text("Done", fontWeight = FontWeight.Bold) }
        }
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ReviewBeforeFreeingSpaceSheet(
    items: List<com.photohub.compressor.viewmodel.CleanupPreviewItem>,
    onDismiss: () -> Unit,
    onKeepAlways: (String) -> Unit,
    onConfirmSelected: (List<String>) -> Unit
) {
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = MaterialTheme.colorScheme.surface
    ) {
        ReviewBeforeFreeingSpaceContent(
            items = items,
            onDismiss = onDismiss,
            onKeepAlways = onKeepAlways,
            onConfirmSelected = onConfirmSelected
        )
    }
}

@Composable
internal fun ReviewBeforeFreeingSpaceContent(
    items: List<com.photohub.compressor.viewmodel.CleanupPreviewItem>,
    onDismiss: () -> Unit,
    onKeepAlways: (String) -> Unit,
    onConfirmSelected: (List<String>) -> Unit
) {
    val context = LocalContext.current
    var checkedIds by remember(items) {
        mutableStateOf(items.map { it.id }.toSet())
    }
    val selectedItems = items.filter { it.id in checkedIds }
    val selectedCount = selectedItems.size
    val selectedBytes = selectedItems.sumOf { it.savedBytes.coerceAtLeast(0L) }
    val selectedStr = Formatter.formatFileSize(context, selectedBytes)

    Box(
        modifier = Modifier.fillMaxWidth(),
        contentAlignment = Alignment.TopCenter
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .widthIn(max = 560.dp)
                .padding(horizontal = 20.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                Icon(Icons.Rounded.Verified, null, tint = PhotoHubMint, modifier = Modifier.size(22.dp))
                Text(
                    text = "Review Before Freeing Space",
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.ExtraBold,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f)
                )
            }

            Text(
                text = "Move $selectedCount backed-up original${if (selectedCount == 1) "" else "s"} to Trash · Free up $selectedStr",
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.SemiBold,
                color = PhotoHubOrange
            )

            LazyColumn(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f, fill = false),
                verticalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                items(items.size, key = { items[it].id }) { idx ->
                    val item = items[idx]
                    val isChecked = item.id in checkedIds
                    Surface(
                        shape = RoundedCornerShape(14.dp),
                        color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 10.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp)
                        ) {
                            Checkbox(
                                checked = isChecked,
                                onCheckedChange = { checked ->
                                    checkedIds = if (checked) checkedIds + item.id else checkedIds - item.id
                                }
                            )

                            Box(
                                modifier = Modifier
                                    .size(52.dp)
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(MaterialTheme.colorScheme.surfaceVariant),
                                contentAlignment = Alignment.Center
                            ) {
                                if (item.thumbnail != null) {
                                    Image(
                                        bitmap = item.thumbnail.asImageBitmap(),
                                        contentDescription = item.filename,
                                        contentScale = ContentScale.Crop,
                                        modifier = Modifier.fillMaxSize()
                                    )
                                } else {
                                    Icon(Icons.Rounded.Photo, null, tint = PhotoHubOrange)
                                }
                            }

                            Column(
                                modifier = Modifier.weight(1f),
                                verticalArrangement = Arrangement.spacedBy(4.dp)
                            ) {
                                Text(
                                    text = item.filename,
                                    style = MaterialTheme.typography.bodySmall,
                                    fontWeight = FontWeight.SemiBold,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                                ) {
                                    Surface(
                                        shape = RoundedCornerShape(999.dp),
                                        color = PhotoHubMint.copy(alpha = 0.16f)
                                    ) {
                                        Row(
                                            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(3.dp)
                                        ) {
                                            Icon(
                                                Icons.Rounded.CheckCircle,
                                                contentDescription = null,
                                                tint = PhotoHubMint,
                                                modifier = Modifier.size(11.dp)
                                            )
                                            Text(
                                                text = "Backed Up",
                                                style = MaterialTheme.typography.labelSmall,
                                                color = PhotoHubMint,
                                                fontWeight = FontWeight.Bold,
                                                maxLines = 1,
                                                softWrap = false
                                            )
                                        }
                                    }
                                    Text(
                                        text = Formatter.formatFileSize(context, item.savedBytes.coerceAtLeast(0L)),
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        maxLines = 1,
                                        softWrap = false,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                }
                            }

                            TextButton(
                                onClick = {
                                    checkedIds = checkedIds - item.id
                                    onKeepAlways(item.id)
                                },
                                modifier = Modifier.widthIn(min = 0.dp),
                                contentPadding = PaddingValues(horizontal = 6.dp, vertical = 4.dp)
                            ) {
                                Text(
                                    text = "Keep Always",
                                    style = MaterialTheme.typography.labelSmall,
                                    fontWeight = FontWeight.SemiBold,
                                    maxLines = 1,
                                    softWrap = false
                                )
                            }
                        }
                    }
                }
            }

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .navigationBarsPadding()
                    .padding(bottom = 16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.5f),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Text(
                        text = "Originals move to your phone's Trash for 30 days and stay downloadable anytime in your Server Gallery.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(12.dp)
                    )
                }

                Button(
                    onClick = { onConfirmSelected(selectedItems.map { it.id }) },
                    enabled = selectedCount > 0,
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 52.dp),
                    shape = RoundedCornerShape(14.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = PhotoHubOrange)
                ) {
                    Text(
                        text = "Move $selectedCount Original${if (selectedCount == 1) "" else "s"} to Trash",
                        fontWeight = FontWeight.Bold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }

                TextButton(
                    onClick = onDismiss,
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Text(
                        text = "Not Now",
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        softWrap = false
                    )
                }
            }
        }
    }
}

@Composable
internal fun TrashPrePromptDialog(
    onContinue: () -> Unit,
    onDismiss: () -> Unit
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        icon = {
            Icon(
                Icons.Rounded.VerifiedUser,
                contentDescription = null,
                tint = PhotoHubMint,
                modifier = Modifier.size(28.dp)
            )
        },
        title = {
            Text(
                text = "One Quick Confirmation from Android",
                fontWeight = FontWeight.ExtraBold,
                textAlign = TextAlign.Center
            )
        },
        text = {
            Text(
                text = "Next, Android will ask permission to move your backed-up originals to Trash. Your full-resolution files are already safely stored on your server, and compressed copies remain in your gallery.",
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
        },
        confirmButton = {
            Button(
                onClick = onContinue,
                colors = ButtonDefaults.buttonColors(containerColor = PhotoHubOrange)
            ) {
                Text("Got it, Continue", fontWeight = FontWeight.Bold)
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text("Cancel")
            }
        }
    )
}

@Composable
private fun DuplicateCleanerDialog(
    state: com.photohub.compressor.viewmodel.DuplicateCleanerUiState,
    onRescan: () -> Unit,
    onToggleItem: (String) -> Unit,
    onLoadThumb: (String) -> Unit,
    onAutoRemove: () -> Unit,
    onDismiss: () -> Unit
) {
    val context = LocalContext.current
    val selectedCount = state.selectedDeleteItems.size
    val freedStr = Formatter.formatFileSize(context, state.selectedFreedBytes)

    androidx.compose.ui.window.Dialog(
        onDismissRequest = { if (!state.isDeleting) onDismiss() },
        properties = androidx.compose.ui.window.DialogProperties(usePlatformDefaultWidth = false)
    ) {
        Surface(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding()
                .padding(top = 12.dp),
            shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
            color = MaterialTheme.colorScheme.background
        ) {
            Column(modifier = Modifier.fillMaxSize()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    TextButton(onClick = onDismiss, enabled = !state.isDeleting) {
                        Text("Close", fontWeight = FontWeight.Bold)
                    }
                    Text(
                        text = "Duplicate Cleaner",
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.ExtraBold,
                        textAlign = TextAlign.Center,
                        modifier = Modifier.weight(1f)
                    )
                    IconButton(onClick = onRescan, enabled = !state.isScanning && !state.isDeleting) {
                        Icon(Icons.Rounded.Refresh, contentDescription = "Rescan")
                    }
                }
                HorizontalDivider()

                when {
                    state.isScanning -> {
                        Column(
                            modifier = Modifier
                                .fillMaxSize()
                                .padding(28.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.Center
                        ) {
                            SunnyMascot(mood = MascotMood.UPLOADING, size = 116.dp)
                            Spacer(modifier = Modifier.height(16.dp))
                            Text(
                                text = "Scanning for Duplicates…",
                                style = MaterialTheme.typography.titleLarge,
                                fontWeight = FontWeight.ExtraBold
                            )
                            Spacer(modifier = Modifier.height(6.dp))
                            Text(
                                text = state.progressLabel,
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                textAlign = TextAlign.Center
                            )
                            Spacer(modifier = Modifier.height(16.dp))
                            val frac = (state.progressCurrent.toFloat() / state.progressTotal.coerceAtLeast(1).toFloat()).coerceIn(0f, 1f)
                            LinearProgressIndicator(
                                progress = { frac },
                                color = PhotoHubOrange,
                                trackColor = PhotoHubOrange.copy(alpha = 0.18f),
                                modifier = Modifier
                                    .width(240.dp)
                                    .height(7.dp)
                                    .clip(CircleShape)
                            )
                            Spacer(modifier = Modifier.height(12.dp))
                            Text(
                                text = "Checks duplicate proxies, exact SHA-256 files & visually identical copies locally on your phone.",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                textAlign = TextAlign.Center
                            )
                        }
                    }

                    state.result?.groups.isNullOrEmpty() -> {
                        Column(
                            modifier = Modifier
                                .fillMaxSize()
                                .padding(28.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.Center
                        ) {
                            SunnyMascot(mood = MascotMood.CELEBRATE, size = 124.dp)
                            Spacer(modifier = Modifier.height(16.dp))
                            if (state.completedRemovedCount > 0) {
                                val doneSize = Formatter.formatFileSize(context, state.completedFreedBytes)
                                Text(
                                    text = "Duplicates Removed!",
                                    style = MaterialTheme.typography.headlineSmall,
                                    fontWeight = FontWeight.ExtraBold
                                )
                                Spacer(modifier = Modifier.height(8.dp))
                                WarmStatChip(
                                    text = "Moved ${state.completedRemovedCount} duplicate(s) · ~$doneSize",
                                    tint = PhotoHubMint,
                                    icon = Icons.Rounded.AutoAwesome
                                )
                                Spacer(modifier = Modifier.height(10.dp))
                                Text(
                                    text = "Moved safely to Trash (recoverable for 30 days). The best copy of every photo was kept.",
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    textAlign = TextAlign.Center
                                )
                            } else {
                                Text(
                                    text = "No Duplicates Found",
                                    style = MaterialTheme.typography.headlineSmall,
                                    fontWeight = FontWeight.ExtraBold
                                )
                                Spacer(modifier = Modifier.height(8.dp))
                                Text(
                                    text = state.errorMessage
                                        ?: "Scanned ${state.result?.scannedCount ?: 0} item(s) on your phone. Your photo gallery is spotless!",
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    textAlign = TextAlign.Center
                                )
                            }
                            Spacer(modifier = Modifier.height(22.dp))
                            GradientPrimaryButton(
                                text = "Done",
                                icon = Icons.Rounded.Check,
                                onClick = onDismiss,
                                modifier = Modifier.widthIn(min = 180.dp)
                            )
                        }
                    }

                    else -> {
                        val groups = state.result!!.groups
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .background(MaterialTheme.colorScheme.surface)
                                .padding(horizontal = 16.dp, vertical = 10.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp)
                        ) {
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                WarmStatChip(
                                    text = "${groups.size} group(s) · $selectedCount dup(s)",
                                    tint = PhotoHubOrange,
                                    icon = Icons.Rounded.ContentCopy
                                )
                                WarmStatChip(
                                    text = "Free ~$freedStr",
                                    tint = PhotoHubMint,
                                    icon = Icons.Rounded.AutoAwesome
                                )
                            }
                            state.statusMessage?.let {
                                Text(it, style = MaterialTheme.typography.labelMedium, color = PhotoHubMint)
                            }
                            state.errorMessage?.let {
                                Text(it, style = MaterialTheme.typography.labelMedium, color = PhotoHubRed)
                            }
                        }

                        LazyColumn(
                            modifier = Modifier
                                .weight(1f)
                                .fillMaxWidth(),
                            contentPadding = PaddingValues(14.dp),
                            verticalArrangement = Arrangement.spacedBy(12.dp)
                        ) {
                            items(groups, key = { it.id }) { group ->
                                Surface(
                                    shape = RoundedCornerShape(18.dp),
                                    color = MaterialTheme.colorScheme.surface,
                                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant)
                                ) {
                                    Column(
                                        modifier = Modifier.padding(12.dp),
                                        verticalArrangement = Arrangement.spacedBy(10.dp)
                                    ) {
                                        Row(
                                            modifier = Modifier.fillMaxWidth(),
                                            verticalAlignment = Alignment.CenterVertically
                                        ) {
                                            WarmStatChip(text = group.reason.label, tint = PhotoHubOrange)
                                            Spacer(modifier = Modifier.width(8.dp))
                                            Text(
                                                text = "${group.items.size} copies",
                                                style = MaterialTheme.typography.labelMedium,
                                                color = MaterialTheme.colorScheme.onSurfaceVariant
                                            )
                                            Spacer(modifier = Modifier.weight(1f))
                                            Text(
                                                text = "Save ~${Formatter.formatFileSize(context, group.reclaimableBytes)}",
                                                style = MaterialTheme.typography.labelMedium,
                                                fontWeight = FontWeight.Bold,
                                                color = PhotoHubMint
                                            )
                                        }

                                        androidx.compose.foundation.lazy.LazyRow(
                                            horizontalArrangement = Arrangement.spacedBy(10.dp)
                                        ) {
                                            items(group.items.size) { idx ->
                                                val item = group.items[idx]
                                                LaunchedEffect(item.id) { onLoadThumb(item.id) }
                                                val isMarked = !item.isKeep && item.id in state.selectedDeleteIds
                                                val borderColor = when {
                                                    item.isKeep -> PhotoHubMint
                                                    isMarked -> PhotoHubRed
                                                    else -> MaterialTheme.colorScheme.outlineVariant
                                                }
                                                Column(
                                                    modifier = Modifier
                                                        .width(96.dp)
                                                        .clickable(enabled = !item.isKeep) { onToggleItem(item.id) },
                                                    verticalArrangement = Arrangement.spacedBy(4.dp)
                                                ) {
                                                    Box(
                                                        modifier = Modifier
                                                            .size(96.dp)
                                                            .clip(RoundedCornerShape(12.dp))
                                                            .background(MaterialTheme.colorScheme.surfaceVariant)
                                                            .clickable(enabled = !item.isKeep) { onToggleItem(item.id) },
                                                        contentAlignment = Alignment.Center
                                                    ) {
                                                        val bmp = state.thumbnails[item.id]
                                                        if (bmp != null) {
                                                            Image(
                                                                bitmap = bmp.asImageBitmap(),
                                                                contentDescription = item.filename,
                                                                contentScale = ContentScale.Crop,
                                                                modifier = Modifier.fillMaxSize()
                                                            )
                                                        } else {
                                                            Icon(
                                                                if (item.isVideo) Icons.Rounded.Videocam else Icons.Rounded.Photo,
                                                                contentDescription = null,
                                                                tint = PhotoHubOrange
                                                            )
                                                        }
                                                        Surface(
                                                            modifier = Modifier
                                                                .align(Alignment.TopStart)
                                                                .padding(5.dp),
                                                            shape = CircleShape,
                                                            color = when {
                                                                item.isKeep -> PhotoHubMint
                                                                isMarked -> PhotoHubRed
                                                                else -> Color.Black.copy(alpha = 0.65f)
                                                            }
                                                        ) {
                                                            Text(
                                                                text = when {
                                                                    item.isKeep -> "KEEP"
                                                                    isMarked -> "REMOVE"
                                                                    else -> "SKIP"
                                                                },
                                                                style = MaterialTheme.typography.labelSmall,
                                                                fontWeight = FontWeight.ExtraBold,
                                                                color = Color.White,
                                                                modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp)
                                                            )
                                                        }
                                                        Surface(
                                                            modifier = Modifier.fillMaxSize(),
                                                            shape = RoundedCornerShape(12.dp),
                                                            color = Color.Transparent,
                                                            border = BorderStroke(2.5.dp, borderColor)
                                                        ) {}
                                                    }
                                                    Text(
                                                        text = Formatter.formatFileSize(context, item.sizeBytes.coerceAtLeast(0L)),
                                                        style = MaterialTheme.typography.labelSmall,
                                                        fontWeight = FontWeight.Bold,
                                                        maxLines = 1
                                                    )
                                                    Text(
                                                        text = if (item.isProxy) "Small Copy" else "${item.width}×${item.height}",
                                                        style = MaterialTheme.typography.labelSmall,
                                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                                        maxLines = 1
                                                    )
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        Surface(
                            color = MaterialTheme.colorScheme.surface,
                            tonalElevation = 4.dp,
                            shadowElevation = 8.dp
                        ) {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 16.dp, vertical = 12.dp),
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(6.dp)
                            ) {
                                GradientPrimaryButton(
                                    text = if (state.isDeleting) {
                                        "Removing Duplicates…"
                                    } else {
                                        "Auto Remove $selectedCount Duplicate${if (selectedCount == 1) "" else "s"} (~$freedStr)"
                                    },
                                    icon = Icons.Rounded.DeleteSweep,
                                    enabled = selectedCount > 0 && !state.isDeleting,
                                    loading = state.isDeleting,
                                    onClick = onAutoRemove,
                                    modifier = Modifier.fillMaxWidth()
                                )
                                Text(
                                    text = "Always keeps the best original · Removed copies stay in Trash for 30 days",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    textAlign = TextAlign.Center
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

private fun openAppSettings(context: android.content.Context) {
    val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
        data = Uri.fromParts("package", context.packageName, null)
        flags = Intent.FLAG_ACTIVITY_NEW_TASK
    }
    context.startActivity(intent)
}

@Preview(name = "Compact 360dp", widthDp = 360, heightDp = 640, showBackground = true)
@Preview(name = "Standard 411dp", widthDp = 411, heightDp = 891, showBackground = true)
@Preview(name = "Large Font 1.35x", widthDp = 360, heightDp = 640, fontScale = 1.35f, showBackground = true)
@Composable
private fun ReviewBeforeFreeingSpaceSheetPreview() {
    PhotoHubTheme {
        Surface(color = MaterialTheme.colorScheme.surface) {
            ReviewBeforeFreeingSpaceContent(
                items = listOf(
                    com.photohub.compressor.viewmodel.CleanupPreviewItem(
                        id = "1",
                        filename = "PXL_20261206_152104_VERY_LONG_FILENAME.MP4",
                        savedBytes = 48_500_000L,
                        thumbnail = null
                    ),
                    com.photohub.compressor.viewmodel.CleanupPreviewItem(
                        id = "2",
                        filename = "IMG_20261205_091122.HEIC",
                        savedBytes = 6_200_000L,
                        thumbnail = null
                    ),
                    com.photohub.compressor.viewmodel.CleanupPreviewItem(
                        id = "3",
                        filename = "VID_20261204_184500_4K.MOV",
                        savedBytes = 214_800_000L,
                        thumbnail = null
                    )
                ),
                onDismiss = {},
                onKeepAlways = {},
                onConfirmSelected = {}
            )
        }
    }
}
