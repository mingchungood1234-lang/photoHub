package com.photohub.compressor.ui.screens

import android.app.Activity
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.text.format.Formatter
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.*
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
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
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.photohub.compressor.data.AppSettings
import com.photohub.compressor.data.BackupStorageMode
import com.photohub.compressor.data.PhotoCandidate
import com.photohub.compressor.data.PhotoCompressionState
import com.photohub.compressor.media.BackupPipelineOutcome
import com.photohub.compressor.media.BackupPipelineResult
import com.photohub.compressor.media.MediaAccessLevel
import com.photohub.compressor.media.MediaLibraryService
import com.photohub.compressor.media.PhotoBackupPipeline
import com.photohub.compressor.media.TrashOrDeleteRequestResult
import com.photohub.compressor.network.PhotoHubApiClient
import com.photohub.compressor.sync.LocalProxyTracker
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.withContext
import com.photohub.compressor.ui.components.*
import com.photohub.compressor.ui.theme.*
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private enum class OnboardingStage {
    CHOOSE_MODE,
    TUTORIAL,
    TEST_RUN
}

/**
 * First-launch backup mode selection + animated interactive tutorial + 1-Photo Test Run
 * shown once when photoHub is first opened on the device (and replayable anytime from Settings).
 */
@Composable
fun OnboardingScreen(
    initialMode: BackupStorageMode? = null,
    isReplay: Boolean = false,
    onComplete: (BackupStorageMode) -> Unit,
    onOpenCloudGallery: (() -> Unit)? = null,
    onDismissReplay: (() -> Unit)? = null
) {
    var stage by remember { mutableStateOf(OnboardingStage.CHOOSE_MODE) }
    var selectedMode by remember { mutableStateOf(if (isReplay) initialMode else null) }
    val activeMode = selectedMode ?: BackupStorageMode.OPTIMIZE_STORAGE

    val bgBrush = Brush.verticalGradient(
        colors = listOf(
            MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.72f),
            MaterialTheme.colorScheme.background
        )
    )

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(bgBrush)
            .statusBarsPadding()
            .navigationBarsPadding()
            .imePadding(),
        contentAlignment = Alignment.TopCenter
    ) {
        OnboardingAmbientGlow()

        AnimatedContent(
            targetState = stage,
            modifier = Modifier
                .fillMaxSize()
                .widthIn(max = 560.dp),
            transitionSpec = {
                if (targetState == OnboardingStage.TUTORIAL) {
                    (slideInHorizontally(tween(340)) { it / 3 } + fadeIn(tween(260))) togetherWith
                        (slideOutHorizontally(tween(300)) { -it / 3 } + fadeOut(tween(200)))
                } else {
                    (slideInHorizontally(tween(340)) { -it / 3 } + fadeIn(tween(260))) togetherWith
                        (slideOutHorizontally(tween(300)) { it / 3 } + fadeOut(tween(200)))
                }
            },
            label = "onboardingStage"
        ) { currentStage ->
            when (currentStage) {
                OnboardingStage.CHOOSE_MODE -> ModeSelectionStage(
                    selectedMode = selectedMode,
                    isReplay = isReplay,
                    onSelect = { selectedMode = it },
                    onContinue = { stage = OnboardingStage.TUTORIAL },
                    onDismissReplay = onDismissReplay
                )

                OnboardingStage.TUTORIAL -> AnimatedTutorialStage(
                    mode = activeMode,
                    isReplay = isReplay,
                    onBackToMode = { stage = OnboardingStage.CHOOSE_MODE },
                    onStartTestRun = { stage = OnboardingStage.TEST_RUN },
                    onFinish = { onComplete(activeMode) }
                )

                OnboardingStage.TEST_RUN -> OnePhotoTestRunStage(
                    mode = activeMode,
                    isReplay = isReplay,
                    onBackToTutorial = { stage = OnboardingStage.TUTORIAL },
                    onFinish = { onComplete(activeMode) },
                    onOpenCloudGallery = {
                        onComplete(activeMode)
                        onOpenCloudGallery?.invoke()
                    }
                )
            }
        }
    }
}

@Composable
private fun OnboardingAmbientGlow() {
    val infinite = rememberInfiniteTransition(label = "onboardingGlow")
    val drift by infinite.animateFloat(
        initialValue = -16f,
        targetValue = 16f,
        animationSpec = infiniteRepeatable(
            animation = tween(4200, easing = FastOutSlowInEasing),
            repeatMode = RepeatMode.Reverse
        ),
        label = "drift"
    )

    Box(modifier = Modifier.fillMaxSize()) {
        Box(
            modifier = Modifier
                .size(220.dp)
                .offset(x = (-70 + drift).dp, y = (-50 - drift).dp)
                .clip(CircleShape)
                .background(
                    Brush.radialGradient(
                        listOf(PhotoHubOrange.copy(alpha = 0.14f), Color.Transparent)
                    )
                )
        )
        Box(
            modifier = Modifier
                .align(Alignment.BottomEnd)
                .size(210.dp)
                .offset(x = (60 - drift).dp, y = (40 + drift).dp)
                .clip(CircleShape)
                .background(
                    Brush.radialGradient(
                        listOf(PhotoHubAmber.copy(alpha = 0.14f), Color.Transparent)
                    )
                )
        )
    }
}

