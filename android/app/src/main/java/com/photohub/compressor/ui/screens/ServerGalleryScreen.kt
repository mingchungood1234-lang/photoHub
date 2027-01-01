package com.photohub.compressor.ui.screens

import android.app.Activity
import android.content.ComponentName
import android.content.ContextWrapper
import android.content.Intent
import android.text.format.Formatter
import android.view.WindowManager
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.grid.*
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.photohub.compressor.ShareOriginalActivity
import com.photohub.compressor.data.AppSettings
import com.photohub.compressor.data.CleanupSuggestionsResult
import com.photohub.compressor.data.ServerAlbum
import com.photohub.compressor.data.ServerPhoto
import com.photohub.compressor.media.MediaLibraryService
import com.photohub.compressor.media.ProxyGenerator
import com.photohub.compressor.media.ShareUtils
import com.photohub.compressor.network.PhotoHubApiClient
import com.photohub.compressor.sync.LocalProxySyncManager
import com.photohub.compressor.sync.LocalProxyTracker
import com.photohub.compressor.sync.WipeRecoveryPlanner
import com.photohub.compressor.sync.WipeRecoveryRunner
import com.photohub.compressor.ui.components.CloudLoadingSkeleton
import com.photohub.compressor.ui.components.GradientPrimaryButton
import com.photohub.compressor.ui.components.MascotMood
import com.photohub.compressor.ui.components.PulsingStatusDot
import com.photohub.compressor.ui.components.SoftOrangeButton
import com.photohub.compressor.ui.components.SunnyMascot
import com.photohub.compressor.ui.components.WarmShimmerBox
import com.photohub.compressor.ui.theme.PhotoHubAmber
import com.photohub.compressor.ui.theme.PhotoHubDeepOrange
import com.photohub.compressor.ui.theme.PhotoHubGreen
import com.photohub.compressor.ui.theme.PhotoHubMint
import com.photohub.compressor.ui.theme.PhotoHubOrange
import com.photohub.compressor.ui.theme.PhotoHubRed
import com.photohub.compressor.viewmodel.*
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch
import java.io.File
import java.util.Locale
import kotlin.math.roundToInt