@Composable
private fun ModeSelectionStage(
    selectedMode: BackupStorageMode?,
    isReplay: Boolean,
    onSelect: (BackupStorageMode) -> Unit,
    onContinue: () -> Unit,
    onDismissReplay: (() -> Unit)?
) {
    Column(modifier = Modifier.fillMaxSize()) {
        if (isReplay && onDismissReplay != null) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 8.dp),
                horizontalArrangement = Arrangement.End
            ) {
                IconButton(onClick = onDismissReplay) {
                    Icon(Icons.Rounded.Close, contentDescription = "Close")
                }
            }
        }

        Column(
            modifier = Modifier
                .weight(1f)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 18.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(16.dp)
        ) {
            Spacer(modifier = Modifier.height(if (isReplay) 4.dp else 18.dp))

            SunnyMascot(
                mood = if (selectedMode == null) MascotMood.HAPPY else MascotMood.CELEBRATE,
                size = 104.dp
            )

            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                Text(
                    text = "Welcome to photoHub",
                    style = MaterialTheme.typography.headlineSmall,
                    fontWeight = FontWeight.ExtraBold,
                    textAlign = TextAlign.Center
                )
                Text(
                    text = "Choose how photoHub should handle photos & videos on this device.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.padding(horizontal = 12.dp)
                )
            }

            ModeOptionCard(
                mode = BackupStorageMode.OPTIMIZE_STORAGE,
                isSelected = selectedMode == BackupStorageMode.OPTIMIZE_STORAGE,
                icon = Icons.Rounded.AutoAwesome,
                badgeText = "Save ~90% Space",
                accent = PhotoHubOrange,
                bullets = listOf(
                    Icons.Rounded.CloudUpload to "Backs up full-resolution originals to your cloud",
                    Icons.Rounded.Compress to "Replaces originals on phone with tiny previews",
                    Icons.Rounded.IosShare to "Share or restore full originals anytime"
                ),
                onClick = { onSelect(BackupStorageMode.OPTIMIZE_STORAGE) }
            )

            ModeOptionCard(
                mode = BackupStorageMode.BACKUP_ONLY,
                isSelected = selectedMode == BackupStorageMode.BACKUP_ONLY,
                icon = Icons.Rounded.VerifiedUser,
                badgeText = "Originals Untouched",
                accent = PhotoHubMint,
                bullets = listOf(
                    Icons.Rounded.CloudUpload to "Automatically backs up every photo & video",
                    Icons.Rounded.Lock to "Never deletes or compresses photos on your phone",
                    Icons.Rounded.PhotoLibrary to "Ideal if you have plenty of phone storage"
                ),
                onClick = { onSelect(BackupStorageMode.BACKUP_ONLY) }
            )

            Text(
                text = "You can switch between modes anytime in Settings.",
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                textAlign = TextAlign.Center
            )

            val context = LocalContext.current
            val legalBaseUrl = remember {
                AppSettings.getInstance(context).current.gatewayUrl?.trimEnd('/') ?: ""
            }
            if (legalBaseUrl.isNotBlank()) {
                Row(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier.padding(bottom = 12.dp)
                ) {
                    TextButton(
                        onClick = {
                            runCatching {
                                context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("$legalBaseUrl/privacy")))
                            }
                        }
                    ) {
                        Text("Privacy Policy", style = MaterialTheme.typography.labelSmall)
                    }
                    Text("·", color = MaterialTheme.colorScheme.onSurfaceVariant)
                    TextButton(
                        onClick = {
                            runCatching {
                                context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("$legalBaseUrl/terms")))
                            }
                        }
                    ) {
                        Text("Terms of Service", style = MaterialTheme.typography.labelSmall)
                    }
                }
            } else {
                Spacer(modifier = Modifier.height(12.dp))
            }
        }

        Box(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 20.dp, vertical = 16.dp)
        ) {
            GradientPrimaryButton(
                text = if (selectedMode == null) "Choose an Option Above" else "Continue to Quick Tour",
                icon = if (selectedMode != null) Icons.Rounded.ChevronRight else null,
                enabled = selectedMode != null,
                onClick = onContinue,
                modifier = Modifier.fillMaxWidth()
            )
        }
    }
}