@OptIn(ExperimentalMaterial3Api::class, ExperimentalFoundationApi::class)
@Composable
fun ServerGalleryScreen(
    viewModel: ServerGalleryViewModel,
    syncManager: LocalProxySyncManager
) {
    val context = LocalContext.current
    val uiState by viewModel.uiState.collectAsStateWithLifecycle()
    val syncState by syncManager.state.collectAsStateWithLifecycle()
    val detailState by viewModel.detailState.collectAsStateWithLifecycle()

    val scope = rememberCoroutineScope()
    val gridState = rememberLazyGridState()
    var showMenu by remember { mutableStateOf(false) }
    var showSearchBar by remember { mutableStateOf(false) }
    var showAlbumsDialog by remember { mutableStateOf(false) }
    var showCleanupDialog by remember { mutableStateOf(false) }
    var showRestoreMissingProxiesDialog by remember { mutableStateOf(false) }
    var pendingRestoreIncludeProtected by remember { mutableStateOf<Boolean?>(null) }

    if (showAlbumsDialog) {
        ServerAlbumsDialog(
            selectedHashes = uiState.selectedHashes.toList(),
            onDismiss = { showAlbumsDialog = false },
            onSelectAlbum = { album ->
                showAlbumsDialog = false
                viewModel.selectAlbum(album)
            },
            onAddedToAlbum = { albumName, count ->
                showAlbumsDialog = false
                viewModel.notifyAddedToAlbum(albumName, count)
            }
        )
    }
    if (showCleanupDialog) {
        SmartCleanupDialog(
            onDismiss = { showCleanupDialog = false },
            onTrashCompleted = {
                showCleanupDialog = false
                viewModel.loadPhotos()
            }
        )
    }
    if (showRestoreMissingProxiesDialog) {
        RestoreMissingProxiesDialog(
            onDismiss = { restored ->
                showRestoreMissingProxiesDialog = false
                if (restored > 0) viewModel.loadPhotos()
            }
        )
    }

    val mediaPicker = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.PickVisualMedia()
    ) { uri ->
        if (uri != null) viewModel.resolvePickedGalleryUri(uri)
    }

    val galleryPermLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestMultiplePermissions()
    ) { _ ->
        val includeProtected = pendingRestoreIncludeProtected
        pendingRestoreIncludeProtected = null
        if (includeProtected != null) {
            if (viewModel.canWriteGallery()) {
                viewModel.executeRestoreConfirm(includeProtected)
            } else {
                viewModel.dismissRestoreConfirm()
                viewModel.reportRestorePermissionDenied()
            }
        }
    }

    fun triggerConfirmedRestore(includeAlreadyRestored: Boolean) {
        if (viewModel.canWriteGallery()) {
            viewModel.executeRestoreConfirm(includeAlreadyRestored)
        } else {
            pendingRestoreIncludeProtected = includeAlreadyRestored
            galleryPermLauncher.launch(MediaLibraryService.galleryReadWritePermissions())
        }
    }

    BackHandler(enabled = detailState == null && (uiState.isSelectionMode || uiState.activeAlbumFilter != null)) {
        if (uiState.isSelectionMode) {
            viewModel.exitSelectionMode()
        } else if (uiState.activeAlbumFilter != null) {
            viewModel.clearAlbumFilter()
            showAlbumsDialog = true
        }
    }

    LaunchedEffect(Unit) {
        viewModel.onEnterScreen()
        viewModel.reconcileCloudIfDirty()
    }

    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                viewModel.reconcileCloudIfDirty()
                viewModel.syncIfStale(minIntervalMs = 4_000L)
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    LaunchedEffect(uiState.shareFileReady) {
        val file = uiState.shareFileReady ?: return@LaunchedEffect
        shareFileViaChooser(context, file)
        viewModel.clearShareFileReady()
    }

    if (uiState.pickerErrorMessage != null) {
        AlertDialog(
            onDismissRequest = { viewModel.clearPickerError() },
            title = { Text("Cannot Resolve Original") },
            text = { Text(uiState.pickerErrorMessage.orEmpty()) },
            confirmButton = {
                TextButton(onClick = { viewModel.clearPickerError() }) { Text("OK") }
            }
        )
    }

    uiState.restoreConfirmRequest?.let { req ->
        BatchRestoreConfirmDialog(
            request = req,
            onDismiss = { viewModel.dismissRestoreConfirm() },
            onConfirm = { includeProtected -> triggerConfirmedRestore(includeProtected) }
        )
    }

    uiState.deleteConfirmTargets?.let { targets ->
        val totalBytes = targets.sumOf { maxOf(0L, it.size) }
        val sizeStr = Formatter.formatFileSize(context, totalBytes)
        val permanent = uiState.deleteConfirmIsPermanent
        val proxiedCount = if (permanent) viewModel.countProxiedOnDevice(targets) else 0
        AlertDialog(
            onDismissRequest = { viewModel.dismissDeleteConfirm() },
            title = { Text(if (permanent) "Empty Trash Permanently?" else "Move to Trash?") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(
                        when {
                            permanent && proxiedCount > 0 ->
                                "$proxiedCount item(s) in Trash (~$sizeStr) only have compressed proxies on your phone. Emptying Trash will permanently delete their full-resolution originals from the server."
                            permanent ->
                                "Permanently delete ${targets.size} item(s) (~$sizeStr) from your server? This cannot be undone."
                            else ->
                                "Move ${targets.size} item(s) (~$sizeStr) to Trash? You can restore them anytime within 30 days."
                        }
                    )
                    if (permanent && proxiedCount > 0) {
                        Button(
                            onClick = { viewModel.restoreOriginalsBeforeEmptyingTrash(targets) },
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Text("Restore Originals to Phone First", fontWeight = FontWeight.Bold)
                        }
                    }
                }
            },
            confirmButton = {
                Button(
                    onClick = { viewModel.executeDeleteSelected() },
                    colors = ButtonDefaults.buttonColors(
                        containerColor = MaterialTheme.colorScheme.error,
                        contentColor = MaterialTheme.colorScheme.onError
                    )
                ) {
                    Text(
                        when {
                            permanent && proxiedCount > 0 -> "Empty Trash Without Restoring"
                            permanent -> "Delete Forever (${targets.size})"
                            else -> "Move to Trash (${targets.size})"
                        }
                    )
                }
            },
            dismissButton = {
                TextButton(onClick = { viewModel.dismissDeleteConfirm() }) {
                    Text("Cancel")
                }
            }
        )
    }

    if (detailState != null) {
        val visibleList = uiState.visiblePhotos
        val activeHash = detailState!!.photo.hash
        val initIdx = visibleList.indexOfFirst { it.hash.equals(activeHash, ignoreCase = true) }.coerceAtLeast(0)
        ServerPhotoDetailDialog(
            detail = detailState!!,
            allPhotos = if (visibleList.isNotEmpty()) visibleList else listOf(detailState!!.photo),
            initialIndex = initIdx,
            getCachedThumbnail = { hash -> viewModel.getCachedThumbnail(hash) },
            onPageChanged = { photo -> viewModel.openPhotoDetail(photo) },
            onDismiss = { viewModel.closePhotoDetail() },
            onCreateProxy = { viewModel.createProxyForDetail() },
            onShareOriginal = { viewModel.shareOriginalFromDetail() },
            onSaveProxy = { viewModel.saveProxyToGalleryFromDetail() },
            onRestoreOriginal = { viewModel.restoreFullMasterFromDetail() },
            onDeleteFromServer = { viewModel.deletePhotoFromDetail() },
            onRestoreFromTrash = { viewModel.restorePhotoFromTrashDetail() },
            onToggleFavorite = { viewModel.toggleFavoriteFromDetail() },
            onCreateShareLink = { title, hours, pass -> viewModel.createShareLinkFromDetail(title, hours, pass) },
            onClearShareLink = { viewModel.clearCreatedShareLink() },
            onToggleProtection = { viewModel.updateOriginalProtection(it) },
            onViewOnMap = { targetPhoto -> viewModel.focusPhotoOnMap(targetPhoto) },
            onShareFileConsumed = { file ->
                shareFileViaChooser(context, file)
                viewModel.clearDetailShareFile()
            }
        )
    }

    val hasUnproxiedBanner = uiState.unproxiedCount > 0 || uiState.isBatchProxying || uiState.batchBannerMessage != null
    val hasRestoreBanner = uiState.isBatchRestoring || uiState.isBatchUpdatingProtection || uiState.restoreBannerMessage != null
    val hasDeleteBanner = uiState.isBatchDeleting || uiState.deleteBannerMessage != null

    // Build flat index offsets for scrolling to years & scrubber positions (accounts for Hero + Control Bar + active banners)
    val anchorIndices = remember(
        uiState.timeline,
        uiState.timelineGrouping,
        uiState.errorMessage,
        hasUnproxiedBanner,
        hasRestoreBanner,
        hasDeleteBanner,
        uiState.isViewingTrash,
        syncState.isSyncing
    ) {
        val map = mutableMapOf<String, Int>()
        val sectionIndices = mutableListOf<Int>()
        var idx = 1 // CompactFilterChipRow
        if (uiState.errorMessage != null) idx++
        if (hasUnproxiedBanner) idx++
        if (hasRestoreBanner) idx++
        if (hasDeleteBanner) idx++
        if (uiState.isViewingTrash) idx++
        if (syncState.isSyncing) idx++
        for (sec in uiState.timeline.sections) {
            if (sec.startsNewYear && uiState.timelineGrouping != ServerTimelineGrouping.YEAR) {
                map["year-${sec.yearLabel}"] = idx
                idx++
            } else if (uiState.timelineGrouping == ServerTimelineGrouping.YEAR) {
                map["year-${sec.yearLabel}"] = idx
            }
            map[sec.anchorId] = idx
            sectionIndices.add(idx)
            idx++ // section header
            idx += sec.photos.size
        }
        map to sectionIndices
    }

    val visibleFlatPhotos = remember(uiState.timeline) { uiState.visiblePhotos }
    val visibleIndexByHash = remember(visibleFlatPhotos) {
        HashMap<String, Int>(visibleFlatPhotos.size * 2).apply {
            visibleFlatPhotos.forEachIndexed { idx, item ->
                put(item.hash.lowercase(Locale.ROOT), idx)
            }
        }
    }

    // Smooth lookahead prefetching: warms upcoming ~15 native Gallery thumbnails into RAM as user scrolls.
    LaunchedEffect(gridState, visibleFlatPhotos) {
        if (visibleFlatPhotos.isEmpty()) return@LaunchedEffect
        snapshotFlow {
            gridState.layoutInfo.visibleItemsInfo.lastOrNull()?.key as? String
        }
            .distinctUntilChanged()
            .collect { lastKey ->
                if (lastKey != null && lastKey.startsWith("tile-")) {
                    val lastHash = lastKey.substringAfterLast('-').lowercase(Locale.ROOT)
                    val idx = visibleIndexByHash[lastHash]
                    if (idx != null) {
                        val start = (idx + 1).coerceAtMost(visibleFlatPhotos.size)
                        val end = (idx + 16).coerceAtMost(visibleFlatPhotos.size)
                        if (start < end) {
                            viewModel.prefetchLocalGridThumbnails(visibleFlatPhotos.subList(start, end))
                        }
                    }
                } else if (lastKey == null) {
                    viewModel.prefetchLocalGridThumbnails(visibleFlatPhotos.take(15))
                }
            }
    }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        topBar = {
            if (uiState.isSelectionMode) {
                val visible = uiState.visiblePhotos
                val allVisibleSelected = visible.isNotEmpty() &&
                    visible.all { it.hash.lowercase(Locale.ROOT) in uiState.selectedHashes }
                TopAppBar(
                    colors = TopAppBarDefaults.topAppBarColors(
                        containerColor = MaterialTheme.colorScheme.background
                    ),
                    title = {
                        Text("${uiState.selectedHashes.size} Selected", fontWeight = FontWeight.ExtraBold)
                    },
                    navigationIcon = {
                        TextButton(onClick = {
                            if (allVisibleSelected) viewModel.clearSelection() else viewModel.selectAllVisible()
                        }) {
                            Text(if (allVisibleSelected) "Clear" else "Select All", fontWeight = FontWeight.Bold)
                        }
                    },
                    actions = {
                        TextButton(onClick = { viewModel.exitSelectionMode() }) {
                            Text("Done", fontWeight = FontWeight.Bold)
                        }
                    }
                )
            } else {
                val activeAlbum = uiState.activeAlbumFilter
                Column {
                    TopAppBar(
                        navigationIcon = {
                            if (activeAlbum != null) {
                                IconButton(
                                    onClick = {
                                        viewModel.exitSelectionMode()
                                        viewModel.clearAlbumFilter()
                                        showAlbumsDialog = true
                                    }
                                ) {
                                    Icon(
                                        imageVector = Icons.AutoMirrored.Rounded.ArrowBack,
                                        contentDescription = "Back to Albums"
                                    )
                                }
                            }
                        },
                        title = {
                            if (activeAlbum != null) {
                                Column {
                                    Text(
                                        text = activeAlbum.name,
                                        fontWeight = FontWeight.ExtraBold,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                    Text(
                                        text = "${uiState.visiblePhotos.size} item${if (uiState.visiblePhotos.size == 1) "" else "s"}",
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant
                                    )
                                }
                            } else {
                                Text("Cloud", fontWeight = FontWeight.ExtraBold)
                            }
                        },
                        colors = TopAppBarDefaults.topAppBarColors(
                            containerColor = MaterialTheme.colorScheme.background
                        ),
                        actions = {
                            // 1. Search Toggle
                            IconButton(onClick = {
                                showSearchBar = !showSearchBar
                                if (!showSearchBar && uiState.searchQuery.isNotEmpty()) {
                                    viewModel.setSearchQuery("")
                                }
                            }) {
                                Icon(
                                    imageVector = if (showSearchBar || uiState.searchQuery.isNotBlank()) Icons.Rounded.Close else Icons.Rounded.Search,
                                    contentDescription = "Search"
                                )
                            }

                            // 2. Overflow Menu (`⋮`)
                            Box {
                                IconButton(onClick = { showMenu = true }) {
                                    Icon(
                                        imageVector = Icons.Rounded.MoreVert,
                                        contentDescription = "More actions",
                                        tint = if (uiState.hasActiveFilter) PhotoHubOrange else LocalContentColor.current
                                    )
                                }
                                DropdownMenu(expanded = showMenu, onDismissRequest = { showMenu = false }) {
                                    val usedStr = Formatter.formatFileSize(context, uiState.totalServerBytes)
                                    Text(
                                        "Cloud: $usedStr · ${uiState.photos.size} items",
                                        style = MaterialTheme.typography.labelSmall,
                                        fontWeight = FontWeight.Bold,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp)
                                    )
                                    HorizontalDivider()

                                    if (uiState.photos.isNotEmpty()) {
                                        DropdownMenuItem(
                                            text = { Text("Select Items") },
                                            leadingIcon = { Icon(Icons.Rounded.CheckBox, null) },
                                            enabled = !uiState.isBatchRestoring && !uiState.isBatchProxying && !uiState.isBatchDeleting && !uiState.isBatchUpdatingProtection,
                                            onClick = {
                                                showMenu = false
                                                viewModel.enterSelectionMode()
                                            }
                                        )
                                    }

                                    DropdownMenuItem(
                                        text = { Text(if (uiState.isLoading) "Syncing…" else "Sync Now") },
                                        leadingIcon = { Icon(Icons.Rounded.Refresh, null) },
                                        enabled = !uiState.isLoading,
                                        onClick = {
                                            showMenu = false
                                            viewModel.loadPhotos()
                                        }
                                    )

                                    HorizontalDivider()
                                    Text(
                                        "More Filters",
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp)
                                    )
                                    DropdownMenuItem(
                                        text = { Text("Videos") },
                                        leadingIcon = {
                                            if (uiState.mediaTypeFilter == ServerMediaTypeFilter.VIDEOS) Icon(Icons.Rounded.Check, null)
                                        },
                                        onClick = {
                                            viewModel.setMediaTypeFilter(ServerMediaTypeFilter.VIDEOS)
                                            showMenu = false
                                        }
                                    )
                                    DropdownMenuItem(
                                        text = { Text("Protected Originals") },
                                        leadingIcon = {
                                            if (uiState.mediaTypeFilter == ServerMediaTypeFilter.PROTECTED) Icon(Icons.Rounded.Check, null)
                                        },
                                        onClick = {
                                            viewModel.setMediaTypeFilter(ServerMediaTypeFilter.PROTECTED)
                                            showMenu = false
                                        }
                                    )
                                    DropdownMenuItem(
                                        text = { Text(if (uiState.trashCount > 0) "Trash (${uiState.trashCount})" else "Trash") },
                                        leadingIcon = {
                                            if (uiState.mediaTypeFilter == ServerMediaTypeFilter.TRASH) Icon(Icons.Rounded.Check, null)
                                        },
                                        onClick = {
                                            viewModel.setMediaTypeFilter(ServerMediaTypeFilter.TRASH)
                                            showMenu = false
                                        }
                                    )

                                    HorizontalDivider()
                                    Text(
                                        "Group By",
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp)
                                    )
                                    ServerTimelineGrouping.entries.forEach { mode ->
                                        DropdownMenuItem(
                                            text = { Text(mode.title) },
                                            leadingIcon = {
                                                if (uiState.timelineGrouping == mode) Icon(Icons.Rounded.Check, null)
                                            },
                                            onClick = {
                                                viewModel.setTimelineGrouping(mode)
                                                showMenu = false
                                            }
                                        )
                                    }

                                    HorizontalDivider()
                                    DropdownMenuItem(
                                        text = { Text("Restore Missing") },
                                        leadingIcon = { Icon(Icons.Rounded.CloudDownload, null) },
                                        onClick = {
                                            showMenu = false
                                            showRestoreMissingProxiesDialog = true
                                        }
                                    )
                                    DropdownMenuItem(
                                        text = { Text("Smart Cleanup") },
                                        leadingIcon = { Icon(Icons.Rounded.AutoFixHigh, null) },
                                        onClick = {
                                            showMenu = false
                                            showCleanupDialog = true
                                        }
                                    )
                                    DropdownMenuItem(
                                        text = { Text("Share Original from Gallery") },
                                        leadingIcon = { Icon(Icons.Rounded.IosShare, null) },
                                        enabled = !uiState.isResolvingPick,
                                        onClick = {
                                            showMenu = false
                                            mediaPicker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo))
                                        }
                                    )
                                }
                            }
                        }
                    )

                    if (showSearchBar) {
                        OutlinedTextField(
                            value = uiState.searchQuery,
                            onValueChange = { viewModel.setSearchQuery(it) },
                            placeholder = { Text("Search photos, places, dates…") },
                            singleLine = true,
                            leadingIcon = { Icon(Icons.Rounded.Search, null) },
                            trailingIcon = {
                                if (uiState.searchQuery.isNotEmpty()) {
                                    IconButton(onClick = { viewModel.setSearchQuery("") }) {
                                        Icon(Icons.Rounded.Close, contentDescription = "Clear search")
                                    }
                                }
                            },
                            shape = RoundedCornerShape(14.dp),
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 12.dp, vertical = 4.dp)
                        )
                    }
                }
            }
        }
    ) { padding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
        ) {
            when {
                uiState.isLoading && uiState.photos.isEmpty() -> {
                    CloudLoadingSkeleton()
                }
                uiState.errorMessage != null && uiState.photos.isEmpty() -> {
                    Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        Surface(
                            shape = RoundedCornerShape(24.dp),
                            color = MaterialTheme.colorScheme.surface,
                            border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 24.dp)
                        ) {
                            Column(
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(12.dp),
                                modifier = Modifier.padding(24.dp)
                            ) {
                                SunnyMascot(mood = MascotMood.ALERT, size = 114.dp)
                                Text(
                                    "Could Not Reach Cloud",
                                    style = MaterialTheme.typography.titleLarge,
                                    fontWeight = FontWeight.ExtraBold
                                )
                                Text(
                                    uiState.errorMessage.orEmpty(),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    textAlign = TextAlign.Center,
                                    maxLines = 3,
                                    overflow = TextOverflow.Ellipsis
                                )
                                GradientPrimaryButton(
                                    text = "Retry Connection",
                                    icon = Icons.Rounded.Refresh,
                                    onClick = { viewModel.loadPhotos() }
                                )
                            }
                        }
                    }
                }
                uiState.photos.isEmpty() -> {
                    Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        Surface(
                            shape = RoundedCornerShape(24.dp),
                            color = MaterialTheme.colorScheme.surface,
                            border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 24.dp)
                        ) {
                            Column(
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(12.dp),
                                modifier = Modifier.padding(24.dp)
                            ) {
                                SunnyMascot(mood = MascotMood.SLEEPING, size = 118.dp)
                                Text(
                                    "No Cloud Backups Yet",
                                    style = MaterialTheme.typography.titleLarge,
                                    fontWeight = FontWeight.ExtraBold
                                )
                                Text(
                                    "Head to the Backup tab to upload your first full-resolution photos & videos.",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    textAlign = TextAlign.Center
                                )
                                GradientPrimaryButton(
                                    text = "Refresh Cloud",
                                    icon = Icons.Rounded.Refresh,
                                    onClick = { viewModel.loadPhotos() }
                                )
                            }
                        }
                    }
                }
                else -> {
                    Box(modifier = Modifier.fillMaxSize()) {
                        LazyVerticalGrid(
                            columns = GridCells.Adaptive(minSize = 104.dp),
                            state = gridState,
                            contentPadding = PaddingValues(
                                start = 12.dp,
                                end = 12.dp,
                                top = 8.dp,
                                bottom = if (uiState.isSelectionMode) 96.dp else 20.dp
                            ),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                            modifier = Modifier.fillMaxSize()
                        ) {
                            // Hide top filter chip strip while inside an opened album so header stays unambiguous
                            if (uiState.activeAlbumFilter == null) {
                                item(key = "cloud-filter-row", span = { GridItemSpan(maxLineSpan) }) {
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .horizontalScroll(rememberScrollState())
                                            .padding(bottom = 4.dp),
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        verticalAlignment = Alignment.CenterVertically
                                    ) {
                                        FilterChip(
                                            selected = uiState.mediaTypeFilter == ServerMediaTypeFilter.ALL && uiState.filterMode == ServerGalleryFilter.ALL,
                                            onClick = {
                                                viewModel.setMediaTypeFilter(ServerMediaTypeFilter.ALL)
                                                viewModel.setFilterMode(ServerGalleryFilter.ALL)
                                            },
                                            label = { Text("All") }
                                        )
                                        FilterChip(
                                            selected = false,
                                            onClick = { showAlbumsDialog = true },
                                            label = { Text("Albums") }
                                        )
                                        FilterChip(
                                            selected = uiState.mediaTypeFilter == ServerMediaTypeFilter.MAP,
                                            onClick = { viewModel.setMediaTypeFilter(ServerMediaTypeFilter.MAP) },
                                            label = { Text("Map") }
                                        )
                                        FilterChip(
                                            selected = uiState.mediaTypeFilter == ServerMediaTypeFilter.FAVORITES,
                                            onClick = { viewModel.setMediaTypeFilter(ServerMediaTypeFilter.FAVORITES) },
                                            label = { Text("Favorites") }
                                        )

                                        val secondaryActive = uiState.mediaTypeFilter == ServerMediaTypeFilter.VIDEOS ||
                                            uiState.mediaTypeFilter == ServerMediaTypeFilter.PROTECTED ||
                                            uiState.mediaTypeFilter == ServerMediaTypeFilter.TRASH
                                        if (secondaryActive) {
                                            InputChip(
                                                selected = true,
                                                onClick = { viewModel.setMediaTypeFilter(ServerMediaTypeFilter.ALL) },
                                                label = { Text(uiState.mediaTypeFilter.title) },
                                                trailingIcon = {
                                                    Icon(Icons.Rounded.Close, contentDescription = "Clear filter", modifier = Modifier.size(16.dp))
                                                }
                                            )
                                        }
                                    }
                                }
                            }

                            uiState.errorMessage?.let { err ->
                                item(key = "cloud-offline-banner", span = { GridItemSpan(maxLineSpan) }) {
                                    Surface(
                                        shape = RoundedCornerShape(14.dp),
                                        color = MaterialTheme.colorScheme.primaryContainer,
                                        border = BorderStroke(1.dp, PhotoHubOrange.copy(alpha = 0.32f)),
                                        modifier = Modifier.fillMaxWidth().padding(vertical = 2.dp)
                                    ) {
                                        Row(
                                            modifier = Modifier.padding(horizontal = 14.dp, vertical = 9.dp),
                                            verticalAlignment = Alignment.CenterVertically
                                        ) {
                                            Icon(Icons.Rounded.WifiOff, null, tint = PhotoHubOrange, modifier = Modifier.size(16.dp))
                                            Spacer(modifier = Modifier.width(8.dp))
                                            Text(
                                                "Offline previews · $err",
                                                style = MaterialTheme.typography.bodySmall,
                                                fontWeight = FontWeight.Medium,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis
                                            )
                                        }
                                    }
                                }
                            }

                            if (hasUnproxiedBanner) {
                                item(key = "cloud-unproxied-banner", span = { GridItemSpan(maxLineSpan) }) {
                                    UnproxiedBanner(uiState = uiState, viewModel = viewModel)
                                }
                            }

                            if (hasRestoreBanner) {
                                item(key = "cloud-restore-banner", span = { GridItemSpan(maxLineSpan) }) {
                                    RestoreOriginalsBanner(uiState = uiState, viewModel = viewModel)
                                }
                            }

                            if (hasDeleteBanner) {
                                item(key = "cloud-delete-banner", span = { GridItemSpan(maxLineSpan) }) {
                                    DeletePhotosBanner(uiState = uiState, viewModel = viewModel)
                                }
                            }

                            if (uiState.isViewingTrash) {
                                item(key = "cloud-trash-info-banner", span = { GridItemSpan(maxLineSpan) }) {
                                    Surface(
                                        shape = RoundedCornerShape(16.dp),
                                        color = PhotoHubRed.copy(alpha = 0.08f),
                                        border = BorderStroke(1.dp, PhotoHubRed.copy(alpha = 0.28f)),
                                        modifier = Modifier.fillMaxWidth().padding(vertical = 2.dp)
                                    ) {
                                        Row(
                                            modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(10.dp)
                                        ) {
                                            Icon(Icons.Rounded.DeleteSweep, null, tint = PhotoHubRed, modifier = Modifier.size(20.dp))
                                            Column(modifier = Modifier.weight(1f)) {
                                                Text(
                                                    "Trash · 30-Day Safety Bin",
                                                    style = MaterialTheme.typography.labelMedium,
                                                    fontWeight = FontWeight.ExtraBold
                                                )
                                                Text(
                                                    if (uiState.trashPhotos.isEmpty()) "No deleted items."
                                                    else "${uiState.trashPhotos.size} item(s) · Auto-removed after 30 days",
                                                    style = MaterialTheme.typography.labelSmall,
                                                    color = MaterialTheme.colorScheme.onSurfaceVariant
                                                )
                                            }
                                            if (uiState.trashPhotos.isNotEmpty()) {
                                                Button(
                                                    onClick = { viewModel.requestEmptyTrashAll() },
                                                    colors = ButtonDefaults.buttonColors(containerColor = PhotoHubRed),
                                                    shape = CircleShape,
                                                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                                                    modifier = Modifier.heightIn(min = 34.dp)
                                                ) {
                                                    Text(
                                                        "Empty",
                                                        style = MaterialTheme.typography.labelSmall,
                                                        fontWeight = FontWeight.Bold,
                                                        maxLines = 1,
                                                        softWrap = false
                                                    )
                                                }
                                            }
                                        }
                                    }
                                }
                            }

                            if (syncState.isSyncing) {
                                item(key = "cloud-sync-banner", span = { GridItemSpan(maxLineSpan) }) {
                                    Surface(
                                        shape = RoundedCornerShape(16.dp),
                                        color = MaterialTheme.colorScheme.surface,
                                        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                                        modifier = Modifier.fillMaxWidth().padding(vertical = 2.dp)
                                    ) {
                                        Row(
                                            modifier = Modifier.padding(horizontal = 14.dp, vertical = 8.dp),
                                            verticalAlignment = Alignment.CenterVertically
                                        ) {
                                            CircularProgressIndicator(
                                                modifier = Modifier.size(16.dp),
                                                strokeWidth = 2.dp,
                                                color = PhotoHubOrange
                                            )
                                            Spacer(modifier = Modifier.width(10.dp))
                                            Text(
                                                text = syncState.statusText.ifBlank {
                                                    "Syncing previews (${syncState.completedCount}/${syncState.totalCount})…"
                                                },
                                                style = MaterialTheme.typography.bodySmall,
                                                fontWeight = FontWeight.SemiBold,
                                                modifier = Modifier.weight(1f),
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis
                                            )
                                            TextButton(
                                                onClick = { syncManager.cancel() },
                                                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp)
                                            ) {
                                                Text(
                                                    "Stop",
                                                    style = MaterialTheme.typography.labelSmall,
                                                    fontWeight = FontWeight.Bold,
                                                    color = PhotoHubDeepOrange
                                                )
                                            }
                                        }
                                    }
                                }
                            }

                            if (uiState.mediaTypeFilter == ServerMediaTypeFilter.MAP) {
                                item(key = "cloud-photo-map", span = { GridItemSpan(maxLineSpan) }) {
                                    ServerPhotoMapSection(
                                        uiState = uiState,
                                        viewModel = viewModel
                                    )
                                }
                            } else if (uiState.timeline.sections.isEmpty()) {
                                item(key = "cloud-empty-filter", span = { GridItemSpan(maxLineSpan) }) {
                                    Column(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(vertical = 36.dp, horizontal = 20.dp),
                                        horizontalAlignment = Alignment.CenterHorizontally,
                                        verticalArrangement = Arrangement.spacedBy(10.dp)
                                    ) {
                                        SunnyMascot(mood = MascotMood.SLEEPING, size = 84.dp)
                                        Text(
                                            "No Matching Items",
                                            style = MaterialTheme.typography.titleMedium,
                                            fontWeight = FontWeight.ExtraBold
                                        )
                                        Text(
                                            text = if (uiState.searchQuery.isNotBlank()) {
                                                "No backed-up items match \"${uiState.searchQuery}\"."
                                            } else {
                                                "Try clearing your filter or switching tabs."
                                            },
                                            style = MaterialTheme.typography.bodySmall,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            textAlign = TextAlign.Center
                                        )
                                        if (uiState.hasActiveFilter) {
                                            SoftOrangeButton(
                                                text = "Clear Filters",
                                                onClick = { viewModel.clearFilters() }
                                            )
                                        }
                                    }
                                }
                            } else {
                                for (sec in uiState.timeline.sections) {
                                    if (sec.startsNewYear && uiState.timelineGrouping != ServerTimelineGrouping.YEAR) {
                                        item(
                                            key = "yr-${sec.anchorId}",
                                            span = { GridItemSpan(maxLineSpan) },
                                            contentType = "year-header"
                                        ) {
                                            val yrInfo = uiState.timeline.years.firstOrNull { it.label == sec.yearLabel }
                                            Row(
                                                modifier = Modifier
                                                    .fillMaxWidth()
                                                    .padding(top = 12.dp, bottom = 2.dp),
                                                verticalAlignment = Alignment.CenterVertically
                                            ) {
                                                Text(
                                                    sec.yearLabel,
                                                    style = MaterialTheme.typography.titleLarge,
                                                    fontWeight = FontWeight.ExtraBold,
                                                    modifier = Modifier.weight(1f)
                                                )
                                                if (yrInfo != null) {
                                                    Surface(
                                                        shape = CircleShape,
                                                        color = MaterialTheme.colorScheme.primaryContainer
                                                    ) {
                                                        Text(
                                                            "${yrInfo.itemCount} items",
                                                            style = MaterialTheme.typography.labelSmall,
                                                            fontWeight = FontWeight.Bold,
                                                            color = PhotoHubOrange,
                                                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
                                                        )
                                                    }
                                                }
                                            }
                                        }
                                    }

                                    item(
                                        key = "hdr-${sec.id}",
                                        span = { GridItemSpan(maxLineSpan) },
                                        contentType = "section-header"
                                    ) {
                                        Row(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .padding(top = 8.dp, bottom = 2.dp),
                                            verticalAlignment = Alignment.CenterVertically
                                        ) {
                                            Text(
                                                sec.title,
                                                style = MaterialTheme.typography.titleSmall,
                                                fontWeight = FontWeight.ExtraBold,
                                                modifier = Modifier.weight(1f)
                                            )
                                            if (uiState.isSelectionMode) {
                                                val secAllSelected = sec.photos.isNotEmpty() &&
                                                    sec.photos.all { it.hash.lowercase(Locale.ROOT) in uiState.selectedHashes }
                                                Surface(
                                                    onClick = { viewModel.toggleSectionSelection(sec.photos) },
                                                    shape = CircleShape,
                                                    color = MaterialTheme.colorScheme.primaryContainer
                                                ) {
                                                    Text(
                                                        if (secAllSelected) "Clear" else "Select",
                                                        style = MaterialTheme.typography.labelSmall,
                                                        fontWeight = FontWeight.Bold,
                                                        color = PhotoHubOrange,
                                                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
                                                    )
                                                }
                                            } else {
                                                Surface(
                                                    shape = CircleShape,
                                                    color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.85f)
                                                ) {
                                                    Text(
                                                        "${sec.photos.size}",
                                                        style = MaterialTheme.typography.labelSmall,
                                                        fontWeight = FontWeight.Bold,
                                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                                        modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp)
                                                    )
                                                }
                                            }
                                        }
                                    }

                                    items(
                                        items = sec.photos,
                                        key = { "tile-${sec.id}-${it.hash}" },
                                        contentType = { "photo-tile" }
                                    ) { photo ->
                                        val normHash = photo.hash.lowercase(Locale.ROOT)
                                        val isSelected = normHash in uiState.selectedHashes
                                        val restoredOrProtected = uiState.isRestoredOrProtected(photo)
                                        ServerThumbnailCell(
                                            photo = photo,
                                            cacheInvalidationVersion = uiState.thumbnailCacheVersion,
                                            getCachedImage = viewModel::getCachedImageBitmap,
                                            loadImage = viewModel::loadGridThumbnail,
                                            isSelectionMode = uiState.isSelectionMode,
                                            isSelected = isSelected,
                                            isRestoredOrProtected = restoredOrProtected,
                                            onClick = {
                                                if (uiState.isSelectionMode) {
                                                    viewModel.togglePhotoSelection(photo.hash)
                                                } else {
                                                    viewModel.openPhotoDetail(photo)
                                                }
                                            },
                                            onLongClick = {
                                                if (!uiState.isSelectionMode && !uiState.isBatchRestoring && !uiState.isBatchProxying && !uiState.isBatchDeleting && !uiState.isBatchUpdatingProtection) {
                                                    viewModel.enterSelectionMode(photo.hash)
                                                }
                                            }
                                        )
                                    }
                                }
                            }
                        }

                        if (uiState.timeline.sections.size >= 6) {
                            TimelineScrubber(
                                sections = uiState.timeline.sections,
                                onScrubSection = { secIdx ->
                                    val sec = uiState.timeline.sections.getOrNull(secIdx) ?: return@TimelineScrubber
                                    viewModel.selectYearAnchor("year-${sec.yearLabel}")
                                    val gridPos = anchorIndices.first[sec.anchorId]
                                    if (gridPos != null) {
                                        scope.launch { gridState.scrollToItem(gridPos) }
                                    }
                                },
                                modifier = Modifier.align(Alignment.CenterEnd)
                            )
                        }

                        // Contextual Floating Pill Selection Action Bar (only shown when 1+ items selected)
                        androidx.compose.animation.AnimatedVisibility(
                            visible = uiState.isSelectionMode && uiState.selectedHashes.isNotEmpty(),
                            modifier = Modifier
                                .align(Alignment.BottomCenter)
                                .padding(horizontal = 14.dp, vertical = 10.dp)
                        ) {
                            SelectionRestoreBottomBar(
                                uiState = uiState,
                                onRestoreSelected = {
                                    if (uiState.isViewingTrash) viewModel.restoreSelectedFromTrash()
                                    else viewModel.requestRestoreSelected()
                                },
                                onAllowReproxySelected = { viewModel.allowReproxySelected() },
                                onDeleteSelected = { viewModel.requestDeleteSelected() }
                            )
                        }
                    }
                }
            }

            if (uiState.isResolvingPick) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(Color.Black.copy(alpha = 0.45f)),
                    contentAlignment = Alignment.Center
                ) {
                    Surface(
                        shape = RoundedCornerShape(22.dp),
                        color = MaterialTheme.colorScheme.surface,
                        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                        tonalElevation = 6.dp
                    ) {
                        Column(
                            modifier = Modifier.padding(24.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(12.dp)
                        ) {
                            SunnyMascot(mood = MascotMood.UPLOADING, size = 72.dp)
                            Text(
                                uiState.pickStatusText,
                                style = MaterialTheme.typography.bodyMedium,
                                fontWeight = FontWeight.Bold
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun CloudHeroStorageCard(
    uiState: ServerGalleryUiState,
    isSyncing: Boolean
) {
    val context = LocalContext.current
    val greeting = remember(uiState.userName) {
        val first = uiState.userName.trim().split(" ").firstOrNull().orEmpty()
        if (first.isNotEmpty()) "Hi, $first" else "Your Cloud Photos"
    }
    val mood = when {
        uiState.isBatchProxying || uiState.isBatchRestoring || isSyncing || uiState.isLoading -> MascotMood.UPLOADING
        uiState.errorMessage != null -> MascotMood.ALERT
        else -> MascotMood.HAPPY
    }

    val storage = uiState.serverStorage
    val usedBytes = storage?.usedBytes ?: uiState.totalServerBytes
    val usedStr = Formatter.formatFileSize(context, maxOf(0L, usedBytes))
    val quotaBytes = storage?.quotaBytes ?: 0L
    val hasQuota = quotaBytes > 0L
    val targetFraction = when {
        hasQuota -> (usedBytes.toDouble() / quotaBytes.toDouble()).toFloat().coerceIn(0.03f, 1f)
        (storage?.diskTotalBytes ?: 0L) > 0L ->
            (usedBytes.toDouble() / storage!!.diskTotalBytes!!.toDouble()).toFloat().coerceIn(0.04f, 1f)
        usedBytes > 0L -> 0.22f
        else -> 0.04f
    }
    val animatedFill by animateFloatAsState(
        targetValue = targetFraction,
        animationSpec = spring(dampingRatio = 0.8f, stiffness = 240f),
        label = "storageBarFill"
    )
    val quotaRightLabel = when {
        hasQuota -> {
            val qStr = Formatter.formatFileSize(context, quotaBytes)
            val pct = (targetFraction * 100f).roundToInt()
            "$qStr ($pct%)"
        }
        (storage?.diskFreeBytes ?: 0L) > 0L ->
            "${Formatter.formatFileSize(context, storage!!.diskFreeBytes!!)} free"
        else -> "Unlimited"
    }
    val splitSubtitle = if (storage?.mastersBytes != null && storage.proxiesBytes != null) {
        "Originals ${Formatter.formatFileSize(context, maxOf(0L, storage.mastersBytes))} · Proxies ${Formatter.formatFileSize(context, maxOf(0L, storage.proxiesBytes))}"
    } else {
        "Originals & compressed proxies synced"
    }

    Surface(
        shape = RoundedCornerShape(22.dp),
        color = MaterialTheme.colorScheme.surface,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        shadowElevation = 2.dp,
        modifier = Modifier
            .fillMaxWidth()
            .padding(bottom = 4.dp)
    ) {
        Box(
            modifier = Modifier.background(
                Brush.linearGradient(
                    colors = listOf(PhotoHubOrange.copy(alpha = 0.07f), Color.Transparent)
                )
            )
        ) {
            Column(
                modifier = Modifier.padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp)
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp)
                ) {
                    SunnyMascot(mood = mood, size = 54.dp)
                    Column(
                        modifier = Modifier.weight(1f),
                        verticalArrangement = Arrangement.spacedBy(5.dp)
                    ) {
                        Text(
                            text = greeting,
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.ExtraBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                        Text(
                            text = "${uiState.photos.size} total · ${uiState.photoCount} photos · ${uiState.videoCount} videos",
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }

                // Warm Gradient Storage Meter Bar (matches webpage `.storage-meter-wrap`)
                Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text(
                            text = "$usedStr used",
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.Bold
                        )
                        Text(
                            text = quotaRightLabel,
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.Bold,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    }

                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(9.dp)
                            .clip(CircleShape)
                            .background(MaterialTheme.colorScheme.surfaceVariant)
                            .border(1.dp, MaterialTheme.colorScheme.outlineVariant, CircleShape)
                    ) {
                        Box(
                            modifier = Modifier
                                .fillMaxHeight()
                                .fillMaxWidth(animatedFill)
                                .clip(CircleShape)
                                .background(
                                    Brush.horizontalGradient(
                                        listOf(PhotoHubAmber, PhotoHubOrange, PhotoHubDeepOrange)
                                    )
                                )
                        )
                    }

                    Text(
                        text = splitSubtitle,
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }
        }
    }
}

@Composable
private fun CloudControlBar(
    uiState: ServerGalleryUiState,
    viewModel: ServerGalleryViewModel,
    onSelectYear: (String) -> Unit
) {
    val context = LocalContext.current
    var showAlbumsDialog by remember { mutableStateOf(false) }
    var showCleanupDialog by remember { mutableStateOf(false) }

    if (showAlbumsDialog) {
        ServerAlbumsDialog(
            selectedHashes = uiState.selectedHashes.toList(),
            onDismiss = { showAlbumsDialog = false },
            onSelectAlbum = { album ->
                showAlbumsDialog = false
                viewModel.selectAlbum(album)
            },
            onAddedToAlbum = { albumName, count ->
                showAlbumsDialog = false
                viewModel.notifyAddedToAlbum(albumName, count)
            }
        )
    }

    if (showCleanupDialog) {
        SmartCleanupDialog(
            onDismiss = { showCleanupDialog = false },
            onTrashCompleted = {
                showCleanupDialog = false
                viewModel.loadPhotos()
            }
        )
    }

    Surface(
        shape = RoundedCornerShape(18.dp),
        color = MaterialTheme.colorScheme.surface,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        modifier = Modifier
            .fillMaxWidth()
            .padding(bottom = 4.dp)
    ) {
        Column(
            modifier = Modifier.padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            // Search Input + Compact Grouping Segmented Pill (`Day | Month | Year`)
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Surface(
                    shape = CircleShape,
                    color = MaterialTheme.colorScheme.background,
                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                    modifier = Modifier.weight(1f)
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 11.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp)
                    ) {
                        Icon(
                            Icons.Rounded.Search,
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.size(16.dp)
                        )
                        Box(modifier = Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
                            if (uiState.searchQuery.isEmpty()) {
                                Text(
                                    "Search Nov 2026, video, name…",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                            BasicTextField(
                                value = uiState.searchQuery,
                                onValueChange = { viewModel.setSearchQuery(it) },
                                singleLine = true,
                                textStyle = MaterialTheme.typography.bodySmall.copy(
                                    color = MaterialTheme.colorScheme.onSurface,
                                    fontWeight = FontWeight.Medium
                                ),
                                cursorBrush = SolidColor(PhotoHubOrange),
                                modifier = Modifier.fillMaxWidth()
                            )
                        }
                        if (uiState.searchQuery.isNotEmpty()) {
                            Icon(
                                Icons.Rounded.Cancel,
                                contentDescription = "Clear search",
                                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier
                                    .size(16.dp)
                                    .clickable { viewModel.setSearchQuery("") }
                            )
                        }
                    }
                }

                // Segmented Grouping Pill (`Day | Month | Year`)
                Surface(
                    shape = CircleShape,
                    color = MaterialTheme.colorScheme.surfaceVariant,
                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant)
                ) {
                    Row(
                        modifier = Modifier.padding(3.dp),
                        horizontalArrangement = Arrangement.spacedBy(2.dp)
                    ) {
                        ServerTimelineGrouping.entries.forEach { mode ->
                            val selected = uiState.timelineGrouping == mode
                            Surface(
                                onClick = { viewModel.setTimelineGrouping(mode) },
                                shape = CircleShape,
                                color = if (selected) MaterialTheme.colorScheme.surface else Color.Transparent,
                                shadowElevation = if (selected) 1.dp else 0.dp
                            ) {
                                Text(
                                    text = mode.shortLabel,
                                    style = MaterialTheme.typography.labelSmall,
                                    fontWeight = FontWeight.Bold,
                                    color = if (selected) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.padding(horizontal = 9.dp, vertical = 5.dp)
                                )
                            }
                        }
                    }
                }
            }

            // Filter Pills (`All`, `Photos`, `Videos`, `Protected`, + `Needs Proxy`)
            LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                items(ServerMediaTypeFilter.entries) { media ->
                    val selected = uiState.mediaTypeFilter == media && uiState.filterMode == ServerGalleryFilter.ALL
                    val label = when {
                        media == ServerMediaTypeFilter.FAVORITES && uiState.favoriteCount > 0 -> "♥ ${media.title} (${uiState.favoriteCount})"
                        media == ServerMediaTypeFilter.FAVORITES -> "♥ ${media.title}"
                        media == ServerMediaTypeFilter.PROTECTED && uiState.protectedCount > 0 -> "${media.title} (${uiState.protectedCount})"
                        media == ServerMediaTypeFilter.TRASH && uiState.trashCount > 0 -> "${media.title} (${uiState.trashCount})"
                        else -> media.title
                    }
                    Surface(
                        onClick = {
                            if (uiState.filterMode != ServerGalleryFilter.ALL) {
                                viewModel.setFilterMode(ServerGalleryFilter.ALL)
                            }
                            viewModel.setMediaTypeFilter(media)
                        },
                        shape = CircleShape,
                        color = if (selected) PhotoHubOrange else MaterialTheme.colorScheme.background,
                        border = BorderStroke(
                            1.dp,
                            if (selected) PhotoHubOrange else MaterialTheme.colorScheme.outlineVariant
                        )
                    ) {
                        Text(
                            text = label,
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.Bold,
                            color = if (selected) Color.White else MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.padding(horizontal = 13.dp, vertical = 6.dp)
                        )
                    }
                }

                if (uiState.unproxiedCount > 0 || uiState.filterMode == ServerGalleryFilter.NEEDS_PROXY) {
                    item {
                        val selected = uiState.filterMode == ServerGalleryFilter.NEEDS_PROXY
                        Surface(
                            onClick = {
                                viewModel.setFilterMode(
                                    if (selected) ServerGalleryFilter.ALL else ServerGalleryFilter.NEEDS_PROXY
                                )
                            },
                            shape = CircleShape,
                            color = if (selected) PhotoHubOrange else MaterialTheme.colorScheme.primaryContainer,
                            border = BorderStroke(
                                1.dp,
                                if (selected) PhotoHubOrange else PhotoHubOrange.copy(alpha = 0.35f)
                            )
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(5.dp)
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(6.dp)
                                        .clip(CircleShape)
                                        .background(if (selected) Color.White else PhotoHubOrange)
                                )
                                Text(
                                    text = "Needs Small Copy (${uiState.unproxiedCount})",
                                    style = MaterialTheme.typography.labelMedium,
                                    fontWeight = FontWeight.Bold,
                                    color = if (selected) Color.White else MaterialTheme.colorScheme.onPrimaryContainer
                                )
                            }
                        }
                    }
                }

                item {
                    Surface(
                        onClick = { showAlbumsDialog = true },
                        shape = CircleShape,
                        color = MaterialTheme.colorScheme.background,
                        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant)
                    ) {
                        Text(
                            text = "Albums",
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.Bold,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.padding(horizontal = 13.dp, vertical = 6.dp)
                        )
                    }
                }

                item {
                    Surface(
                        onClick = { showCleanupDialog = true },
                        shape = CircleShape,
                        color = MaterialTheme.colorScheme.background,
                        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant)
                    ) {
                        Text(
                            text = "✨ Cleanup",
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.Bold,
                            color = PhotoHubOrange,
                            modifier = Modifier.padding(horizontal = 13.dp, vertical = 6.dp)
                        )
                    }
                }
            }

            // Year Quick-Jump Pills (`2026 · 412`, `2025 · 801`, ...)
            if (uiState.timeline.years.size > 1) {
                LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    items(uiState.timeline.years, key = { it.anchorId }) { yr ->
                        val selected = uiState.selectedYearAnchor == yr.anchorId
                        Surface(
                            onClick = { onSelectYear(yr.anchorId) },
                            shape = CircleShape,
                            color = if (selected) PhotoHubOrange else MaterialTheme.colorScheme.surfaceVariant,
                            border = BorderStroke(
                                1.dp,
                                if (selected) PhotoHubOrange else MaterialTheme.colorScheme.outlineVariant
                            )
                        ) {
                            Text(
                                text = "${yr.label} · ${yr.itemCount}",
                                style = MaterialTheme.typography.labelSmall,
                                fontWeight = FontWeight.Bold,
                                color = if (selected) Color.White else MaterialTheme.colorScheme.onSurface,
                                modifier = Modifier.padding(horizontal = 11.dp, vertical = 5.dp)
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun UnproxiedBanner(
    uiState: ServerGalleryUiState,
    viewModel: ServerGalleryViewModel
) {
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = MaterialTheme.colorScheme.surface,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 2.dp)
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                when {
                    uiState.isBatchProxying -> {
                        CircularProgressIndicator(
                            modifier = Modifier.size(16.dp),
                            strokeWidth = 2.dp,
                            color = PhotoHubOrange
                        )
                        Spacer(modifier = Modifier.width(10.dp))
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                "Creating small copies ${uiState.batchCompleted}/${uiState.batchTotal}",
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.Bold
                            )
                            if (uiState.batchStatusText.isNotBlank()) {
                                Text(
                                    uiState.batchStatusText,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                        }
                        TextButton(
                            onClick = { viewModel.stopBatchProxy() },
                            contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp)
                        ) {
                            Text("Stop", style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Bold, color = PhotoHubDeepOrange)
                        }
                    }
                    uiState.unproxiedCount > 0 -> {
                        Row(
                            modifier = Modifier
                                .weight(1f)
                                .clickable {
                                    val next = if (uiState.filterMode == ServerGalleryFilter.NEEDS_PROXY) {
                                        ServerGalleryFilter.ALL
                                    } else {
                                        ServerGalleryFilter.NEEDS_PROXY
                                    }
                                    viewModel.setFilterMode(next)
                                },
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            PulsingStatusDot(color = PhotoHubOrange)
                            Spacer(modifier = Modifier.width(8.dp))
                            Text(
                                text = if (uiState.filterMode == ServerGalleryFilter.NEEDS_PROXY) {
                                    "Showing ${uiState.unproxiedCount} without small copy · Tap for All"
                                } else {
                                    "${uiState.unproxiedCount} item${if (uiState.unproxiedCount == 1) "" else "s"} can be shrunk"
                                },
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.Bold
                            )
                        }
                        val canProxy = !uiState.isBatchRestoring && !uiState.isBatchDeleting
                        Box(
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(
                                    Brush.horizontalGradient(
                                        listOf(Color(0xFFFF9840), PhotoHubOrange, PhotoHubDeepOrange)
                                    )
                                )
                                .clickable(enabled = canProxy) { viewModel.startBatchProxy() }
                                .padding(horizontal = 12.dp, vertical = 6.dp)
                        ) {
                            Text(
                                "Shrink All Backed-Up",
                                style = MaterialTheme.typography.labelSmall,
                                fontWeight = FontWeight.Bold,
                                color = Color.White
                            )
                        }
                    }
                    uiState.batchBannerMessage != null -> {
                        Icon(Icons.Rounded.CheckCircle, null, tint = PhotoHubGreen, modifier = Modifier.size(18.dp))
                        Spacer(modifier = Modifier.width(8.dp))
                        Text(
                            uiState.batchBannerMessage.orEmpty(),
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f)
                        )
                        IconButton(onClick = { viewModel.dismissBatchBanner() }, modifier = Modifier.size(26.dp)) {
                            Icon(Icons.Rounded.Close, null, modifier = Modifier.size(15.dp))
                        }
                    }
                }
            }

            if (uiState.isBatchProxying && uiState.batchTotal > 0) {
                val frac = (uiState.batchCompleted.toFloat() / uiState.batchTotal.toFloat()).coerceIn(0.04f, 1f)
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(5.dp)
                        .clip(CircleShape)
                        .background(MaterialTheme.colorScheme.surfaceVariant)
                ) {
                    Box(
                        modifier = Modifier
                            .fillMaxHeight()
                            .fillMaxWidth(frac)
                            .clip(CircleShape)
                            .background(Brush.horizontalGradient(listOf(PhotoHubAmber, PhotoHubOrange, PhotoHubDeepOrange)))
                    )
                }
            }
        }
    }
}

@Composable
fun BatchRestoreConfirmDialog(
    request: com.photohub.compressor.viewmodel.BatchRestoreConfirmRequest,
    onDismiss: () -> Unit,
    onDeleteLeftoverProxies: (() -> Unit)? = null,
    onConfirm: (includeAlreadyRestored: Boolean) -> Unit
) {
    val context = LocalContext.current
    val freeText = request.deviceAvailableBytes?.let { Formatter.formatFileSize(context, it.coerceAtLeast(0L)) } ?: "Unknown"
    val blockedLowStorage = (!request.unrestoredTargets.isEmpty() && !request.hasEnoughStorageForUnrestored) ||
        (request.unrestoredTargets.isEmpty() && !(request.isRestoreAll && request.leftoverProxyCount > 0) && !request.hasEnoughStorageForAll)

    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Text(
                text = if (blockedLowStorage) "Low Phone Storage" else request.title,
                fontWeight = FontWeight.Bold
            )
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (request.unrestoredTargets.isEmpty()) {
                    if (request.isRestoreAll && request.leftoverProxyCount > 0 && onDeleteLeftoverProxies != null) {
                        Text(
                            "All ${request.allTargets.size} restored · ${request.leftoverProxyCount} compressed copy(s) left in Gallery."
                        )
                        if (request.hasEnoughStorageForAll) {
                            TextButton(
                                onClick = { onConfirm(true) },
                                contentPadding = PaddingValues(horizontal = 4.dp, vertical = 2.dp)
                            ) {
                                Text("Re-download All (${request.allTargets.size})")
                            }
                        }
                    } else if (!request.hasEnoughStorageForAll && request.deviceAvailableBytes != null) {
                        val allSizeStr = Formatter.formatFileSize(context, request.allBytes)
                        val needExtra = Formatter.formatFileSize(
                            context,
                            ((request.allBytes + com.photohub.compressor.viewmodel.DeviceStorageHelper.MINIMUM_HEADROOM_BYTES) - request.deviceAvailableBytes).coerceAtLeast(0L)
                        )
                        Text("Need ~$allSizeStr · Phone free: $freeText\nFree up ~$needExtra before re-downloading.")
                    } else {
                        Text("All ${request.allTargets.size} already restored · Phone free: $freeText.")
                    }
                } else {
                    val sizeStr = Formatter.formatFileSize(context, request.unrestoredBytes)
                    if (!request.hasEnoughStorageForUnrestored && request.deviceAvailableBytes != null) {
                        val needExtra = Formatter.formatFileSize(
                            context,
                            ((request.unrestoredBytes + com.photohub.compressor.viewmodel.DeviceStorageHelper.MINIMUM_HEADROOM_BYTES) - request.deviceAvailableBytes).coerceAtLeast(0L)
                        )
                        Text("Need ~$sizeStr for ${request.unrestoredTargets.size} item(s) · Phone free: $freeText\nFree up ~$needExtra on your phone first.")
                    } else {
                        val proxyNote = when {
                            !request.isRestoreAll -> ""
                            request.willDisableAutoBackup -> " · Removes proxies & turns off Auto Backup."
                            else -> " · Removes compressed copies."
                        }
                        Text("Restore ${request.unrestoredTargets.size} (~$sizeStr) · Phone free: $freeText$proxyNote")
                        if (request.skippedCount > 0) {
                            Text(
                                "Skipping ${request.skippedCount} already restored.",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                            if (request.hasEnoughStorageForAll) {
                                TextButton(
                                    onClick = { onConfirm(true) },
                                    contentPadding = PaddingValues(horizontal = 4.dp, vertical = 2.dp)
                                ) {
                                    Text("Include all (${request.allTargets.size})")
                                }
                            }
                        }
                    }
                }
            }
        },
        confirmButton = {
            if (request.unrestoredTargets.isEmpty()) {
                if (request.isRestoreAll && request.leftoverProxyCount > 0 && onDeleteLeftoverProxies != null) {
                    Button(
                        onClick = onDeleteLeftoverProxies,
                        colors = ButtonDefaults.buttonColors(
                            containerColor = MaterialTheme.colorScheme.error,
                            contentColor = MaterialTheme.colorScheme.onError
                        )
                    ) {
                        Text("Remove ${request.leftoverProxyCount} Small Copies")
                    }
                } else if (request.hasEnoughStorageForAll) {
                    Button(onClick = { onConfirm(true) }) {
                        Text("Re-download (${request.allTargets.size})")
                    }
                }
            } else if (request.hasEnoughStorageForUnrestored) {
                Button(onClick = { onConfirm(false) }) {
                    Text("Restore ${request.unrestoredTargets.size}")
                }
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text(if (blockedLowStorage) "OK" else "Cancel")
            }
        }
    )
}