@Composable
private fun ModeOptionCard(
    mode: BackupStorageMode,
    isSelected: Boolean,
    icon: ImageVector,
    badgeText: String,
    accent: Color,
    bullets: List<Pair<ImageVector, String>>,
    onClick: () -> Unit
) {
    val scale by animateFloatAsState(
        targetValue = if (isSelected) 1.018f else 1f,
        animationSpec = spring(dampingRatio = 0.68f, stiffness = 420f),
        label = "modeCardScale"
    )
    val borderColor by animateColorAsState(
        targetValue = if (isSelected) accent else MaterialTheme.colorScheme.outlineVariant,
        animationSpec = tween(220),
        label = "modeCardBorder"
    )

    Surface(
        shape = RoundedCornerShape(22.dp),
        color = MaterialTheme.colorScheme.surface,
        border = BorderStroke(if (isSelected) 2.2.dp else 1.dp, borderColor),
        shadowElevation = if (isSelected) 8.dp else 1.dp,
        modifier = Modifier
            .fillMaxWidth()
            .scale(scale)
            .clip(RoundedCornerShape(22.dp))
            .clickable(onClick = onClick)
    ) {
        Column(
            modifier = Modifier.padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                modifier = Modifier.fillMaxWidth()
            ) {
                Box(
                    modifier = Modifier
                        .size(46.dp)
                        .clip(RoundedCornerShape(14.dp))
                        .background(accent.copy(alpha = if (isSelected) 0.20f else 0.12f)),
                    contentAlignment = Alignment.Center
                ) {
                    Icon(icon, contentDescription = null, tint = accent, modifier = Modifier.size(24.dp))
                }

                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(
                        text = mode.title,
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.ExtraBold
                    )
                    Surface(
                        shape = CircleShape,
                        color = accent.copy(alpha = 0.13f)
                    ) {
                        Text(
                            text = badgeText,
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.Bold,
                            color = accent,
                            modifier = Modifier.padding(horizontal = 9.dp, vertical = 3.dp)
                        )
                    }
                }

                Box(
                    modifier = Modifier
                        .size(26.dp)
                        .clip(CircleShape)
                        .background(if (isSelected) accent else Color.Transparent),
                    contentAlignment = Alignment.Center
                ) {
                    if (isSelected) {
                        Icon(
                            Icons.Rounded.Check,
                            contentDescription = "Selected",
                            tint = Color.White,
                            modifier = Modifier.size(16.dp)
                        )
                    } else {
                        Surface(
                            shape = CircleShape,
                            color = Color.Transparent,
                            border = BorderStroke(2.dp, MaterialTheme.colorScheme.outlineVariant),
                            modifier = Modifier.fillMaxSize()
                        ) {}
                    }
                }
            }

            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                for ((bIcon, text) in bullets) {
                    Row(
                        verticalAlignment = Alignment.Top,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        Icon(
                            imageVector = bIcon,
                            contentDescription = null,
                            tint = accent,
                            modifier = Modifier
                                .padding(top = 2.dp)
                                .size(15.dp)
                        )
                        Text(
                            text = text,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun AnimatedTutorialStage(
    mode: BackupStorageMode,
    isReplay: Boolean,
    onBackToMode: () -> Unit,
    onStartTestRun: () -> Unit,
    onFinish: () -> Unit
) {
    val totalPages = 4
    val pagerState = rememberPagerState(initialPage = 0, pageCount = { totalPages })
    val scope = rememberCoroutineScope()
    val isBackupOnly = mode == BackupStorageMode.BACKUP_ONLY

    Column(modifier = Modifier.fillMaxSize()) {
        // Top header bar
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Surface(
                onClick = onBackToMode,
                shape = CircleShape,
                color = MaterialTheme.colorScheme.primaryContainer
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(3.dp)
                ) {
                    Icon(
                        Icons.Rounded.ChevronLeft,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onPrimaryContainer,
                        modifier = Modifier.size(16.dp)
                    )
                    Text(
                        "Mode",
                        style = MaterialTheme.typography.labelLarge,
                        fontWeight = FontWeight.Bold,
                        color = MaterialTheme.colorScheme.onPrimaryContainer
                    )
                }
            }

            Spacer(modifier = Modifier.weight(1f))

            WarmStatChip(
                text = mode.shortTitle,
                tint = if (isBackupOnly) PhotoHubMint else PhotoHubOrange,
                icon = if (isBackupOnly) Icons.Rounded.VerifiedUser else Icons.Rounded.AutoAwesome
            )

            Spacer(modifier = Modifier.weight(1f))

            TextButton(onClick = onFinish) {
                Text(
                    if (pagerState.currentPage < totalPages - 1) "Skip" else "Done",
                    fontWeight = FontWeight.Bold,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }
        }

        // Swipeable animated pages
        HorizontalPager(
            state = pagerState,
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth()
        ) { page ->
            when (page) {
                0 -> TutorialSlideLayout(
                    title = "Every Memory, Verified & Safe",
                    description = "Your photos and 4K videos upload safely to your private cloud with SHA-256 verification so nothing is ever lost."
                ) {
                    UploadFlowAnimationCard()
                }

                1 -> if (!isBackupOnly) {
                    TutorialSlideLayout(
                        title = "Reclaim Up to 90% Space",
                        description = "Keep crisp lightweight previews in your native Gallery while full-resolution originals stay safely in your cloud."
                    ) {
                        OptimizeStorageAnimationCard()
                    }
                } else {
                    TutorialSlideLayout(
                        title = "Originals Stay Untouched",
                        description = "Backup Only never deletes, replaces, or compresses photos on your phone — your full-resolution library stays intact."
                    ) {
                        BackupOnlyAnimationCard()
                    }
                }

                2 -> TutorialSlideLayout(
                    title = if (isBackupOnly) "Access & Share Anywhere" else "Share Full Quality Anytime",
                    description = if (isBackupOnly) {
                        "Browse your full timeline from any device or web browser, search instantly, and share expiring photo links in one tap."
                    } else {
                        "Tap Share Original to fetch the exact full-res master on demand, or restore your full library back to Gallery anytime."
                    }
                ) {
                    ShareAccessAnimationCard(isBackupOnly = isBackupOnly)
                }

                else -> ReadyCelebrationSlide(
                    mode = mode,
                    onChangeMode = onBackToMode
                )
            }
        }

        // Page indicator pills + navigation buttons
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 20.dp, vertical = 18.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(16.dp)
        ) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                repeat(totalPages) { idx ->
                    val selected = pagerState.currentPage == idx
                    val width by animateDpAsState(
                        targetValue = if (selected) 26.dp else 8.dp,
                        animationSpec = spring(dampingRatio = 0.72f, stiffness = 420f),
                        label = "dotWidth"
                    )
                    Box(
                        modifier = Modifier
                            .height(8.dp)
                            .width(width)
                            .clip(CircleShape)
                            .background(if (selected) PhotoHubOrange else PhotoHubOrange.copy(alpha = 0.25f))
                    )
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                if (pagerState.currentPage > 0) {
                    SoftOrangeButton(
                        text = "",
                        icon = Icons.Rounded.ChevronLeft,
                        onClick = {
                            scope.launch {
                                pagerState.animateScrollToPage(pagerState.currentPage - 1)
                            }
                        },
                        modifier = Modifier.width(56.dp)
                    )
                }

                val isLast = pagerState.currentPage == totalPages - 1
                GradientPrimaryButton(
                    text = when {
                        !isLast -> "Next"
                        else -> "Try a 1-Photo Test Run"
                    },
                    icon = if (isLast) Icons.Rounded.Science else Icons.Rounded.ChevronRight,
                    onClick = {
                        if (!isLast) {
                            scope.launch {
                                pagerState.animateScrollToPage(pagerState.currentPage + 1)
                            }
                        } else {
                            onStartTestRun()
                        }
                    },
                    modifier = Modifier.weight(1f)
                )
            }

            if (pagerState.currentPage == totalPages - 1) {
                TextButton(
                    onClick = onFinish,
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Text(
                        text = if (isReplay) "Skip for Now · Close" else "Skip for Now",
                        fontWeight = FontWeight.SemiBold,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                }
            }
        }
    }
}

private enum class TestStepStatus { PENDING, ACTIVE, DONE, SKIPPED }

@Composable
private fun OnePhotoTestRunStage(
    mode: BackupStorageMode,
    isReplay: Boolean,
    onBackToTutorial: () -> Unit,
    onFinish: () -> Unit,
    onOpenCloudGallery: () -> Unit
) {
    val context = LocalContext.current
    val settings = remember { AppSettings.getInstance(context) }
    val settingsState by settings.state.collectAsStateWithLifecycle()
    val mediaService = remember { MediaLibraryService(context) }
    val tracker = remember { LocalProxyTracker.getInstance(context) }
    val scope = rememberCoroutineScope()

    var selectedCandidate by remember { mutableStateOf<PhotoCandidate?>(null) }
    var selectedThumb by remember { mutableStateOf<Bitmap?>(null) }
    var isSearchingPhoto by remember { mutableStateOf(false) }

    var isRunning by remember { mutableStateOf(false) }
    var isCompleted by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }

    var step1Status by remember { mutableStateOf(TestStepStatus.PENDING) }
    var step2Status by remember { mutableStateOf(TestStepStatus.PENDING) }
    var step3Status by remember { mutableStateOf(TestStepStatus.PENDING) }
    var step4Status by remember { mutableStateOf(TestStepStatus.PENDING) }

    var beforeBytes by remember { mutableStateOf<Long?>(null) }
    var afterBytes by remember { mutableStateOf<Long?>(null) }
    var trashOutcomeNote by remember { mutableStateOf<String?>(null) }

    var showPrePrompt by remember { mutableStateOf(false) }
    var pendingTrashCandidateId by remember { mutableStateOf<String?>(null) }

    val trashLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.StartIntentSenderForResult()
    ) { result ->
        if (result.resultCode == Activity.RESULT_OK) {
            step4Status = TestStepStatus.DONE
            trashOutcomeNote = "Original moved safely to your phone's Trash (30 days)."
        } else {
            step4Status = TestStepStatus.SKIPPED
            trashOutcomeNote = "Original kept on phone — your full-res backup is safely stored on your server."
        }
        settings.markTestRunCompleted()
        isRunning = false
        isCompleted = true
    }

    fun launchTrashForTestPhoto(assetId: String) {
        try {
            when (val res = mediaService.prepareTrashOrDeleteOriginals(listOf(assetId))) {
                is TrashOrDeleteRequestResult.DeletedImmediately -> {
                    step4Status = TestStepStatus.DONE
                    trashOutcomeNote = "Original moved safely to Trash."
                    settings.markTestRunCompleted()
                    isRunning = false
                    isCompleted = true
                }
                is TrashOrDeleteRequestResult.NeedsSystemConfirmation -> {
                    trashLauncher.launch(IntentSenderRequest.Builder(res.intentSender).build())
                }
            }
        } catch (err: Exception) {
            step4Status = TestStepStatus.SKIPPED
            trashOutcomeNote = "Original kept on phone (${err.localizedMessage ?: "Trash prompt skipped"})."
            settings.markTestRunCompleted()
            isRunning = false
            isCompleted = true
        }
    }

    val photoPickerLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.PickVisualMedia()
    ) { uri ->
        if (uri != null) {
            scope.launch(Dispatchers.IO) {
                var displayName = "Selected Photo.jpg"
                var sizeBytes = 0L
                val mimeType = context.contentResolver.getType(uri) ?: "image/jpeg"
                runCatching {
                    context.contentResolver.query(
                        uri,
                        arrayOf(android.provider.OpenableColumns.DISPLAY_NAME, android.provider.OpenableColumns.SIZE),
                        null,
                        null,
                        null
                    )?.use { cursor ->
                        if (cursor.moveToFirst()) {
                            val nameIdx = cursor.getColumnIndex(android.provider.OpenableColumns.DISPLAY_NAME)
                            val sizeIdx = cursor.getColumnIndex(android.provider.OpenableColumns.SIZE)
                            if (nameIdx >= 0) cursor.getString(nameIdx)?.takeIf { it.isNotBlank() }?.let { displayName = it }
                            if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) sizeBytes = cursor.getLong(sizeIdx).coerceAtLeast(0L)
                        }
                    }
                }
                val candidate = PhotoCandidate(
                    id = uri.toString(),
                    mediaStoreId = runCatching { android.content.ContentUris.parseId(uri) }.getOrDefault(0L),
                    isVideo = mimeType.startsWith("video/", ignoreCase = true),
                    durationMs = 0L,
                    filename = displayName,
                    mimeType = mimeType,
                    pixelWidth = 0,
                    pixelHeight = 0,
                    creationDateMs = System.currentTimeMillis(),
                    estimatedBytes = sizeBytes,
                    isSelected = true
                )
                val bmp = runCatching { mediaService.loadThumbnail(uri, 240) }.getOrNull()
                withContext(Dispatchers.Main) {
                    selectedCandidate = candidate
                    selectedThumb = bmp
                    errorMessage = null
                }
            }
        }
    }

    // Auto-suggest 1 recent unbacked-up photo if permission is granted
    LaunchedEffect(Unit) {
        if (mediaService.currentAccessLevel() != MediaAccessLevel.DENIED) {
            isSearchingPhoto = true
            val found: Pair<PhotoCandidate?, Bitmap?>? = withContext(Dispatchers.IO) {
                runCatching {
                    val candidates = mediaService.scanCandidates(
                        tracker = tracker,
                        maxResults = 12,
                        skipBackedUpOriginals = true
                    )
                    val photo = candidates.firstOrNull { !it.isVideo } ?: candidates.firstOrNull()
                    val bmp = photo?.let {
                        runCatching { mediaService.loadThumbnail(Uri.parse(it.id), 240) }.getOrNull()
                    }
                    photo to bmp
                }.getOrNull()
            }
            if (found != null) {
                selectedCandidate = found.first
                selectedThumb = found.second
            }
            isSearchingPhoto = false
        }
    }

    if (showPrePrompt && pendingTrashCandidateId != null) {
        TrashPrePromptDialog(
            onContinue = {
                settings.markTrashPrePromptSeen()
                val targetId = pendingTrashCandidateId
                showPrePrompt = false
                if (targetId != null) {
                    launchTrashForTestPhoto(targetId)
                }
            },
            onDismiss = {
                showPrePrompt = false
                step4Status = TestStepStatus.SKIPPED
                trashOutcomeNote = "Original kept on phone — safely backed up on your server."
                settings.markTestRunCompleted()
                isRunning = false
                isCompleted = true
            }
        )
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(horizontal = 20.dp)
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            IconButton(onClick = onBackToTutorial, enabled = !isRunning) {
                Icon(Icons.Rounded.ChevronLeft, contentDescription = "Back")
            }
            Text(
                text = "1-Photo Test Run",
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.ExtraBold,
                modifier = Modifier.weight(1f),
                textAlign = TextAlign.Center
            )
            TextButton(onClick = onFinish, enabled = !isRunning) {
                Text("Skip", fontWeight = FontWeight.Bold, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }

        Column(
            modifier = Modifier
                .weight(1f)
                .verticalScroll(rememberScrollState()),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(14.dp)
        ) {
            SunnyMascot(
                mood = when {
                    isCompleted -> MascotMood.CELEBRATE
                    isRunning -> MascotMood.UPLOADING
                    else -> MascotMood.HAPPY
                },
                size = 84.dp
            )

            Text(
                text = if (isCompleted) "Test Run Complete!" else "Try It Safely on 1 Photo",
                style = MaterialTheme.typography.headlineSmall,
                fontWeight = FontWeight.ExtraBold,
                textAlign = TextAlign.Center
            )

            Text(
                text = if (isCompleted) {
                    "You just saw the complete PhotoHub safety loop in action."
                } else {
                    "Watch how PhotoHub backs up 1 photo, verifies its SHA-256 checksum, saves a lightweight local preview, and safely moves the original to Trash."
                },
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                textAlign = TextAlign.Center
            )

            if (!settingsState.isSignedIn) {
                Surface(
                    shape = RoundedCornerShape(18.dp),
                    color = MaterialTheme.colorScheme.surface,
                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Column(
                        modifier = Modifier.padding(18.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                        horizontalAlignment = Alignment.CenterHorizontally
                    ) {
                        Icon(Icons.Rounded.CloudQueue, null, tint = PhotoHubOrange, modifier = Modifier.size(32.dp))
                        Text(
                            text = "Sign In First to Run Live Test",
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.Bold
                        )
                        Text(
                            text = "Sign in on the next screen to connect your server. You can replay this 1-Photo Test Run anytime from Settings → How PhotoHub Works.",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            textAlign = TextAlign.Center
                        )
                    }
                }
            } else {
                // Selected photo preview card
                Surface(
                    shape = RoundedCornerShape(18.dp),
                    color = MaterialTheme.colorScheme.surface,
                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp)
                    ) {
                        Box(
                            modifier = Modifier
                                .size(60.dp)
                                .clip(RoundedCornerShape(12.dp))
                                .background(MaterialTheme.colorScheme.surfaceVariant),
                            contentAlignment = Alignment.Center
                        ) {
                            if (selectedThumb != null) {
                                Image(
                                    bitmap = selectedThumb!!.asImageBitmap(),
                                    contentDescription = null,
                                    contentScale = ContentScale.Crop,
                                    modifier = Modifier.fillMaxSize()
                                )
                            } else if (isSearchingPhoto) {
                                CircularProgressIndicator(modifier = Modifier.size(22.dp), strokeWidth = 2.dp)
                            } else {
                                Icon(Icons.Rounded.Photo, null, tint = PhotoHubOrange)
                            }
                        }
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = selectedCandidate?.filename ?: "No photo selected yet",
                                style = MaterialTheme.typography.bodyMedium,
                                fontWeight = FontWeight.Bold,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                            Text(
                                text = selectedCandidate?.let {
                                    if (it.estimatedBytes > 0L) {
                                        Formatter.formatFileSize(context, it.estimatedBytes)
                                    } else {
                                        "Ready for 1-photo test"
                                    }
                                } ?: "Pick 1 photo from your gallery",
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                        }
                        if (!isRunning && !isCompleted) {
                            TextButton(
                                onClick = {
                                    photoPickerLauncher.launch(
                                        PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)
                                    )
                                }
                            ) {
                                Text(if (selectedCandidate == null) "Pick" else "Change", fontWeight = FontWeight.Bold)
                            }
                        }
                    }
                }

                // Live 4-step checklist
                Surface(
                    shape = RoundedCornerShape(18.dp),
                    color = MaterialTheme.colorScheme.surface,
                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Column(
                        modifier = Modifier.padding(16.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp)
                    ) {
                        TestRunStepRow(
                            number = 1,
                            label = "Uploading original",
                            detail = beforeBytes?.let { "Original: ${Formatter.formatFileSize(context, it)}" },
                            status = step1Status
                        )
                        TestRunStepRow(
                            number = 2,
                            label = "Verifying backup integrity",
                            detail = if (step2Status == TestStepStatus.DONE) "Full-quality copy confirmed in Cloud" else null,
                            status = step2Status
                        )
                        val sizeDetail = if (beforeBytes != null && afterBytes != null) {
                            "${Formatter.formatFileSize(context, beforeBytes!!)} → ${Formatter.formatFileSize(context, afterBytes!!)}"
                        } else null
                        TestRunStepRow(
                            number = 3,
                            label = "Saving small copy to Gallery",
                            detail = sizeDetail,
                            status = step3Status
                        )
                        TestRunStepRow(
                            number = 4,
                            label = "Moving original to Trash",
                            detail = trashOutcomeNote,
                            status = step4Status
                        )
                    }
                }

                errorMessage?.let { err ->
                    Text(
                        text = err,
                        style = MaterialTheme.typography.bodySmall,
                        color = PhotoHubRed,
                        textAlign = TextAlign.Center
                    )
                }
            }
        }

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            if (isCompleted) {
                GradientPrimaryButton(
                    text = "View in Server Gallery",
                    icon = Icons.Rounded.Cloud,
                    onClick = onOpenCloudGallery,
                    modifier = Modifier.fillMaxWidth()
                )
                TextButton(
                    onClick = onFinish,
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Text(if (isReplay) "Close Tutorial" else "Done", fontWeight = FontWeight.SemiBold)
                }
            } else if (!settingsState.isSignedIn) {
                GradientPrimaryButton(
                    text = "Continue to Sign In",
                    icon = Icons.Rounded.ChevronRight,
                    onClick = onFinish,
                    modifier = Modifier.fillMaxWidth()
                )
            } else {
                GradientPrimaryButton(
                    text = if (isRunning) "Running Safety Test…" else "Run 1-Photo Test",
                    icon = Icons.Rounded.PlayArrow,
                    enabled = !isRunning && selectedCandidate != null,
                    onClick = {
                        val candidate = selectedCandidate ?: return@GradientPrimaryButton
                        isRunning = true
                        errorMessage = null
                        step1Status = TestStepStatus.ACTIVE
                        step2Status = TestStepStatus.PENDING
                        step3Status = TestStepStatus.PENDING
                        step4Status = TestStepStatus.PENDING
                        scope.launch {
                            try {
                                val cur = settings.current
                                val apiClient = PhotoHubApiClient(context, settings)
                                val result = withContext(Dispatchers.IO) {
                                    PhotoBackupPipeline.backupAndProxyAsset(
                                        context = context,
                                        candidate = candidate,
                                        mediaService = mediaService,
                                        apiClient = apiClient,
                                        tracker = tracker,
                                        format = cur.proxyFormat,
                                        maxPixelSize = cur.proxyMaxPixelSize,
                                        quality = cur.proxyQuality,
                                        uploadMode = cur.uploadMode,
                                        keepLocalProxy = true,
                                        normalizedBaseUrl = cur.normalizedBaseUrl,
                                        cacheScopeKey = cur.apiKeyCacheScope,
                                        videoSemaphore = Semaphore(1),
                                        gallerySaveSemaphore = Semaphore(1),
                                        onStageChange = { stage ->
                                            when (stage) {
                                                is PhotoCompressionState.Hashing,
                                                is PhotoCompressionState.Uploading -> {
                                                    step1Status = TestStepStatus.ACTIVE
                                                }
                                                is PhotoCompressionState.VerifyingChecksum -> {
                                                    step1Status = TestStepStatus.DONE
                                                    step2Status = TestStepStatus.ACTIVE
                                                }
                                                is PhotoCompressionState.CreatingProxy,
                                                is PhotoCompressionState.ReplacingInPhotos -> {
                                                    step1Status = TestStepStatus.DONE
                                                    step2Status = TestStepStatus.DONE
                                                    step3Status = TestStepStatus.ACTIVE
                                                }
                                                else -> Unit
                                            }
                                        }
                                    )
                                }
                                when (result) {
                                    is BackupPipelineResult.BackedUp -> {
                                        val outcome: BackupPipelineOutcome = result.outcome
                                        beforeBytes = outcome.masterBytes
                                        afterBytes = outcome.proxyBytes
                                        step1Status = TestStepStatus.DONE
                                        step2Status = TestStepStatus.DONE
                                        step3Status = TestStepStatus.DONE

                                        if (mode == BackupStorageMode.BACKUP_ONLY) {
                                            step4Status = TestStepStatus.SKIPPED
                                            trashOutcomeNote = "Backup Only mode keeps your original untouched."
                                            settings.markTestRunCompleted()
                                            isRunning = false
                                            isCompleted = true
                                        } else {
                                            step4Status = TestStepStatus.ACTIVE
                                            pendingTrashCandidateId = candidate.id
                                            if (!settings.current.hasSeenTrashPrePrompt) {
                                                showPrePrompt = true
                                            } else {
                                                launchTrashForTestPhoto(candidate.id)
                                            }
                                        }
                                    }
                                    else -> {
                                        step1Status = TestStepStatus.DONE
                                        step2Status = TestStepStatus.DONE
                                        step3Status = TestStepStatus.DONE
                                        step4Status = TestStepStatus.SKIPPED
                                        trashOutcomeNote = "This photo is already backed up & protected."
                                        settings.markTestRunCompleted()
                                        isRunning = false
                                        isCompleted = true
                                    }
                                }
                            } catch (err: Exception) {
                                errorMessage = err.localizedMessage ?: "Test run failed. You can retry or skip."
                                isRunning = false
                            }
                        }
                    },
                    modifier = Modifier.fillMaxWidth()
                )
                TextButton(
                    onClick = onFinish,
                    enabled = !isRunning,
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Text("Skip for Now", color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        }
    }
}

@Composable
private fun TestRunStepRow(
    number: Int,
    label: String,
    detail: String?,
    status: TestStepStatus
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        Box(
            modifier = Modifier
                .size(28.dp)
                .clip(CircleShape)
                .background(
                    when (status) {
                        TestStepStatus.DONE -> PhotoHubMint
                        TestStepStatus.ACTIVE -> PhotoHubOrange
                        TestStepStatus.SKIPPED -> MaterialTheme.colorScheme.surfaceVariant
                        TestStepStatus.PENDING -> MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.6f)
                    }
                ),
            contentAlignment = Alignment.Center
        ) {
            when (status) {
                TestStepStatus.DONE -> Icon(Icons.Rounded.Check, null, tint = Color.White, modifier = Modifier.size(16.dp))
                TestStepStatus.ACTIVE -> CircularProgressIndicator(
                    modifier = Modifier.size(16.dp),
                    strokeWidth = 2.dp,
                    color = Color.White
                )
                TestStepStatus.SKIPPED -> Icon(Icons.Rounded.Remove, null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(16.dp))
                TestStepStatus.PENDING -> Text(
                    "$number",
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.Bold,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }
        }
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = label,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = if (status == TestStepStatus.ACTIVE || status == TestStepStatus.DONE) FontWeight.Bold else FontWeight.Medium
            )
            if (!detail.isNullOrBlank()) {
                Text(
                    text = detail,
                    style = MaterialTheme.typography.labelSmall,
                    color = if (status == TestStepStatus.DONE) PhotoHubMint else MaterialTheme.colorScheme.onSurfaceVariant
                )
            }
        }
    }
}