@Composable
private fun RestoreOriginalsBanner(
    uiState: ServerGalleryUiState,
    viewModel: ServerGalleryViewModel
) {
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = MaterialTheme.colorScheme.surface,
        border = BorderStroke(1.dp, PhotoHubOrange.copy(alpha = 0.32f)),
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 2.dp)
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                if (uiState.isBatchRestoring) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(16.dp),
                        strokeWidth = 2.dp,
                        color = PhotoHubOrange
                    )
                    Spacer(modifier = Modifier.width(10.dp))
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            "Restoring originals ${uiState.restoreCompleted}/${uiState.restoreTotal}",
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.Bold
                        )
                        if (uiState.restoreStatusText.isNotBlank()) {
                            Text(
                                uiState.restoreStatusText,
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                    }
                    TextButton(
                        onClick = { viewModel.stopBatchRestore() },
                        contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp)
                    ) {
                        Text("Stop", style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Bold, color = PhotoHubDeepOrange)
                    }
                } else if (uiState.isBatchUpdatingProtection) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(16.dp),
                        strokeWidth = 2.dp,
                        color = PhotoHubMint
                    )
                    Spacer(modifier = Modifier.width(10.dp))
                    Text(
                        "Allowing shrinking for selected items…",
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.Bold,
                        modifier = Modifier.weight(1f)
                    )
                } else if (uiState.restoreBannerMessage != null) {
                    Icon(Icons.Rounded.CheckCircle, null, tint = PhotoHubGreen, modifier = Modifier.size(18.dp))
                    Spacer(modifier = Modifier.width(8.dp))
                    Text(
                        uiState.restoreBannerMessage.orEmpty(),
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f)
                    )
                    IconButton(onClick = { viewModel.dismissRestoreBanner() }, modifier = Modifier.size(26.dp)) {
                        Icon(Icons.Rounded.Close, null, modifier = Modifier.size(15.dp))
                    }
                }
            }

            if (uiState.isBatchRestoring && uiState.restoreTotal > 0) {
                val frac = (uiState.restoreCompleted.toFloat() / uiState.restoreTotal.toFloat()).coerceIn(0.04f, 1f)
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(5.dp)
                        .clip(CircleShape)
                        .background(MaterialTheme.colorScheme.surfaceVariant)
                ) {
                    Box(
                        modifier = Modifier
                            .fillMaxHeight()
                            .fillMaxWidth(frac)
                            .clip(CircleShape)
                            .background(Brush.horizontalGradient(listOf(PhotoHubAmber, PhotoHubOrange, PhotoHubDeepOrange)))
                    )
                }
            }
        }
    }
}