@Composable
private fun TutorialSlideLayout(
    title: String,
    description: String,
    illustration: @Composable () -> Unit
) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 12.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 200.dp, max = 250.dp),
            contentAlignment = Alignment.Center
        ) {
            illustration()
        }

        Spacer(modifier = Modifier.height(24.dp))

        Text(
            text = title,
            style = MaterialTheme.typography.headlineSmall,
            fontWeight = FontWeight.ExtraBold,
            textAlign = TextAlign.Center
        )

        Spacer(modifier = Modifier.height(10.dp))

        Text(
            text = description,
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center,
            modifier = Modifier.padding(horizontal = 10.dp)
        )
    }
}

@Composable
private fun UploadFlowAnimationCard() {
    var step by remember { mutableIntStateOf(0) }
    LaunchedEffect(Unit) {
        while (true) {
            delay(1150L)
            step = (step + 1) % 6
        }
    }
    val infinite = rememberInfiniteTransition(label = "uploadPulse")
    val haloScale by infinite.animateFloat(
        initialValue = 0.92f,
        targetValue = 1.12f,
        animationSpec = infiniteRepeatable(tween(1500, easing = FastOutSlowInEasing), RepeatMode.Reverse),
        label = "haloScale"
    )

    Surface(
        shape = RoundedCornerShape(28.dp),
        color = MaterialTheme.colorScheme.surface,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        shadowElevation = 4.dp,
        modifier = Modifier.fillMaxSize()
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(16.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.SpaceBetween
        ) {
            // Cloud target at top
            Box(contentAlignment = Alignment.Center) {
                Box(
                    modifier = Modifier
                        .size(86.dp)
                        .scale(haloScale)
                        .clip(CircleShape)
                        .background(PhotoHubOrange.copy(alpha = 0.14f))
                )
                Icon(
                    Icons.Rounded.Cloud,
                    contentDescription = null,
                    tint = PhotoHubOrange,
                    modifier = Modifier.size(56.dp)
                )
                Surface(
                    shape = CircleShape,
                    color = MaterialTheme.colorScheme.surface,
                    modifier = Modifier
                        .align(Alignment.BottomEnd)
                        .offset(x = 2.dp, y = (-4).dp)
                ) {
                    Icon(
                        Icons.Rounded.VerifiedUser,
                        contentDescription = null,
                        tint = PhotoHubMint,
                        modifier = Modifier
                            .padding(3.dp)
                            .size(18.dp)
                    )
                }
            }

            // Rising photo/video cards along glowing transfer beam
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(78.dp),
                contentAlignment = Alignment.Center
            ) {
                Box(
                    modifier = Modifier
                        .width(6.dp)
                        .height(64.dp)
                        .clip(CircleShape)
                        .background(
                            Brush.verticalGradient(
                                listOf(PhotoHubOrange.copy(alpha = 0.50f), PhotoHubAmber.copy(alpha = 0.15f))
                            )
                        )
                )

                val items = listOf(
                    Triple(Icons.Rounded.Photo, PhotoHubOrange, -36f),
                    Triple(Icons.Rounded.Videocam, PhotoHubCoral, 0f),
                    Triple(Icons.Rounded.AutoAwesome, PhotoHubMint, 36f)
                )
                items.forEachIndexed { idx, (icon, tint, xOff) ->
                    val phase = (step + idx) % 3
                    val yTarget = when (phase) {
                        0 -> 22f
                        1 -> 0f
                        else -> -24f
                    }
                    val yAnim by animateFloatAsState(
                        targetValue = yTarget,
                        animationSpec = spring(dampingRatio = 0.74f, stiffness = 240f),
                        label = "cardY$idx"
                    )
                    val alphaAnim by animateFloatAsState(
                        targetValue = if (phase == 1) 1f else 0.45f,
                        animationSpec = tween(320),
                        label = "cardA$idx"
                    )
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = tint,
                        shadowElevation = 4.dp,
                        modifier = Modifier
                            .offset(x = xOff.dp, y = yAnim.dp)
                            .size(30.dp)
                            .alpha(alphaAnim)
                    ) {
                        Box(contentAlignment = Alignment.Center) {
                            Icon(icon, contentDescription = null, tint = Color.White, modifier = Modifier.size(16.dp))
                        }
                    }
                }
            }

            // Bottom phone pill
            Surface(
                shape = CircleShape,
                color = MaterialTheme.colorScheme.primaryContainer
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 7.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Icon(
                        Icons.Rounded.PhoneAndroid,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onPrimaryContainer,
                        modifier = Modifier.size(18.dp)
                    )
                    Text(
                        "SHA-256 Verified Upload",
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.Bold,
                        color = MaterialTheme.colorScheme.onPrimaryContainer
                    )
                }
            }
        }
    }
}