@Composable
private fun DeletePhotosBanner(
    uiState: ServerGalleryUiState,
    viewModel: ServerGalleryViewModel
) {
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = MaterialTheme.colorScheme.surface,
        border = BorderStroke(1.dp, PhotoHubRed.copy(alpha = 0.35f)),
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 2.dp)
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            if (uiState.isBatchDeleting) {
                CircularProgressIndicator(
                    modifier = Modifier.size(16.dp),
                    strokeWidth = 2.dp,
                    color = PhotoHubRed
                )
                Spacer(modifier = Modifier.width(10.dp))
                Text(
                    "Deleting selected photos from server…",
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.Bold,
                    modifier = Modifier.weight(1f)
                )
            } else if (uiState.deleteBannerMessage != null) {
                Icon(
                    Icons.Rounded.DeleteOutline,
                    null,
                    tint = PhotoHubRed,
                    modifier = Modifier.size(18.dp)
                )
                Spacer(modifier = Modifier.width(8.dp))
                Text(
                    uiState.deleteBannerMessage.orEmpty(),
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f)
                )
                IconButton(onClick = { viewModel.dismissDeleteBanner() }, modifier = Modifier.size(26.dp)) {
                    Icon(Icons.Rounded.Close, null, modifier = Modifier.size(15.dp))
                }
            }
        }
    }
}

@Composable
private fun SelectionRestoreBottomBar(
    uiState: ServerGalleryUiState,
    onRestoreSelected: () -> Unit,
    onAllowReproxySelected: () -> Unit,
    onDeleteSelected: () -> Unit,
    modifier: Modifier = Modifier
) {
    val context = LocalContext.current
    val selectedList = uiState.activeSourcePhotos.filter { it.hash.lowercase(Locale.ROOT) in uiState.selectedHashes }
    val selectedProtected = selectedList.filter { uiState.isRestoredOrProtected(it) }
    val unrestored = selectedList.filter { !uiState.isRestoredOrProtected(it) }
    val targetBytes = (if (unrestored.isNotEmpty()) unrestored else selectedList).sumOf { maxOf(0L, it.size) }
    val sizeStr = Formatter.formatFileSize(context, targetBytes)
    val isBusyBatch = uiState.isBatchRestoring || uiState.isBatchProxying || uiState.isBatchDeleting || uiState.isBatchUpdatingProtection
    val actionsEnabled = selectedList.isNotEmpty() && !isBusyBatch
    val showAllowReproxy = !uiState.isViewingTrash && (selectedProtected.isNotEmpty() || uiState.mediaTypeFilter == ServerMediaTypeFilter.PROTECTED)
    val allowReproxyEnabled = selectedProtected.isNotEmpty() && !isBusyBatch

    Surface(
        shape = if (showAllowReproxy) RoundedCornerShape(22.dp) else CircleShape,
        color = MaterialTheme.colorScheme.surface,
        border = BorderStroke(1.5.dp, PhotoHubOrange.copy(alpha = 0.8f)),
        shadowElevation = 10.dp,
        tonalElevation = 4.dp,
        modifier = modifier.fillMaxWidth()
    ) {
        if (showAllowReproxy) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 14.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    Text(
                        text = if (selectedList.isEmpty()) "Tap protected photos to select" else "${selectedList.size} selected",
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.ExtraBold
                    )
                    if (selectedList.isNotEmpty()) {
                        Text(
                            text = "· ~$sizeStr · ${selectedProtected.size} protected",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Surface(
                        onClick = onDeleteSelected,
                        enabled = actionsEnabled,
                        shape = CircleShape,
                        color = PhotoHubRed.copy(alpha = if (actionsEnabled) 0.14f else 0.06f),
                        border = BorderStroke(1.dp, PhotoHubRed.copy(alpha = if (actionsEnabled) 0.35f else 0.15f))
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 11.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp)
                        ) {
                            Icon(
                                Icons.Rounded.DeleteOutline,
                                contentDescription = "Move to Trash",
                                tint = PhotoHubRed.copy(alpha = if (actionsEnabled) 1f else 0.45f),
                                modifier = Modifier.size(16.dp)
                            )
                            Text(
                                "Trash",
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.Bold,
                                color = PhotoHubRed.copy(alpha = if (actionsEnabled) 1f else 0.45f)
                            )
                        }
                    }

                    Surface(
                        onClick = onAllowReproxySelected,
                        enabled = allowReproxyEnabled,
                        shape = CircleShape,
                        color = PhotoHubMint.copy(alpha = if (allowReproxyEnabled) 0.15f else 0.06f),
                        border = BorderStroke(1.dp, PhotoHubMint.copy(alpha = if (allowReproxyEnabled) 0.42f else 0.18f)),
                        modifier = Modifier.weight(1f)
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.Center
                        ) {
                            Icon(
                                Icons.Rounded.LockOpen,
                                contentDescription = "Allow Shrinking",
                                tint = PhotoHubMint.copy(alpha = if (allowReproxyEnabled) 1f else 0.45f),
                                modifier = Modifier.size(15.dp)
                            )
                            Spacer(modifier = Modifier.width(5.dp))
                            Text(
                                text = if (selectedProtected.isNotEmpty() && selectedProtected.size < selectedList.size) {
                                    "Allow Shrinking (${selectedProtected.size})"
                                } else {
                                    "Allow Shrinking"
                                },
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.Bold,
                                color = PhotoHubMint.copy(alpha = if (allowReproxyEnabled) 1f else 0.45f),
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                    }

                    Box(
                        modifier = Modifier
                            .clip(CircleShape)
                            .background(
                                if (actionsEnabled) {
                                    Brush.horizontalGradient(listOf(Color(0xFFFF9840), PhotoHubOrange, PhotoHubDeepOrange))
                                } else {
                                    Brush.horizontalGradient(listOf(PhotoHubOrange.copy(alpha = 0.4f), PhotoHubDeepOrange.copy(alpha = 0.4f)))
                                }
                            )
                            .clickable(enabled = actionsEnabled, onClick = onRestoreSelected)
                            .padding(horizontal = 12.dp, vertical = 8.dp)
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp)
                        ) {
                            Icon(Icons.Rounded.CloudDownload, null, tint = Color.White, modifier = Modifier.size(15.dp))
                            Text(
                                "Restore",
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.Bold,
                                color = Color.White
                            )
                        }
                    }
                }
            }
        } else {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = if (selectedList.isEmpty()) "Tap photos to select" else "${selectedList.size} selected",
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.ExtraBold
                    )
                    if (selectedList.isNotEmpty()) {
                        val alreadyCount = selectedList.size - unrestored.size
                        Text(
                            text = if (alreadyCount > 0) {
                                "~$sizeStr · ${unrestored.size} new"
                            } else {
                                "~$sizeStr · ${unrestored.size} original${if (unrestored.size == 1) "" else "s"}"
                            },
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }
                Spacer(modifier = Modifier.width(8.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Surface(
                        onClick = onDeleteSelected,
                        enabled = actionsEnabled,
                        shape = CircleShape,
                        color = PhotoHubRed.copy(alpha = if (actionsEnabled) 0.14f else 0.06f),
                        border = BorderStroke(1.dp, PhotoHubRed.copy(alpha = if (actionsEnabled) 0.35f else 0.15f))
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp)
                        ) {
                            Icon(
                                Icons.Rounded.DeleteOutline,
                                contentDescription = "Delete from Server",
                                tint = PhotoHubRed.copy(alpha = if (actionsEnabled) 1f else 0.45f),
                                modifier = Modifier.size(16.dp)
                            )
                            Text(
                                if (uiState.isViewingTrash) "Delete Forever" else "Trash",
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.Bold,
                                color = PhotoHubRed.copy(alpha = if (actionsEnabled) 1f else 0.45f)
                            )
                        }
                    }

                    Box(
                        modifier = Modifier
                            .clip(CircleShape)
                            .background(
                                if (actionsEnabled) {
                                    Brush.horizontalGradient(listOf(Color(0xFFFF9840), PhotoHubOrange, PhotoHubDeepOrange))
                                } else {
                                    Brush.horizontalGradient(listOf(PhotoHubOrange.copy(alpha = 0.4f), PhotoHubDeepOrange.copy(alpha = 0.4f)))
                                }
                            )
                            .clickable(enabled = actionsEnabled, onClick = onRestoreSelected)
                            .padding(horizontal = 14.dp, vertical = 8.dp)
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp)
                        ) {
                            Icon(Icons.Rounded.CloudDownload, null, tint = Color.White, modifier = Modifier.size(16.dp))
                            Text(
                                "Restore",
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.Bold,
                                color = Color.White
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ServerThumbnailCell(
    photo: ServerPhoto,
    cacheInvalidationVersion: Long,
    getCachedImage: (String) -> ImageBitmap?,
    loadImage: suspend (ServerPhoto) -> ImageBitmap?,
    isSelectionMode: Boolean,
    isSelected: Boolean,
    isRestoredOrProtected: Boolean,
    onClick: () -> Unit,
    onLongClick: () -> Unit
) {
    val tileShape = RoundedCornerShape(12.dp)
    var imageBitmap by remember(photo.hash) { mutableStateOf(getCachedImage(photo.hash)) }
    var loadFailed by remember(photo.hash, photo.needsProxy, cacheInvalidationVersion) { mutableStateOf(false) }

    LaunchedEffect(photo.hash, photo.needsProxy, cacheInvalidationVersion) {
        val cached = getCachedImage(photo.hash)
        if (cached != null) {
            imageBitmap = cached
            loadFailed = false
            return@LaunchedEffect
        }
        val loaded = loadImage(photo)
        if (loaded != null) {
            imageBitmap = loaded
            loadFailed = false
        } else {
            loadFailed = true
        }
    }

    val tileScale = if (isSelectionMode) {
        animateFloatAsState(
            targetValue = if (isSelected) 0.95f else 1f,
            animationSpec = spring(dampingRatio = 0.72f, stiffness = 450f),
            label = "tileScale"
        ).value
    } else {
        1f
    }
    val showPlaceholder = loadFailed || (photo.isVideo && photo.needsProxy && imageBitmap == null)

    Box(
        modifier = Modifier
            .aspectRatio(1f)
            .let { if (tileScale != 1f) it.scale(tileScale) else it }
            .clip(tileShape)
            .background(MaterialTheme.colorScheme.surfaceVariant)
            .border(
                width = if (isSelected) 2.5.dp else 0.5.dp,
                color = if (isSelected) PhotoHubOrange else MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f),
                shape = tileShape
            )
            .combinedClickable(
                onClick = onClick,
                onLongClick = onLongClick
            ),
        contentAlignment = Alignment.Center
    ) {
        val readyImage = imageBitmap
        if (readyImage != null) {
            Image(
                bitmap = readyImage,
                contentDescription = photo.originalName,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize()
            )
        } else if (showPlaceholder) {
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(4.dp)
            ) {
                Icon(
                    imageVector = if (photo.isVideo) Icons.Rounded.Videocam else Icons.Rounded.Photo,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.size(22.dp)
                )
                Text(
                    text = if (photo.isVideo) "Video" else "Photo",
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.Bold,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }
        } else {
            WarmShimmerBox(modifier = Modifier.fillMaxSize(), cornerRadius = 12.dp)
        }

        if (isSelected) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(PhotoHubOrange.copy(alpha = 0.24f))
            )
        }

        // Bottom-left frosted `▶ Video` pill (matches webpage `.tile-video-pill`)
        if (photo.isVideo) {
            Row(
                modifier = Modifier
                    .align(Alignment.BottomStart)
                    .padding(6.dp)
                    .clip(CircleShape)
                    .background(Color(0xFF14100E).copy(alpha = 0.72f))
                    .padding(horizontal = 7.dp, vertical = 3.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(3.dp)
            ) {
                Icon(Icons.Rounded.PlayArrow, null, tint = Color.White, modifier = Modifier.size(12.dp))
                Text(
                    "Video",
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.Bold,
                    color = Color.White
                )
            }
        } else if (photo.isMotionPhotoAsset || photo.isLivePhotoAsset) {
            Row(
                modifier = Modifier
                    .align(Alignment.BottomStart)
                    .padding(6.dp)
                    .clip(CircleShape)
                    .background(Color(0xFF14100E).copy(alpha = 0.72f))
                    .padding(horizontal = 6.dp, vertical = 3.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(3.dp)
            ) {
                Icon(Icons.Rounded.MotionPhotosOn, null, tint = Color.White, modifier = Modifier.size(11.dp))
                Text(
                    if (photo.isMotionPhotoAsset) "MOTION" else "LIVE",
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.ExtraBold,
                    color = Color.White
                )
            }
        }

        if (photo.isFavorited && !photo.isTrashed) {
            Box(
                modifier = Modifier
                    .align(Alignment.BottomEnd)
                    .padding(6.dp)
                    .size(22.dp)
                    .clip(CircleShape)
                    .background(PhotoHubRed.copy(alpha = 0.88f)),
                contentAlignment = Alignment.Center
            ) {
                Icon(Icons.Rounded.Favorite, null, tint = Color.White, modifier = Modifier.size(13.dp))
            }
        }

        if (photo.isTrashed && photo.daysRemaining != null) {
            Box(
                modifier = Modifier
                    .align(Alignment.BottomEnd)
                    .padding(6.dp)
                    .clip(CircleShape)
                    .background(PhotoHubRed.copy(alpha = 0.88f))
                    .padding(horizontal = 7.dp, vertical = 2.dp)
            ) {
                Text(
                    "${photo.daysRemaining}d",
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.ExtraBold,
                    color = Color.White
                )
            }
        }

        if (isSelectionMode) {
            Box(
                modifier = Modifier
                    .align(Alignment.TopStart)
                    .padding(7.dp)
                    .size(22.dp)
                    .clip(CircleShape)
                    .background(
                        if (isSelected) PhotoHubOrange
                        else Color.Black.copy(alpha = 0.45f)
                    )
                    .border(
                        width = 1.8.dp,
                        color = Color.White,
                        shape = CircleShape
                    ),
                contentAlignment = Alignment.Center
            ) {
                if (isSelected) {
                    Icon(
                        Icons.Rounded.Check,
                        contentDescription = "Selected",
                        tint = Color.White,
                        modifier = Modifier.size(13.dp)
                    )
                }
            }
        }

        // Top-right status badges: Mint protected check + Orange needs-proxy dot (matches webpage `.tile-badges`)
        if (isRestoredOrProtected || photo.needsProxy) {
            Row(
                modifier = Modifier
                    .align(Alignment.TopEnd)
                    .padding(6.dp),
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                if (isRestoredOrProtected) {
                    Box(
                        modifier = Modifier
                            .size(20.dp)
                            .clip(CircleShape)
                            .background(PhotoHubMint.copy(alpha = 0.92f)),
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(
                            Icons.Rounded.Check,
                            contentDescription = "Protected Original",
                            tint = Color.White,
                            modifier = Modifier.size(12.dp)
                        )
                    }
                }
                if (photo.needsProxy) {
                    Box(
                        modifier = Modifier
                            .size(9.dp)
                            .clip(CircleShape)
                            .background(PhotoHubOrange)
                            .border(1.2.dp, Color.White.copy(alpha = 0.9f), CircleShape)
                    )
                }
            }
        }
    }
}

@Composable
private fun TimelineScrubber(
    sections: List<ServerTimelineSection>,
    onScrubSection: (Int) -> Unit,
    modifier: Modifier = Modifier
) {
    var heightPx by remember { mutableIntStateOf(1) }
    var fraction by remember { mutableFloatStateOf(0f) }
    var isScrubbing by remember { mutableStateOf(false) }
    var activeSecIndex by remember { mutableIntStateOf(-1) }

    Box(
        modifier = modifier
            .fillMaxHeight()
            .width(32.dp)
            .padding(vertical = 40.dp, horizontal = 2.dp)
            .onSizeChanged { heightPx = it.height.coerceAtLeast(1) }
            .pointerInput(sections.size) {
                detectVerticalDragGestures(
                    onDragStart = { offset ->
                        isScrubbing = true
                        fraction = (offset.y / heightPx.toFloat()).coerceIn(0f, 1f)
                        val idx = (fraction * (sections.size - 1)).roundToInt().coerceIn(0, sections.size - 1)
                        if (idx != activeSecIndex) {
                            activeSecIndex = idx
                            onScrubSection(idx)
                        }
                    },
                    onVerticalDrag = { change, _ ->
                        change.consume()
                        fraction = (change.position.y / heightPx.toFloat()).coerceIn(0f, 1f)
                        val idx = (fraction * (sections.size - 1)).roundToInt().coerceIn(0, sections.size - 1)
                        if (idx != activeSecIndex) {
                            activeSecIndex = idx
                            onScrubSection(idx)
                        }
                    },
                    onDragEnd = { isScrubbing = false },
                    onDragCancel = { isScrubbing = false }
                )
            }
    ) {
        val handleHeightPx = 100
        val handleOffsetY = ((heightPx - handleHeightPx).coerceAtLeast(1) * fraction).roundToInt()

        Box(
            modifier = Modifier
                .align(Alignment.TopEnd)
                .offset { IntOffset(0, handleOffsetY) }
                .padding(end = 3.dp)
                .width(if (isScrubbing) 6.dp else 4.dp)
                .height(36.dp)
                .clip(CircleShape)
                .background(
                    if (isScrubbing) PhotoHubOrange
                    else MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.45f)
                )
        )

        if (isScrubbing && activeSecIndex in sections.indices) {
            val sec = sections[activeSecIndex]
            Surface(
                shape = CircleShape,
                color = Color(0xFF1A120E).copy(alpha = 0.92f),
                border = BorderStroke(1.dp, PhotoHubOrange.copy(alpha = 0.5f)),
                shadowElevation = 4.dp,
                modifier = Modifier
                    .align(Alignment.TopEnd)
                    .offset { IntOffset(-130, handleOffsetY) }
            ) {
                Text(
                    text = sec.scrubLabel,
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.Bold,
                    color = Color.White,
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp)
                )
            }
        }
    }
}