@Composable
private fun OptimizeStorageAnimationCard() {
    var optimized by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        delay(650L)
        while (true) {
            optimized = !optimized
            delay(2300L)
        }
    }

    val boxSize by animateDpAsState(
        targetValue = if (optimized) 58.dp else 78.dp,
        animationSpec = spring(dampingRatio = 0.72f, stiffness = 220f),
        label = "previewSize"
    )
    val barFraction by animateFloatAsState(
        targetValue = if (optimized) 0.14f else 0.92f,
        animationSpec = spring(dampingRatio = 0.78f, stiffness = 170f),
        label = "storageBar"
    )
    val barColor by animateColorAsState(
        targetValue = if (optimized) PhotoHubMint else PhotoHubRed,
        animationSpec = tween(420),
        label = "storageColor"
    )

    Surface(
        shape = RoundedCornerShape(28.dp),
        color = MaterialTheme.colorScheme.surface,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        shadowElevation = 4.dp,
        modifier = Modifier.fillMaxSize()
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(horizontal = 20.dp, vertical = 18.dp),
            verticalArrangement = Arrangement.SpaceEvenly,
            horizontalAlignment = Alignment.CenterHorizontally
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(16.dp)
            ) {
                Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Box(modifier = Modifier.size(82.dp), contentAlignment = Alignment.Center) {
                        Box(
                            modifier = Modifier
                                .size(boxSize)
                                .clip(RoundedCornerShape(16.dp))
                                .background((if (optimized) PhotoHubMint else PhotoHubOrange).copy(alpha = 0.18f)),
                            contentAlignment = Alignment.Center
                        ) {
                            Icon(
                                Icons.Rounded.Photo,
                                contentDescription = null,
                                tint = if (optimized) PhotoHubMint else PhotoHubOrange,
                                modifier = Modifier.size(if (optimized) 26.dp else 36.dp)
                            )
                        }
                    }
                    Text(
                        text = if (optimized) "Preview · 2 MB" else "Original · 48 MB",
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.ExtraBold,
                        color = if (optimized) PhotoHubMint else PhotoHubDeepOrange
                    )
                }

                Icon(
                    Icons.Rounded.ChevronRight,
                    contentDescription = null,
                    tint = PhotoHubOrange,
                    modifier = Modifier.size(28.dp)
                )

                Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Box(modifier = Modifier.size(82.dp), contentAlignment = Alignment.Center) {
                        Box(
                            modifier = Modifier
                                .size(78.dp)
                                .scale(if (optimized) 1.05f else 0.95f)
                                .clip(RoundedCornerShape(16.dp))
                                .background(
                                    Brush.linearGradient(listOf(PhotoHubAmber, PhotoHubOrange, PhotoHubDeepOrange))
                                ),
                            contentAlignment = Alignment.Center
                        ) {
                            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                                Icon(Icons.Rounded.Cloud, contentDescription = null, tint = Color.White, modifier = Modifier.size(28.dp))
                                Text("4K HD", color = Color.White, fontWeight = FontWeight.ExtraBold, fontSize = 10.sp)
                            }
                        }
                    }
                    Text(
                        text = "Safe in Cloud",
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.ExtraBold
                    )
                }
            }

            Column(
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(7.dp)
            ) {
                Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Icon(Icons.Rounded.PhoneAndroid, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(modifier = Modifier.width(6.dp))
                    Text("Phone Storage", style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Bold, modifier = Modifier.weight(1f))
                    Text(
                        text = if (optimized) "12% Used · ~90% Freed!" else "92% Full",
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.ExtraBold,
                        color = barColor
                    )
                }
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(14.dp)
                        .clip(CircleShape)
                        .background(MaterialTheme.colorScheme.primaryContainer)
                ) {
                    Box(
                        modifier = Modifier
                            .fillMaxHeight()
                            .fillMaxWidth(barFraction)
                            .clip(CircleShape)
                            .background(barColor)
                    )
                }
            }
        }
    }
}