fun shareFileViaChooser(context: android.content.Context, file: File) {
    val chooser = ShareUtils.buildShareChooserIntent(
        context = context,
        files = listOf(file),
        title = "Share Original",
        excludeComponents = arrayOf(ComponentName(context, ShareOriginalActivity::class.java))
    ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    context.startActivity(chooser)
}

@Composable
private fun ServerAlbumsDialog(
    selectedHashes: List<String> = emptyList(),
    onDismiss: () -> Unit,
    onSelectAlbum: (ServerAlbum) -> Unit,
    onAddedToAlbum: (String, Int) -> Unit = { _, _ -> }
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val settings = remember { AppSettings.getInstance(context) }
    var albums by remember { mutableStateOf<List<ServerAlbum>>(emptyList()) }
    var isLoading by remember { mutableStateOf(true) }
    var errorMsg by remember { mutableStateOf<String?>(null) }
    var newAlbumName by remember { mutableStateOf("") }
    var isCreating by remember { mutableStateOf(false) }

    LaunchedEffect(Unit) {
        try {
            albums = PhotoHubApiClient(context, settings).fetchAlbums()
        } catch (err: Exception) {
            errorMsg = err.localizedMessage ?: "Failed to load albums"
        } finally {
            isLoading = false
        }
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Text(
                if (selectedHashes.isEmpty()) "Cloud Albums" else "Add ${selectedHashes.size} to Album",
                fontWeight = FontWeight.ExtraBold
            )
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Row(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    OutlinedTextField(
                        value = newAlbumName,
                        onValueChange = { newAlbumName = it },
                        placeholder = { Text("New album name…") },
                        singleLine = true,
                        modifier = Modifier.weight(1f)
                    )
                    Button(
                        enabled = newAlbumName.isNotBlank() && !isCreating,
                        onClick = {
                            val title = newAlbumName.trim()
                            isCreating = true
                            scope.launch {
                                try {
                                    val created = PhotoHubApiClient(context, settings).createAlbum(
                                        name = title,
                                        hashes = selectedHashes
                                    )
                                    albums = listOf(created) + albums
                                    newAlbumName = ""
                                    if (selectedHashes.isNotEmpty()) {
                                        onAddedToAlbum(created.name, selectedHashes.size)
                                    }
                                } catch (err: Exception) {
                                    errorMsg = err.localizedMessage ?: "Could not create album"
                                } finally {
                                    isCreating = false
                                }
                            }
                        }
                    ) {
                        Text(if (isCreating) "…" else "Add")
                    }
                }
                when {
                    isLoading -> LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                    errorMsg != null -> Text(errorMsg!!, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                    albums.isEmpty() -> Text("No albums yet. Create one above!", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    else -> Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        albums.take(12).forEach { alb ->
                            Surface(
                                onClick = {
                                    if (selectedHashes.isNotEmpty()) {
                                        scope.launch {
                                            try {
                                                val count = PhotoHubApiClient(context, settings).addPhotosToAlbum(
                                                    albumId = alb.id,
                                                    hashes = selectedHashes
                                                )
                                                onAddedToAlbum(alb.name, count)
                                            } catch (err: Exception) {
                                                errorMsg = err.localizedMessage ?: "Could not add to album"
                                            }
                                        }
                                    } else {
                                        onSelectAlbum(alb)
                                    }
                                },
                                shape = RoundedCornerShape(12.dp),
                                color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f),
                                modifier = Modifier.fillMaxWidth()
                            ) {
                                Row(
                                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween
                                ) {
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text(alb.name, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                        Text("${alb.category} · ${alb.photoCount} item(s)", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                    }
                                    Icon(
                                        if (selectedHashes.isEmpty()) Icons.Rounded.ChevronRight else Icons.Rounded.AddCircle,
                                        null,
                                        tint = if (selectedHashes.isEmpty()) MaterialTheme.colorScheme.onSurfaceVariant else PhotoHubOrange
                                    )
                                }
                            }
                        }
                    }
                }
            }
        },
        confirmButton = {
            TextButton(onClick = onDismiss) { Text("Close", fontWeight = FontWeight.Bold) }
        }
    )
}

@Composable
private fun SmartCleanupDialog(
    onDismiss: () -> Unit,
    onTrashCompleted: () -> Unit
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val settings = remember { AppSettings.getInstance(context) }
    var result by remember { mutableStateOf<CleanupSuggestionsResult?>(null) }
    var isLoading by remember { mutableStateOf(true) }
    var isTrashing by remember { mutableStateOf(false) }
    var errorMsg by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(Unit) {
        try {
            result = PhotoHubApiClient(context, settings).fetchCleanupSuggestions(scan = true)
        } catch (err: Exception) {
            errorMsg = err.localizedMessage ?: "Failed to scan library"
        } finally {
            isLoading = false
        }
    }

    val allSuggestedHashes = remember(result) {
        val r = result ?: return@remember emptyList()
        (r.similarGroups.flatMap { it.suggestedHashes } + r.blurryPhotos.map { it.hash }).distinct()
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("✨ Smart Cleanup", fontWeight = FontWeight.ExtraBold) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                when {
                    isLoading -> {
                        Text("Scanning for burst duplicates & blurry photos…", style = MaterialTheme.typography.bodySmall)
                        LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                    }
                    errorMsg != null -> Text(errorMsg!!, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                    result != null -> {
                        val r = result!!
                        val reclaimText = Formatter.formatFileSize(context, r.totalReclaimableBytes)
                        Text(
                            "Found ${r.similarGroups.size} similar burst group(s) and ${r.blurryPhotos.size} blurry shot(s) (~$reclaimText reclaimable).",
                            style = MaterialTheme.typography.bodyMedium
                        )
                        if (allSuggestedHashes.isEmpty()) {
                            Text("Your library looks super clean!", color = PhotoHubMint, fontWeight = FontWeight.Bold)
                        } else {
                            Text(
                                "Moving suggested shots to 30-day Trash lets you review or restore them anytime.",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                        }
                    }
                }
            }
        },
        confirmButton = {
            if (allSuggestedHashes.isNotEmpty()) {
                Button(
                    enabled = !isTrashing,
                    onClick = {
                        isTrashing = true
                        scope.launch {
                            try {
                                PhotoHubApiClient(context, settings).moveServerPhotosToTrash(allSuggestedHashes)
                                onTrashCompleted()
                            } catch (err: Exception) {
                                errorMsg = err.localizedMessage ?: "Could not move to Trash"
                                isTrashing = false
                            }
                        }
                    },
                    colors = ButtonDefaults.buttonColors(containerColor = PhotoHubOrange, contentColor = Color.White)
                ) {
                    Text(if (isTrashing) "Moving…" else "Trash ${allSuggestedHashes.size} Shot(s)")
                }
            } else {
                TextButton(onClick = onDismiss) { Text("Done", fontWeight = FontWeight.Bold) }
            }
        },
        dismissButton = {
            if (allSuggestedHashes.isNotEmpty()) {
                TextButton(onClick = onDismiss) { Text("Cancel") }
            }
        }
    )
}

private fun android.content.Context.findHostActivity(): Activity? {
    var ctx = this
    while (ctx is ContextWrapper) {
        if (ctx is Activity) return ctx
        ctx = ctx.baseContext
    }
    return null
}

@Composable
private fun RestoreMissingProxiesDialog(
    onDismiss: (restoredCount: Int) -> Unit
) {
    val context = LocalContext.current
    val settings = remember { AppSettings.getInstance(context) }
    val scope = rememberCoroutineScope()

    var isScanning by remember { mutableStateOf(true) }
    var scanError by remember { mutableStateOf<String?>(null) }
    var allMissingItems by remember { mutableStateOf<List<ServerPhoto>>(emptyList()) }
    var alreadyOnPhoneCount by remember { mutableStateOf(0) }
    var includeVideos by remember { mutableStateOf(true) }
    var restoreMotionWithMotion by remember { mutableStateOf(true) }

    var isRestoring by remember { mutableStateOf(false) }
    var isPausedOffline by remember { mutableStateOf(false) }
    var isDone by remember { mutableStateOf(false) }
    var statusPhase by remember { mutableStateOf("") }
    var processedCount by remember { mutableStateOf(0) }
    var restoredCount by remember { mutableStateOf(0) }
    var skippedPendingCount by remember { mutableStateOf(0) }
    var failedCount by remember { mutableStateOf(0) }
    var completedHashes by remember { mutableStateOf<Set<String>>(emptySet()) }
    var cancelRequested by remember { mutableStateOf(false) }
    var activeJob by remember { mutableStateOf<kotlinx.coroutines.Job?>(null) }

    // Keep screen awake during foreground restore and always clear on finish/cancel/dismiss
    DisposableEffect(isRestoring) {
        val window = context.findHostActivity()?.window
        if (isRestoring) {
            window?.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        } else {
            window?.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
        onDispose {
            window?.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
    }

    val targetItems = remember(allMissingItems, includeVideos, completedHashes) {
        WipeRecoveryPlanner.filterTargets(allMissingItems, includeVideos, completedHashes)
    }
    val totalPlanned = remember(allMissingItems, includeVideos) {
        allMissingItems.count { includeVideos || !it.isVideo }
    }
    val estimatedBytes = remember(targetItems, restoreMotionWithMotion) {
        WipeRecoveryPlanner.estimateDownloadBytes(targetItems, restoreMotionWithMotion)
    }
    val motionMissingCount = remember(targetItems) {
        targetItems.count { !it.isVideo && it.isMotionPhotoAsset }
    }
    val staticPhotoMissingCount = remember(targetItems) {
        targetItems.count { !it.isVideo && !it.isMotionPhotoAsset }
    }
    val videoMissingCount = remember(targetItems) {
        targetItems.count { it.isVideo }
    }

    fun runScan() {
        isScanning = true
        scanError = null
        scope.launch {
            try {
                val api = PhotoHubApiClient(context, settings)
                val serverPhotos = api.fetchAllServerPhotos(sync = true, bypassEtag = true)
                val tracker = LocalProxyTracker.getInstance(context)
                val mediaService = MediaLibraryService(context)
                val tracked = tracker.allTrackedLocalAssetIdsByMaster()
                val diff = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                    WipeRecoveryPlanner.computeMissingItems(
                        serverPhotos = serverPhotos,
                        trackedByMaster = tracked,
                        isUriLive = { uri -> mediaService.isMediaUriLive(uri) }
                    )
                }
                allMissingItems = diff.missingItems
                alreadyOnPhoneCount = diff.alreadyOnPhoneCount
            } catch (err: Exception) {
                scanError = err.localizedMessage ?: "Failed to scan Cloud library."
            } finally {
                isScanning = false
            }
        }
    }

    fun startRestore() {
        val queue = targetItems
        if (queue.isEmpty()) {
            isDone = true
            return
        }
        cancelRequested = false
        isRestoring = true
        isPausedOffline = false
        isDone = false
        val baseRestored = restoredCount
        val baseSkipped = skippedPendingCount
        val baseFailed = failedCount
        val baseProcessed = processedCount

        activeJob?.cancel()
        activeJob = scope.launch {
            val bgManager = com.photohub.compressor.background.BackgroundBackupManager.getInstance(context)
            bgManager.beginRestorePause()
            try {
                val api = PhotoHubApiClient(context, settings)
                val mediaService = MediaLibraryService(context)
                val tracker = LocalProxyTracker.getInstance(context)
                val summary = WipeRecoveryRunner.run(
                    items = queue,
                    alreadyOnPhoneCount = alreadyOnPhoneCount,
                    initialCompletedHashes = completedHashes,
                    restoreMotionWithMotion = restoreMotionWithMotion,
                    isCancelled = { cancelRequested },
                    downloadOriginal = { item ->
                        api.downloadMasterToTempFile(
                            hash = item.hash,
                            preferredFilename = item.originalFilename ?: item.originalName,
                            expectedSizeBytes = item.size.takeIf { it > 0L },
                            isVideo = item.isVideo
                        )
                    },
                    downloadDeviceProxy = { item -> api.downloadDeviceProxy(item.hash, generate = true) },
                    validateFile = { file, isVideo -> mediaService.isValidMediaFileHeader(file, isVideo) },
                    computeSha256 = { file -> file.inputStream().use { ProxyGenerator.computeStreamSha256(it) } },
                    saveOriginalToMediaStore = { item, file ->
                        val effectiveName = item.originalFilename ?: item.originalName
                        mediaService.saveRestoredOriginalToGallery(
                            file = file,
                            isVideo = item.isVideo,
                            originalFilename = effectiveName,
                            creationDateMs = item.parsedCreationDateMs,
                            expectedSizeBytes = item.size.takeIf { it > 0L },
                            beforePublishPending = { pendingUri ->
                                tracker.markRestoredOriginal(pendingUri, item.hash)
                            }
                        )
                    },
                    saveToMediaStore = { item, file, mime ->
                        val prefix = ProxyGenerator.proxyPrefixTag(item.hash)
                        val baseName = item.originalName.substringBeforeLast('.', item.originalName).ifBlank { "MEDIA" }
                        val ext = file.extension.ifBlank { if (item.isVideo) "mp4" else "jpg" }
                        val displayName = if (prefix.isNotBlank()) "${ProxyGenerator.PROXY_FILENAME_PREFIX}${prefix}_${baseName}.$ext" else "$baseName.$ext"
                        val proxySha = runCatching { file.inputStream().use { ProxyGenerator.computeStreamSha256(it) } }.getOrDefault("")
                        mediaService.saveRestoredDeviceProxyToGallery(
                            file = file,
                            isVideo = item.isVideo,
                            displayName = displayName,
                            creationDateMs = item.parsedCreationDateMs,
                            mimeType = mime,
                            beforePublishPending = { pendingUri ->
                                tracker.markAsProxy(
                                    assetId = pendingUri,
                                    proxySha256 = proxySha,
                                    masterHash = item.hash,
                                    originalName = item.originalName,
                                    masterSizeBytes = item.size,
                                    localProxySizeBytes = file.length(),
                                    isGeneratedProxy = true
                                )
                            }
                        )
                    },
                    markRestoredAsOriginal = { rec ->
                        tracker.markRestoredOriginal(rec.mediaStoreUri, rec.serverHash)
                    },
                    markRestoredAsGeneratedProxy = { rec ->
                        val target = queue.firstOrNull { it.hash.equals(rec.serverHash, ignoreCase = true) }
                        tracker.markAsProxy(
                            assetId = rec.mediaStoreUri,
                            proxySha256 = rec.proxySha256,
                            masterHash = rec.serverHash,
                            originalName = target?.originalName,
                            masterSizeBytes = target?.size,
                            localProxySizeBytes = target?.deviceProxySize,
                            isGeneratedProxy = rec.isGeneratedProxy
                        )
                    },
                    onProgress = { prog ->
                        processedCount = baseProcessed + prog.processed
                        restoredCount = baseRestored + prog.restoredCount
                        skippedPendingCount = baseSkipped + prog.skippedPendingCount
                        failedCount = baseFailed + prog.failedCount
                        statusPhase = prog.phase
                    }
                )
                completedHashes = summary.completedHashes
                restoredCount = baseRestored + summary.restoredCount
                skippedPendingCount = baseSkipped + summary.skippedPendingCount
                failedCount = baseFailed + summary.failedCount
                isRestoring = false
                if (summary.pausedOffline) {
                    isPausedOffline = true
                    statusPhase = summary.pauseMessage ?: "Home Storage Node is offline."
                } else {
                    isDone = true
                    if (cancelRequested) statusPhase = "Cancelled by user."
                }
            } finally {
                bgManager.endRestorePause()
            }
        }
    }

    LaunchedEffect(Unit) { runScan() }

    AlertDialog(
        onDismissRequest = {
            if (!isRestoring) {
                onDismiss(restoredCount)
            }
        },
        title = {
            Text(
                text = when {
                    isPausedOffline -> "Paused — Storage Offline"
                    isDone -> "Restore Complete"
                    else -> "Restore Missing"
                },
                fontWeight = FontWeight.Bold
            )
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                when {
                    isScanning -> {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp)
                        ) {
                            CircularProgressIndicator(modifier = Modifier.size(20.dp), color = PhotoHubOrange, strokeWidth = 2.dp)
                            Text("Checking which Cloud items are missing from this device…", style = MaterialTheme.typography.bodySmall)
                        }
                    }
                    scanError != null -> {
                        Text(scanError.orEmpty(), color = PhotoHubRed, style = MaterialTheme.typography.bodySmall)
                    }
                    isRestoring || isPausedOffline || isDone -> {
                        val denom = totalPlanned.coerceAtLeast(1)
                        LinearProgressIndicator(
                            progress = { (processedCount.toFloat() / denom.toFloat()).coerceIn(0f, 1f) },
                            modifier = Modifier.fillMaxWidth(),
                            color = if (isPausedOffline) PhotoHubRed else PhotoHubOrange
                        )
                        Text(
                            "$processedCount / $denom · $statusPhase",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                        HorizontalDivider()
                        Text("Restored: $restoredCount", style = MaterialTheme.typography.labelMedium, color = PhotoHubMint, fontWeight = FontWeight.Bold)
                        Text("Already on Phone: $alreadyOnPhoneCount", style = MaterialTheme.typography.labelMedium)
                        Text("Preparing Small Copy / Skipped: $skippedPendingCount", style = MaterialTheme.typography.labelMedium, color = PhotoHubAmber)
                        Text("Failed: $failedCount", style = MaterialTheme.typography.labelMedium, color = PhotoHubRed)
                    }
                    else -> {
                        if (targetItems.isEmpty()) {
                            Text(
                                "All $alreadyOnPhoneCount backed-up Cloud item(s) are already present on this phone.",
                                style = MaterialTheme.typography.bodySmall,
                                color = PhotoHubMint,
                                fontWeight = FontWeight.Bold
                            )
                        } else {
                            Text(
                                "${targetItems.size} missing item(s) found ($alreadyOnPhoneCount already on phone).",
                                style = MaterialTheme.typography.bodyMedium,
                                fontWeight = FontWeight.Bold
                            )
                            val motionLabel = if (restoreMotionWithMotion) {
                                "$motionMissingCount Motion Photo(s) (with motion)"
                            } else {
                                "$motionMissingCount Motion Photo(s) (small still)"
                            }
                            Text(
                                "$motionLabel, $staticPhotoMissingCount photo(s) (small copy), $videoMissingCount video(s)",
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.SemiBold
                            )
                            Text(
                                "Estimated download: ~${Formatter.formatFileSize(context, estimatedBytes)}",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween
                            ) {
                                Column(modifier = Modifier.weight(1f)) {
                                    Text("Include motion & sound", style = MaterialTheme.typography.bodyMedium)
                                    Text(
                                        "Uses more phone space than a still photo",
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant
                                    )
                                }
                                Switch(
                                    checked = restoreMotionWithMotion,
                                    onCheckedChange = { restoreMotionWithMotion = it }
                                )
                            }
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween
                            ) {
                                Text("Include Videos", style = MaterialTheme.typography.bodyMedium)
                                Switch(
                                    checked = includeVideos,
                                    onCheckedChange = { includeVideos = it }
                                )
                            }
                            Text(
                                text = if (restoreMotionWithMotion) {
                                    "Motion Photos download with full motion & sound; other photos download as small copies. Uses much less space — you can grab full quality anytime."
                                } else {
                                    "Motion Photos will restore as static proxies to save space. Full motion originals remain safe on your Home Server."
                                },
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                        }
                    }
                }
            }
        },
        confirmButton = {
            when {
                isScanning -> {}
                scanError != null -> {
                    TextButton(onClick = { runScan() }) { Text("Retry", fontWeight = FontWeight.Bold) }
                }
                isRestoring -> {
                    TextButton(
                        onClick = {
                            cancelRequested = true
                            activeJob?.cancel()
                            isRestoring = false
                            isDone = true
                            statusPhase = "Cancelled by user."
                        }
                    ) {
                        Text("Cancel", color = PhotoHubRed, fontWeight = FontWeight.Bold)
                    }
                }
                isPausedOffline && targetItems.isNotEmpty() -> {
                    Button(
                        onClick = { startRestore() },
                        colors = ButtonDefaults.buttonColors(containerColor = PhotoHubOrange, contentColor = Color.White)
                    ) {
                        Text("Resume (${targetItems.size})")
                    }
                }
                isDone || targetItems.isEmpty() -> {
                    Button(
                        onClick = { onDismiss(restoredCount) },
                        colors = ButtonDefaults.buttonColors(containerColor = PhotoHubOrange, contentColor = Color.White)
                    ) {
                        Text("Done")
                    }
                }
                else -> {
                    Button(
                        onClick = { startRestore() },
                        colors = ButtonDefaults.buttonColors(containerColor = PhotoHubOrange, contentColor = Color.White)
                    ) {
                        Text("Restore ${targetItems.size}")
                    }
                }
            }
        },
        dismissButton = {
            if (!isRestoring && !isDone) {
                TextButton(onClick = { onDismiss(restoredCount) }) { Text("Close") }
            }
        }
    )
}