@Composable
private fun BackupOnlyAnimationCard() {
    var pulseStep by remember { mutableIntStateOf(0) }
    LaunchedEffect(Unit) {
        while (true) {
            delay(550L)
            pulseStep = (pulseStep + 1) % 3
        }
    }

    Surface(
        shape = RoundedCornerShape(28.dp),
        color = MaterialTheme.colorScheme.surface,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        shadowElevation = 4.dp,
        modifier = Modifier.fillMaxSize()
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(18.dp),
            verticalArrangement = Arrangement.SpaceEvenly,
            horizontalAlignment = Alignment.CenterHorizontally
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(14.dp)
            ) {
                // Untouched Phone Original Vault
                Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Box {
                        Surface(
                            shape = RoundedCornerShape(18.dp),
                            color = PhotoHubMint.copy(alpha = 0.14f),
                            border = BorderStroke(2.dp, PhotoHubMint),
                            modifier = Modifier.size(86.dp)
                        ) {
                            Column(
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.Center
                            ) {
                                Icon(Icons.Rounded.Photo, contentDescription = null, tint = PhotoHubMint, modifier = Modifier.size(30.dp))
                                Text("100%", color = PhotoHubMint, fontWeight = FontWeight.ExtraBold, fontSize = 11.sp)
                            }
                        }
                        Surface(
                            shape = CircleShape,
                            color = PhotoHubMint,
                            modifier = Modifier
                                .align(Alignment.TopEnd)
                                .offset(x = 5.dp, y = (-5).dp)
                                .size(24.dp)
                        ) {
                            Box(contentAlignment = Alignment.Center) {
                                Icon(Icons.Rounded.Lock, contentDescription = null, tint = Color.White, modifier = Modifier.size(13.dp))
                            }
                        }
                    }
                    Text("Phone Original", style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Bold)
                }

                // Shimmering sync dots
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                    repeat(3) { idx ->
                        val active = pulseStep == idx
                        Box(
                            modifier = Modifier
                                .size(if (active) 10.dp else 7.dp)
                                .clip(CircleShape)
                                .background(if (active) PhotoHubOrange else PhotoHubOrange.copy(alpha = 0.25f))
                        )
                    }
                }

                // Cloud Mirror Copy
                Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Box {
                        Box(
                            modifier = Modifier
                                .size(86.dp)
                                .clip(RoundedCornerShape(18.dp))
                                .background(
                                    Brush.linearGradient(listOf(PhotoHubAmber, PhotoHubOrange, PhotoHubDeepOrange))
                                ),
                            contentAlignment = Alignment.Center
                        ) {
                            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                                Icon(Icons.Rounded.Cloud, contentDescription = null, tint = Color.White, modifier = Modifier.size(30.dp))
                                Text("BACKUP", color = Color.White, fontWeight = FontWeight.ExtraBold, fontSize = 9.sp)
                            }
                        }
                        Surface(
                            shape = CircleShape,
                            color = PhotoHubMint,
                            modifier = Modifier
                                .align(Alignment.TopEnd)
                                .offset(x = 5.dp, y = (-5).dp)
                                .size(24.dp)
                                .scale(if (pulseStep == 2) 1.15f else 1f)
                        ) {
                            Box(contentAlignment = Alignment.Center) {
                                Icon(Icons.Rounded.Check, contentDescription = null, tint = Color.White, modifier = Modifier.size(14.dp))
                            }
                        }
                    }
                    Text("Cloud Copy", style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Bold)
                }
            }

            WarmStatChip(
                text = "Zero Deletions · Full Resolution Kept",
                tint = PhotoHubMint,
                icon = Icons.Rounded.VerifiedUser
            )
        }
    }
}

@Composable
private fun ShareAccessAnimationCard(isBackupOnly: Boolean) {
    val infinite = rememberInfiniteTransition(label = "shareRipple")
    val ripple by infinite.animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(tween(2000, easing = FastOutSlowInEasing), RepeatMode.Reverse),
        label = "ripple"
    )

    Surface(
        shape = RoundedCornerShape(28.dp),
        color = MaterialTheme.colorScheme.surface,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
        shadowElevation = 4.dp,
        modifier = Modifier.fillMaxSize()
    ) {
        Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            repeat(2) { idx ->
                val base = 110 + idx * 52
                Surface(
                    shape = CircleShape,
                    color = Color.Transparent,
                    border = BorderStroke(2.dp, PhotoHubOrange.copy(alpha = 0.26f - ripple * 0.20f)),
                    modifier = Modifier
                        .size(base.dp)
                        .scale(0.90f + ripple * 0.26f)
                ) {}
            }

            Surface(
                shape = RoundedCornerShape(20.dp),
                color = MaterialTheme.colorScheme.surface,
                shadowElevation = 6.dp
            ) {
                Column(
                    modifier = Modifier.padding(horizontal = 18.dp, vertical = 12.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(4.dp)
                ) {
                    Icon(
                        Icons.Rounded.IosShare,
                        contentDescription = null,
                        tint = PhotoHubOrange,
                        modifier = Modifier.size(40.dp)
                    )
                    Text("Original HD", style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.ExtraBold)
                }
            }

            Box(
                modifier = Modifier
                    .align(Alignment.TopStart)
                    .padding(16.dp)
                    .offset(y = (ripple * -6f).dp)
            ) {
                WarmStatChip(
                    text = "Share Link",
                    tint = PhotoHubOrange,
                    icon = Icons.Rounded.Link
                )
            }

            Box(
                modifier = Modifier
                    .align(Alignment.TopEnd)
                    .padding(16.dp)
                    .offset(y = (ripple * 6f).dp)
            ) {
                WarmStatChip(
                    text = if (isBackupOnly) "Web & Phone" else "Restore Anytime",
                    tint = PhotoHubMint,
                    icon = if (isBackupOnly) Icons.Rounded.Public else Icons.Rounded.CloudDownload
                )
            }

            Box(
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .padding(bottom = 16.dp)
                    .offset(y = (ripple * -4f).dp)
            ) {
                WarmStatChip(
                    text = "Smart Search",
                    tint = PhotoHubAmber,
                    icon = Icons.Rounded.Search
                )
            }
        }
    }
}

@Composable
private fun ReadyCelebrationSlide(
    mode: BackupStorageMode,
    onChangeMode: () -> Unit
) {
    val isBackupOnly = mode == BackupStorageMode.BACKUP_ONLY

    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(horizontal = 24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center
    ) {
        SunnyMascot(mood = MascotMood.CELEBRATE, size = 126.dp)

        Spacer(modifier = Modifier.height(18.dp))

        Text(
            text = "You're All Set!",
            style = MaterialTheme.typography.headlineSmall,
            fontWeight = FontWeight.ExtraBold,
            textAlign = TextAlign.Center
        )

        Spacer(modifier = Modifier.height(10.dp))

        Text(
            text = if (isBackupOnly) {
                "photoHub will quietly back up your photos & videos while keeping every original untouched on your phone."
            } else {
                "photoHub will verify your cloud backups with SHA-256 and help you reclaim gigabytes on your phone."
            },
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center
        )

        Spacer(modifier = Modifier.height(22.dp))

        Surface(
            shape = RoundedCornerShape(18.dp),
            color = MaterialTheme.colorScheme.surface,
            border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
            modifier = Modifier.fillMaxWidth()
        ) {
            Row(
                modifier = Modifier.padding(14.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                Icon(
                    imageVector = if (isBackupOnly) Icons.Rounded.VerifiedUser else Icons.Rounded.AutoAwesome,
                    contentDescription = null,
                    tint = if (isBackupOnly) PhotoHubMint else PhotoHubOrange,
                    modifier = Modifier.size(24.dp)
                )
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = "Selected Mode",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                    Text(
                        text = mode.title,
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.ExtraBold
                    )
                }
                TextButton(onClick = onChangeMode) {
                    Text("Change", fontWeight = FontWeight.Bold)
                }
            }
        }
    }
}

@Preview(name = "Compact 360dp", widthDp = 360, heightDp = 640, showBackground = true)
@Preview(name = "Standard 411dp", widthDp = 411, heightDp = 891, showBackground = true)
@Preview(name = "Large Font 1.35x", widthDp = 360, heightDp = 640, fontScale = 1.35f, showBackground = true)
@Composable
private fun OnboardingScreenPreview() {
    PhotoHubTheme {
        OnboardingScreen(
            initialMode = BackupStorageMode.OPTIMIZE_STORAGE,
            isReplay = false,
            onComplete = {}
        )
    }
}
