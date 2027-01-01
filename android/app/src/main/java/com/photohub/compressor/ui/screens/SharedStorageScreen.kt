package com.photohub.compressor.ui.screens

import android.content.Intent
import android.net.Uri
import android.text.format.Formatter
import androidx.compose.animation.core.*
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.photohub.compressor.data.*
import com.photohub.compressor.network.PhotoHubApiClient
import com.photohub.compressor.ui.components.GradientPrimaryButton
import com.photohub.compressor.ui.components.MascotMood
import com.photohub.compressor.ui.components.PlainLanguageErrorMapper
import com.photohub.compressor.ui.components.SunnyMascot
import com.photohub.compressor.ui.components.TechnicalDetailsSection
import com.photohub.compressor.ui.theme.*
import kotlinx.coroutines.launch
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.sin

// Match Android Formatter.formatFileSize() and backend gbToBytes() (SI base-10: 1 GB = 1,000,000,000 B)
private const val BYTES_PER_GB = 1_000_000_000L
private val PoolSelfTerracotta = Color(0xFFD96B27)
private val PoolOthersSlateBlue = Color(0xFF4A7C9B)
private val PoolFreeWarmSand = Color(0xFFEFE6DC)

private fun formatStorageSize(context: android.content.Context, bytes: Long): String =
    Formatter.formatFileSize(context, bytes.coerceAtLeast(0L))

private fun parseCapGbInputToBytes(raw: String): Long? {
    val value = raw.trim().toDoubleOrNull() ?: return null
    if (!value.isFinite() || value <= 0.0) return null
    return (value * BYTES_PER_GB.toDouble()).toLong().coerceAtLeast(1L)
}

internal fun extractInviteTokenFromInput(raw: String): String {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return ""
    if (trimmed.contains("token=", ignoreCase = true)) {
        runCatching {
            val uri = Uri.parse(trimmed)
            uri.getQueryParameter("token")?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
        }
    }
    return trimmed
}

/**
 * Settings -> Shared Storage screen (Owner & Friend views) presented in a full-height sheet.
 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun SharedStorageSheet(
    settings: AppSettings,
    onDismiss: () -> Unit,
    onJoinedUpgrade: (oldQuotaBytes: Long, newQuotaBytes: Long, usedBytes: Long, ownerName: String) -> Unit
) {
    val context = LocalContext.current
    val clipboardManager = LocalClipboardManager.current
    val scope = rememberCoroutineScope()
    val apiClient = remember { PhotoHubApiClient(context, settings) }

    var pool by remember { mutableStateOf<StoragePoolInfo?>(null) }
    var staticShareUrl by remember { mutableStateOf<String?>(null) }
    var showResetLinkConfirm by remember { mutableStateOf(false) }
    var isLoading by remember { mutableStateOf(true) }
    var isBusy by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    var infoMessage by remember { mutableStateOf<String?>(null) }

    // Owner invite cap dialog state
    var showInviteCapDialog by remember { mutableStateOf(false) }
    var selectedCapPresetGb by remember { mutableStateOf<Int?>(null) } // null = Unlimited, -1 = Custom
    var customCapGbInput by remember { mutableStateOf("") }

    // Member edit / remove / leave dialogs
    var editCapMember by remember { mutableStateOf<StoragePoolMember?>(null) }
    var editCapInputGb by remember { mutableStateOf("") }
    var removeConfirmMember by remember { mutableStateOf<StoragePoolMember?>(null) }
    var showLeaveConfirm by remember { mutableStateOf(false) }

    // Manual join dialog
    var showManualJoinDialog by remember { mutableStateOf(false) }
    var manualInviteInput by remember { mutableStateOf("") }

    fun refreshPool() {
        scope.launch {
            isLoading = true
            errorMessage = null
            try {
                val loaded = apiClient.getStoragePool()
                pool = loaded
                if (!loaded.isMember) {
                    val existingUrl = loaded.resolvedStaticShareUrl
                    if (existingUrl != null) {
                        staticShareUrl = existingUrl
                    } else {
                        runCatching { apiClient.getOrCreateStoragePoolInvite() }.getOrNull()?.let { inv ->
                            staticShareUrl = inv.shareUrl
                        }
                    }
                }
            } catch (err: Exception) {
                // Fallback to live /api/whoami quota if no pool exists yet
                val me = runCatching { apiClient.whoami() }.getOrNull()
                val st = me?.storage
                if (st != null && (st.effectiveLimitBytes ?: 0L) > 0L) {
                    val totalQuota = st.effectiveLimitBytes ?: 0L
                    val used = st.usedBytes.coerceAtLeast(0L)
                    val free = (totalQuota - used).coerceAtLeast(0L)
                    pool = StoragePoolInfo(
                        role = "owner",
                        ownerId = me.email ?: me.userFolder ?: "owner",
                        ownerName = me.name ?: me.email ?: "You",
                        ownerEmail = me.email ?: "",
                        totalQuotaBytes = totalQuota,
                        selfUsedBytes = used,
                        othersUsedBytes = 0L,
                        poolUsedBytes = used,
                        poolFreeBytes = free,
                        maxAllocatableCapBytes = free,
                        personalCapBytes = null,
                        members = emptyList()
                    )
                } else {
                    errorMessage = err.localizedMessage ?: "Could not load shared storage pool."
                }
            } finally {
                isLoading = false
            }
        }
    }

    LaunchedEffect(Unit) { refreshPool() }

    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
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
                verticalArrangement = Arrangement.spacedBy(14.dp)
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    Icon(Icons.Rounded.Groups, null, tint = PhotoHubOrange, modifier = Modifier.size(24.dp))
                    Text(
                        text = "Shared Storage",
                        style = MaterialTheme.typography.titleLarge,
                        fontWeight = FontWeight.ExtraBold,
                        modifier = Modifier.weight(1f),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                    IconButton(onClick = { refreshPool() }, enabled = !isLoading && !isBusy) {
                        Icon(Icons.Rounded.Refresh, contentDescription = "Refresh")
                    }
                }

                // Privacy reassurance banner
                Surface(
                    shape = RoundedCornerShape(14.dp),
                    color = PhotoHubMint.copy(alpha = 0.13f),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Row(
                        modifier = Modifier.padding(12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp)
                    ) {
                        Icon(Icons.Rounded.Lock, null, tint = PhotoHubMint, modifier = Modifier.size(18.dp))
                        Text(
                            text = "Only storage space is shared. Everyone's photos and videos stay 100% private.",
                            style = MaterialTheme.typography.bodySmall,
                            fontWeight = FontWeight.SemiBold,
                            color = PhotoHubMint
                        )
                    }
                }

                errorMessage?.let { err ->
                    val mapped = PlainLanguageErrorMapper.format(err)
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = PhotoHubRed.copy(alpha = 0.12f),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Column(
                            modifier = Modifier.padding(12.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp)
                        ) {
                            Text(
                                text = mapped.title,
                                style = MaterialTheme.typography.bodySmall,
                                fontWeight = FontWeight.SemiBold,
                                color = PhotoHubRed
                            )
                            mapped.helper?.let { helper ->
                                Text(
                                    text = helper,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant
                                )
                            }
                            TechnicalDetailsSection(details = mapped.technicalDetails)
                        }
                    }
                }

                infoMessage?.let { msg ->
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = PhotoHubOrange.copy(alpha = 0.12f),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Text(
                            text = msg,
                            style = MaterialTheme.typography.bodySmall,
                            color = PhotoHubOrange,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.padding(12.dp)
                        )
                    }
                }

                if (isLoading && pool == null) {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 32.dp),
                        contentAlignment = Alignment.Center
                    ) {
                        CircularProgressIndicator(color = PhotoHubOrange)
                    }
                } else {
                    val activePool = pool
                    if (activePool != null) {
                        // Combined multi-color segmented storage card
                        Surface(
                            shape = RoundedCornerShape(18.dp),
                            color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f),
                            border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Column(
                                modifier = Modifier.padding(16.dp),
                                verticalArrangement = Arrangement.spacedBy(10.dp)
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween
                                ) {
                                    Text(
                                        text = if (activePool.isMember) "Shared Storage Pool" else "Your Storage Pool",
                                        style = MaterialTheme.typography.titleSmall,
                                        fontWeight = FontWeight.ExtraBold,
                                        modifier = Modifier.weight(1f),
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                    Text(
                                        text = "${formatStorageSize(context, activePool.poolUsedBytes)} / ${formatStorageSize(context, activePool.totalQuotaBytes)}",
                                        style = MaterialTheme.typography.labelMedium,
                                        fontWeight = FontWeight.Bold,
                                        color = PoolSelfTerracotta,
                                        maxLines = 1,
                                        softWrap = false
                                    )
                                }

                                SegmentedPoolStorageBar(
                                    selfUsedBytes = activePool.selfUsedBytes,
                                    othersUsedBytes = activePool.othersUsedBytes,
                                    poolFreeBytes = activePool.poolFreeBytes,
                                    totalQuotaBytes = activePool.totalQuotaBytes
                                )

                                FlowRow(
                                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                                    verticalArrangement = Arrangement.spacedBy(6.dp)
                                ) {
                                    PoolLegendChip(
                                        color = PoolSelfTerracotta,
                                        label = "You · ${formatStorageSize(context, activePool.selfUsedBytes)}"
                                    )
                                    PoolLegendChip(
                                        color = PoolOthersSlateBlue,
                                        label = "Other members · ${formatStorageSize(context, activePool.othersUsedBytes)}"
                                    )
                                    PoolLegendChip(
                                        color = PoolFreeWarmSand,
                                        label = "Free · ${formatStorageSize(context, activePool.poolFreeBytes)}",
                                        hasBorder = true
                                    )
                                    activePool.personalCapBytes?.let { cap ->
                                        PoolLegendChip(
                                            color = PhotoHubMint,
                                            label = "Your cap · ${formatStorageSize(context, cap)}"
                                        )
                                    }
                                }
                            }
                        }

                        if (!activePool.isMember) {
                            // OWNER VIEW: persistent static invite link with 1-tap Copy Link + secondary Reset Link
                            val resolvedUrl = staticShareUrl ?: activePool.resolvedStaticShareUrl
                            Surface(
                                shape = RoundedCornerShape(16.dp),
                                color = PhotoHubOrange.copy(alpha = 0.08f),
                                border = BorderStroke(1.dp, PhotoHubOrange.copy(alpha = 0.28f)),
                                modifier = Modifier.fillMaxWidth()
                            ) {
                                Column(
                                    modifier = Modifier.padding(14.dp),
                                    verticalArrangement = Arrangement.spacedBy(10.dp)
                                ) {
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.SpaceBetween
                                    ) {
                                        Column(modifier = Modifier.weight(1f)) {
                                            Text(
                                                text = "Invite Link",
                                                style = MaterialTheme.typography.titleSmall,
                                                fontWeight = FontWeight.ExtraBold
                                            )
                                            Text(
                                                text = "Same link works anytime until you replace it",
                                                style = MaterialTheme.typography.labelSmall,
                                                color = MaterialTheme.colorScheme.onSurfaceVariant
                                            )
                                        }
                                        TextButton(
                                            onClick = { showResetLinkConfirm = true },
                                            enabled = !isBusy
                                        ) {
                                            Text("Replace Link", color = PhotoHubRed, fontWeight = FontWeight.SemiBold)
                                        }
                                    }

                                    if (resolvedUrl != null) {
                                        Surface(
                                            shape = RoundedCornerShape(10.dp),
                                            color = MaterialTheme.colorScheme.surface,
                                            border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                                            modifier = Modifier.fillMaxWidth()
                                        ) {
                                            Text(
                                                text = resolvedUrl,
                                                style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                                                maxLines = 2,
                                                overflow = TextOverflow.Ellipsis,
                                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp)
                                            )
                                        }
                                        Row(
                                            modifier = Modifier.fillMaxWidth(),
                                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                                        ) {
                                            GradientPrimaryButton(
                                                text = "Copy Link",
                                                icon = Icons.Rounded.ContentCopy,
                                                enabled = !isBusy,
                                                onClick = {
                                                    clipboardManager.setText(AnnotatedString(resolvedUrl))
                                                    infoMessage = "Link copied"
                                                },
                                                modifier = Modifier.weight(1f)
                                            )
                                            OutlinedButton(
                                                onClick = {
                                                    val sendIntent = Intent(Intent.ACTION_SEND).apply {
                                                        type = "text/plain"
                                                        putExtra(Intent.EXTRA_SUBJECT, "Join my photoHub Shared Storage")
                                                        putExtra(
                                                            Intent.EXTRA_TEXT,
                                                            "Join my photoHub shared storage pool (your photos stay 100% private):\n$resolvedUrl"
                                                        )
                                                    }
                                                    context.startActivity(Intent.createChooser(sendIntent, "Share Storage Invite"))
                                                },
                                                enabled = !isBusy,
                                                modifier = Modifier.heightIn(min = 48.dp),
                                                shape = CircleShape
                                            ) {
                                                Icon(Icons.Rounded.Share, contentDescription = "Share Link", modifier = Modifier.size(18.dp))
                                            }
                                        }
                                    } else {
                                        OutlinedButton(
                                            onClick = {
                                                isBusy = true
                                                errorMessage = null
                                                scope.launch {
                                                    try {
                                                        val inv = apiClient.getOrCreateStoragePoolInvite()
                                                        staticShareUrl = inv.shareUrl
                                                    } catch (err: Exception) {
                                                        errorMessage = err.localizedMessage ?: "Could not load invite link."
                                                    } finally {
                                                        isBusy = false
                                                    }
                                                }
                                            },
                                            enabled = !isBusy,
                                            modifier = Modifier.fillMaxWidth(),
                                            shape = CircleShape
                                        ) {
                                            Icon(Icons.Rounded.Link, null, modifier = Modifier.size(18.dp))
                                            Spacer(modifier = Modifier.width(8.dp))
                                            Text("Load Static Invite Link", fontWeight = FontWeight.SemiBold)
                                        }
                                    }
                                }
                            }

                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                OutlinedButton(
                                    onClick = {
                                        selectedCapPresetGb = null
                                        customCapGbInput = ""
                                        showInviteCapDialog = true
                                    },
                                    enabled = !isBusy,
                                    modifier = Modifier
                                        .weight(1f)
                                        .heightIn(min = 46.dp),
                                    shape = CircleShape
                                ) {
                                    Icon(Icons.Rounded.Tune, null, modifier = Modifier.size(18.dp))
                                    Spacer(modifier = Modifier.width(6.dp))
                                    Text("Custom Cap", fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                }

                                OutlinedButton(
                                    onClick = {
                                        manualInviteInput = ""
                                        showManualJoinDialog = true
                                    },
                                    enabled = !isBusy,
                                    modifier = Modifier
                                        .weight(1f)
                                        .heightIn(min = 46.dp),
                                    shape = CircleShape
                                ) {
                                    Icon(Icons.Rounded.Link, null, modifier = Modifier.size(18.dp))
                                    Spacer(modifier = Modifier.width(6.dp))
                                    Text("Join Pool", fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                }
                            }

                            Text(
                                text = "Pool Members (${activePool.members.size})",
                                style = MaterialTheme.typography.titleSmall,
                                fontWeight = FontWeight.ExtraBold
                            )

                            if (activePool.members.isEmpty()) {
                                Text(
                                    text = "No friends joined yet. Tap Invite Friend to share a private storage link.",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant
                                )
                            } else {
                                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                    activePool.members.forEach { member ->
                                        val initial = member.displayName.trim().firstOrNull()?.uppercaseChar()?.toString() ?: "M"
                                        Surface(
                                            shape = RoundedCornerShape(14.dp),
                                            color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.4f),
                                            modifier = Modifier.fillMaxWidth()
                                        ) {
                                            Row(
                                                modifier = Modifier
                                                    .fillMaxWidth()
                                                    .padding(horizontal = 12.dp, vertical = 10.dp),
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(10.dp)
                                            ) {
                                                Box(
                                                    modifier = Modifier
                                                        .size(38.dp)
                                                        .clip(CircleShape)
                                                        .background(PoolOthersSlateBlue.copy(alpha = 0.18f)),
                                                    contentAlignment = Alignment.Center
                                                ) {
                                                    Text(
                                                        text = initial,
                                                        style = MaterialTheme.typography.titleSmall,
                                                        fontWeight = FontWeight.ExtraBold,
                                                        color = PoolOthersSlateBlue
                                                    )
                                                }
                                                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                                    Text(
                                                        text = member.displayName,
                                                        style = MaterialTheme.typography.bodyMedium,
                                                        fontWeight = FontWeight.Bold,
                                                        maxLines = 1,
                                                        overflow = TextOverflow.Ellipsis
                                                    )
                                                    if (member.email.isNotBlank()) {
                                                        Text(
                                                            text = member.email,
                                                            style = MaterialTheme.typography.labelSmall,
                                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                                            maxLines = 1,
                                                            overflow = TextOverflow.Ellipsis
                                                        )
                                                    }
                                                    Row(
                                                        verticalAlignment = Alignment.CenterVertically,
                                                        horizontalArrangement = Arrangement.spacedBy(6.dp)
                                                    ) {
                                                        Text(
                                                            text = "${formatStorageSize(context, member.usedBytes)} used",
                                                            style = MaterialTheme.typography.labelSmall,
                                                            color = PoolOthersSlateBlue,
                                                            fontWeight = FontWeight.SemiBold,
                                                            maxLines = 1,
                                                            softWrap = false
                                                        )
                                                        member.personalCapBytes?.let { cap ->
                                                            Surface(
                                                                shape = CircleShape,
                                                                color = PhotoHubOrange.copy(alpha = 0.14f)
                                                            ) {
                                                                Text(
                                                                    text = "Cap ${formatStorageSize(context, cap)}",
                                                                    style = MaterialTheme.typography.labelSmall,
                                                                    color = PhotoHubOrange,
                                                                    fontWeight = FontWeight.Bold,
                                                                    maxLines = 1,
                                                                    softWrap = false,
                                                                    modifier = Modifier.padding(horizontal = 6.dp, vertical = 1.dp)
                                                                )
                                                            }
                                                        }
                                                    }
                                                }
                                                TextButton(
                                                    onClick = {
                                                        editCapMember = member
                                                        editCapInputGb = member.personalCapBytes?.let {
                                                            String.format(java.util.Locale.US, "%.1f", it.toDouble() / BYTES_PER_GB.toDouble())
                                                                .removeSuffix(".0")
                                                        } ?: ""
                                                    },
                                                    modifier = Modifier.widthIn(min = 0.dp),
                                                    contentPadding = PaddingValues(horizontal = 6.dp, vertical = 4.dp)
                                                ) {
                                                    Text("Edit Cap", maxLines = 1, softWrap = false)
                                                }
                                                TextButton(
                                                    onClick = { removeConfirmMember = member },
                                                    modifier = Modifier.widthIn(min = 0.dp),
                                                    contentPadding = PaddingValues(horizontal = 6.dp, vertical = 4.dp)
                                                ) {
                                                    Text("Remove", color = PhotoHubRed, maxLines = 1, softWrap = false)
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        } else {
                            // FRIEND / MEMBER VIEW (zero other users' names/emails exposed)
                            Button(
                                onClick = { showLeaveConfirm = true },
                                enabled = !isBusy,
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = PhotoHubRed.copy(alpha = 0.14f),
                                    contentColor = PhotoHubRed
                                ),
                                shape = CircleShape,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = 48.dp)
                            ) {
                                Icon(Icons.Rounded.Logout, null, modifier = Modifier.size(18.dp))
                                Spacer(modifier = Modifier.width(8.dp))
                                Text("Leave Pool", fontWeight = FontWeight.Bold, maxLines = 1, softWrap = false)
                            }
                        }
                    }
                }
            }
        }
    }

    // Invite Friend cap picker dialog with live free-space validation
    if (showInviteCapDialog) {
        val maxShareableBytes = pool?.poolFreeBytes ?: 0L
        val maxShareableStr = formatStorageSize(context, maxShareableBytes)
        val parsedCustomCap = if (selectedCapPresetGb == -1) parseCapGbInputToBytes(customCapGbInput) else null
        val candidateCapBytes = when (selectedCapPresetGb) {
            null -> null
            -1 -> parsedCustomCap
            else -> selectedCapPresetGb!!.toLong() * BYTES_PER_GB
        }
        val inviteCapError: String? = when {
            selectedCapPresetGb == null -> null
            selectedCapPresetGb == -1 && customCapGbInput.isBlank() -> "Enter a cap in GB or choose Unlimited"
            candidateCapBytes == null || candidateCapBytes <= 0L -> "Cap must be greater than 0 GB"
            candidateCapBytes > maxShareableBytes -> "Cannot exceed your available free space ($maxShareableStr)"
            else -> null
        }

        AlertDialog(
            onDismissRequest = { if (!isBusy) showInviteCapDialog = false },
            title = { Text("Invite Friend to Storage Pool", fontWeight = FontWeight.ExtraBold) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(
                        text = "Choose Unlimited (Shared Pool) or set a per-friend storage cap:",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        listOf(null to "Unlimited", 20 to "20 GB", 50 to "50 GB", -1 to "Custom").forEach { (preset, label) ->
                            FilterChip(
                                selected = selectedCapPresetGb == preset,
                                onClick = { selectedCapPresetGb = preset },
                                label = { Text(label, maxLines = 1, softWrap = false) }
                            )
                        }
                    }
                    if (selectedCapPresetGb == -1) {
                        OutlinedTextField(
                            value = customCapGbInput,
                            onValueChange = { customCapGbInput = it.filter { c -> c.isDigit() || c == '.' } },
                            label = { Text("Custom Cap (GB)") },
                            isError = inviteCapError != null,
                            singleLine = true,
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal),
                            modifier = Modifier.fillMaxWidth()
                        )
                    }
                    Text(
                        text = "Available to share: up to $maxShareableStr",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                    inviteCapError?.let { err ->
                        Text(
                            text = err,
                            style = MaterialTheme.typography.labelSmall,
                            color = PhotoHubRed,
                            fontWeight = FontWeight.SemiBold
                        )
                    }
                }
            },
            confirmButton = {
                Button(
                    enabled = !isBusy && inviteCapError == null,
                    colors = ButtonDefaults.buttonColors(containerColor = PhotoHubOrange),
                    onClick = {
                        isBusy = true
                        errorMessage = null
                        scope.launch {
                            try {
                                val invite = apiClient.createStoragePoolInvite(personalCapBytes = candidateCapBytes)
                                val shareUrl = invite.shareUrl.ifBlank {
                                    StoragePoolInvite.buildStaticShareUrl(
                                        settings.current.normalizedBaseUrl ?: "https://page.mingchun.us.ci",
                                        invite.token
                                    )
                                }
                                staticShareUrl = shareUrl
                                clipboardManager.setText(AnnotatedString(shareUrl))
                                showInviteCapDialog = false
                                infoMessage = "Link copied"
                                refreshPool()
                            } catch (err: Exception) {
                                errorMessage = err.localizedMessage ?: "Could not create invite."
                            } finally {
                                isBusy = false
                            }
                        }
                    }
                ) {
                    Text(if (isBusy) "Creating…" else "Create Invite", fontWeight = FontWeight.Bold)
                }
            },
            dismissButton = {
                TextButton(onClick = { showInviteCapDialog = false }, enabled = !isBusy) {
                    Text("Cancel")
                }
            }
        )
    }

    // Reset Static Invite Link confirmation dialog
    if (showResetLinkConfirm) {
        AlertDialog(
            onDismissRequest = { if (!isBusy) showResetLinkConfirm = false },
            title = { Text("Reset Static Invite Link?", fontWeight = FontWeight.ExtraBold) },
            text = {
                Text(
                    "Makes a new link and turns off the old one for anyone who hasn't joined yet. Current members stay in your pool."
                )
            },
            confirmButton = {
                Button(
                    enabled = !isBusy,
                    colors = ButtonDefaults.buttonColors(containerColor = PhotoHubRed),
                    onClick = {
                        isBusy = true
                        errorMessage = null
                        scope.launch {
                            try {
                                val (newInvite, updatedPool) = apiClient.rotateStoragePoolInvite()
                                staticShareUrl = newInvite.shareUrl
                                if (updatedPool != null) pool = updatedPool
                                showResetLinkConfirm = false
                                infoMessage = "Static link reset. Old link revoked."
                            } catch (err: Exception) {
                                errorMessage = err.localizedMessage ?: "Could not reset invite link."
                            } finally {
                                isBusy = false
                            }
                        }
                    }
                ) {
                    Text(if (isBusy) "Replacing…" else "Replace Link", fontWeight = FontWeight.Bold)
                }
            },
            dismissButton = {
                TextButton(onClick = { showResetLinkConfirm = false }, enabled = !isBusy) {
                    Text("Cancel")
                }
            }
        )
    }

    // Edit member cap dialog with live validation against (poolFreeBytes + member.usedBytes)
    editCapMember?.let { member ->
        val maxMemberCapBytes = (pool?.poolFreeBytes ?: 0L) + member.usedBytes
        val maxMemberCapStr = formatStorageSize(context, maxMemberCapBytes)
        val trimmedInput = editCapInputGb.trim()
        val parsedBytes = if (trimmedInput.isEmpty()) null else parseCapGbInputToBytes(trimmedInput)
        val editCapError: String? = when {
            trimmedInput.isEmpty() -> null // Unlimited
            parsedBytes == null || parsedBytes <= 0L -> "Cap must be greater than 0 GB"
            parsedBytes > maxMemberCapBytes -> "Cannot exceed your available free space ($maxMemberCapStr)"
            else -> null
        }

        AlertDialog(
            onDismissRequest = { if (!isBusy) editCapMember = null },
            title = { Text("Edit Cap for ${member.displayName}", fontWeight = FontWeight.ExtraBold) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = "Enter a custom cap in GB, or leave blank for Unlimited (Shared Pool).",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                    OutlinedTextField(
                        value = editCapInputGb,
                        onValueChange = { editCapInputGb = it.filter { c -> c.isDigit() || c == '.' } },
                        label = { Text("Cap (GB, blank = Unlimited)") },
                        isError = editCapError != null,
                        singleLine = true,
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal),
                        modifier = Modifier.fillMaxWidth()
                    )
                    Text(
                        text = "Available to share: up to $maxMemberCapStr",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                    editCapError?.let { err ->
                        Text(
                            text = err,
                            style = MaterialTheme.typography.labelSmall,
                            color = PhotoHubRed,
                            fontWeight = FontWeight.SemiBold
                        )
                    }
                }
            },
            confirmButton = {
                Button(
                    enabled = !isBusy && editCapError == null,
                    colors = ButtonDefaults.buttonColors(containerColor = PhotoHubOrange),
                    onClick = {
                        isBusy = true
                        scope.launch {
                            try {
                                pool = apiClient.updateMemberCap(member.userId, parsedBytes)
                                editCapMember = null
                                infoMessage = "Updated cap for ${member.displayName}."
                            } catch (err: Exception) {
                                errorMessage = err.localizedMessage ?: "Failed to update cap."
                            } finally {
                                isBusy = false
                            }
                        }
                    }
                ) {
                    Text("Save", fontWeight = FontWeight.Bold)
                }
            },
            dismissButton = {
                TextButton(onClick = { editCapMember = null }, enabled = !isBusy) { Text("Cancel") }
            }
        )
    }

    // Remove member confirmation
    removeConfirmMember?.let { member ->
        AlertDialog(
            onDismissRequest = { if (!isBusy) removeConfirmMember = null },
            title = { Text("Remove ${member.name}?", fontWeight = FontWeight.ExtraBold) },
            text = {
                Text("Their photos and videos will NOT be deleted — they will simply return to their own account quota.")
            },
            confirmButton = {
                Button(
                    enabled = !isBusy,
                    colors = ButtonDefaults.buttonColors(containerColor = PhotoHubRed),
                    onClick = {
                        isBusy = true
                        scope.launch {
                            try {
                                pool = apiClient.removeMember(member.userId)
                                removeConfirmMember = null
                                infoMessage = "Removed ${member.name} from shared storage."
                            } catch (err: Exception) {
                                errorMessage = err.localizedMessage ?: "Could not remove member."
                            } finally {
                                isBusy = false
                            }
                        }
                    }
                ) {
                    Text("Remove", fontWeight = FontWeight.Bold)
                }
            },
            dismissButton = {
                TextButton(onClick = { removeConfirmMember = null }, enabled = !isBusy) { Text("Cancel") }
            }
        )
    }

    // Leave pool confirmation
    if (showLeaveConfirm) {
        AlertDialog(
            onDismissRequest = { if (!isBusy) showLeaveConfirm = false },
            title = { Text("Leave Shared Storage Pool?", fontWeight = FontWeight.ExtraBold) },
            text = {
                Text("Your photos will stay 100% private and untouched. Your account will revert to your personal storage quota.")
            },
            confirmButton = {
                Button(
                    enabled = !isBusy,
                    colors = ButtonDefaults.buttonColors(containerColor = PhotoHubRed),
                    onClick = {
                        isBusy = true
                        scope.launch {
                            try {
                                pool = apiClient.leaveStoragePool()
                                showLeaveConfirm = false
                                infoMessage = "You have left the shared storage pool."
                            } catch (err: Exception) {
                                errorMessage = err.localizedMessage ?: "Could not leave pool."
                            } finally {
                                isBusy = false
                            }
                        }
                    }
                ) {
                    Text("Leave Pool", fontWeight = FontWeight.Bold)
                }
            },
            dismissButton = {
                TextButton(onClick = { showLeaveConfirm = false }, enabled = !isBusy) { Text("Cancel") }
            }
        )
    }

    // Manual join link / token dialog
    if (showManualJoinDialog) {
        AlertDialog(
            onDismissRequest = { if (!isBusy) showManualJoinDialog = false },
            title = { Text("Join Shared Storage Pool", fontWeight = FontWeight.ExtraBold) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = "Paste an invite link or token from your friend:",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                    OutlinedTextField(
                        value = manualInviteInput,
                        onValueChange = { manualInviteInput = it },
                        placeholder = { Text("https://page.mingchun.us.ci/join-storage?token=…") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth()
                    )
                }
            },
            confirmButton = {
                Button(
                    enabled = !isBusy && manualInviteInput.isNotBlank(),
                    colors = ButtonDefaults.buttonColors(containerColor = PhotoHubOrange),
                    onClick = {
                        val token = extractInviteTokenFromInput(manualInviteInput)
                        val fallbackOldQuota = settings.current.serverStorage?.effectiveLimitBytes ?: 0L
                        val currentUsed = settings.current.serverStorage?.usedBytes ?: 0L
                        isBusy = true
                        errorMessage = null
                        scope.launch {
                            try {
                                val res = apiClient.joinStoragePool(token)
                                showManualJoinDialog = false
                                onDismiss()
                                onJoinedUpgrade(
                                    res.oldQuotaBytes.takeIf { it > 0L } ?: fallbackOldQuota,
                                    res.newQuotaBytes,
                                    currentUsed,
                                    res.ownerName
                                )
                            } catch (err: Exception) {
                                errorMessage = err.localizedMessage ?: "Invalid or expired invite."
                            } finally {
                                isBusy = false
                            }
                        }
                    }
                ) {
                    Text(if (isBusy) "Joining…" else "Accept & Join", fontWeight = FontWeight.Bold)
                }
            },
            dismissButton = {
                TextButton(onClick = { showManualJoinDialog = false }, enabled = !isBusy) { Text("Cancel") }
            }
        )
    }
}

/**
 * Deep-link Join Storage Pool sheet opened automatically when tapping an App Link or custom scheme link.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun JoinStoragePoolSheet(
    token: String,
    settings: AppSettings,
    onDismiss: () -> Unit,
    onJoinedUpgrade: (oldQuotaBytes: Long, newQuotaBytes: Long, usedBytes: Long, ownerName: String) -> Unit
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val apiClient = remember { PhotoHubApiClient(context, settings) }
    var isJoining by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }

    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    ModalBottomSheet(
        onDismissRequest = { if (!isJoining) onDismiss() },
        sheetState = sheetState,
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
                    .navigationBarsPadding()
                    .padding(horizontal = 22.dp)
                    .padding(bottom = 24.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(14.dp)
            ) {
                SunnyMascot(mood = MascotMood.CELEBRATE, size = 84.dp)

                Text(
                    text = "Join Shared Storage Pool",
                    style = MaterialTheme.typography.headlineSmall,
                    fontWeight = FontWeight.ExtraBold,
                    textAlign = TextAlign.Center
                )

                Text(
                    text = "You've been invited to share cloud backup capacity. Accept below to upgrade your storage quota instantly.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    textAlign = TextAlign.Center
                )

                Surface(
                    shape = RoundedCornerShape(14.dp),
                    color = PhotoHubMint.copy(alpha = 0.13f),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Row(
                        modifier = Modifier.padding(12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp)
                    ) {
                        Icon(Icons.Rounded.Lock, null, tint = PhotoHubMint, modifier = Modifier.size(18.dp))
                        Text(
                            text = "Only storage space is shared. Everyone's photos and videos stay 100% private.",
                            style = MaterialTheme.typography.bodySmall,
                            fontWeight = FontWeight.SemiBold,
                            color = PhotoHubMint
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

                Button(
                    onClick = {
                        isJoining = true
                        errorMessage = null
                        val fallbackOldQuota = settings.current.serverStorage?.effectiveLimitBytes ?: 0L
                        val currentUsed = settings.current.serverStorage?.usedBytes ?: 0L
                        scope.launch {
                            try {
                                val res = apiClient.joinStoragePool(token)
                                onJoinedUpgrade(
                                    res.oldQuotaBytes.takeIf { it > 0L } ?: fallbackOldQuota,
                                    res.newQuotaBytes,
                                    currentUsed,
                                    res.ownerName
                                )
                            } catch (err: Exception) {
                                errorMessage = err.localizedMessage ?: "Could not join storage pool."
                                isJoining = false
                            }
                        }
                    },
                    enabled = !isJoining,
                    shape = RoundedCornerShape(14.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = PhotoHubOrange),
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 52.dp)
                ) {
                    if (isJoining) {
                        CircularProgressIndicator(modifier = Modifier.size(18.dp), color = Color.White, strokeWidth = 2.dp)
                        Spacer(modifier = Modifier.width(8.dp))
                    }
                    Text(
                        text = if (isJoining) "Joining Pool…" else "Accept & Join Pool",
                        fontWeight = FontWeight.Bold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }

                TextButton(
                    onClick = onDismiss,
                    enabled = !isJoining,
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Text("Not Now", color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        }
    }
}

private data class CelebrationParticle(
    val angleRad: Float,
    val speedFactor: Float,
    val radiusDp: Float,
    val color: Color
)

/**
 * Part 4: Animated Storage Quota Upgrade Celebration overlay (Jetpack Compose).
 */
@Composable
fun StorageUpgradedCelebrationOverlay(
    ownerName: String,
    oldQuotaBytes: Long,
    newQuotaBytes: Long,
    usedBytes: Long,
    onDone: () -> Unit
) {
    val haptic = LocalHapticFeedback.current
    val oldGb = (oldQuotaBytes.coerceAtLeast(BYTES_PER_GB).toDouble() / BYTES_PER_GB.toDouble()).toFloat()
    val newGb = (newQuotaBytes.coerceAtLeast(oldQuotaBytes).toDouble() / BYTES_PER_GB.toDouble()).toFloat()

    val startFill = (usedBytes.toDouble() / oldQuotaBytes.coerceAtLeast(1L).toDouble()).toFloat().coerceIn(0.08f, 1f)
    val endFill = (usedBytes.toDouble() / newQuotaBytes.coerceAtLeast(1L).toDouble()).toFloat().coerceIn(0.02f, 1f)

    val rollingGb = remember { Animatable(oldGb) }
    val barFill = remember { Animatable(startFill) }
    val burstProgress = remember { Animatable(0f) }

    val infinite = rememberInfiniteTransition(label = "quotaGlow")
    val glowAlpha by infinite.animateFloat(
        initialValue = 0.25f,
        targetValue = 0.65f,
        animationSpec = infiniteRepeatable(
            animation = tween(1100, easing = FastOutSlowInEasing),
            repeatMode = RepeatMode.Reverse
        ),
        label = "glowAlpha"
    )

    val particles = remember {
        val palette = listOf(PhotoHubOrange, PhotoHubAmber, PhotoHubMint, Color(0xFFFFC857), Color(0xFFFF8C61))
        List(26) { idx ->
            CelebrationParticle(
                angleRad = ((idx * 137.5f) % 360f) * (PI.toFloat() / 180f),
                speedFactor = 0.55f + ((idx % 5) * 0.14f),
                radiusDp = 3.5f + (idx % 3) * 1.4f,
                color = palette[idx % palette.size]
            )
        }
    }

    LaunchedEffect(Unit) {
        haptic.performHapticFeedback(HapticFeedbackType.LongPress)
        launch {
            rollingGb.animateTo(
                targetValue = newGb,
                animationSpec = tween(durationMillis = 1200, easing = FastOutSlowInEasing)
            )
        }
        launch {
            barFill.animateTo(
                targetValue = endFill,
                animationSpec = tween(durationMillis = 1200, easing = FastOutSlowInEasing)
            )
        }
        launch {
            burstProgress.animateTo(
                targetValue = 1f,
                animationSpec = tween(durationMillis = 1400, easing = FastOutSlowInEasing)
            )
        }
    }

    Dialog(
        onDismissRequest = onDone,
        properties = DialogProperties(usePlatformDefaultWidth = false)
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(
                    Brush.verticalGradient(
                        listOf(
                            MaterialTheme.colorScheme.primaryContainer,
                            MaterialTheme.colorScheme.background
                        )
                    )
                )
                .statusBarsPadding()
                .navigationBarsPadding(),
            contentAlignment = Alignment.Center
        ) {
            // Subtle Canvas confetti / sparkle burst
            Canvas(modifier = Modifier.fillMaxSize()) {
                val p = burstProgress.value
                val alpha = (1f - p).coerceIn(0f, 1f)
                if (alpha > 0.01f) {
                    val origin = Offset(size.width / 2f, size.height * 0.30f)
                    val maxDist = size.minDimension * 0.44f
                    particles.forEach { pt ->
                        val dist = maxDist * pt.speedFactor * p
                        val gravity = 64f * p * p
                        val x = origin.x + cos(pt.angleRad) * dist
                        val y = origin.y + sin(pt.angleRad) * dist + gravity
                        drawCircle(
                            color = pt.color.copy(alpha = alpha),
                            radius = pt.radiusDp.dp.toPx() * (1f - p * 0.3f),
                            center = Offset(x, y)
                        )
                    }
                }
            }

            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .widthIn(max = 560.dp)
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 24.dp, vertical = 24.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.SpaceBetween
            ) {
                Spacer(modifier = Modifier.height(12.dp))

                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(16.dp)
                ) {
                    SunnyMascot(mood = MascotMood.CELEBRATE, size = 112.dp)

                    Text(
                        text = "Storage Upgraded!",
                        style = MaterialTheme.typography.headlineMedium,
                        fontWeight = FontWeight.ExtraBold,
                        textAlign = TextAlign.Center
                    )

                    Text(
                        text = "Welcome to $ownerName's shared storage pool",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        textAlign = TextAlign.Center
                    )

                    // Rolling Quota Counter Card
                    Surface(
                        shape = RoundedCornerShape(22.dp),
                        color = MaterialTheme.colorScheme.surface,
                        border = BorderStroke(1.5.dp, PhotoHubOrange.copy(alpha = glowAlpha)),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Column(
                            modifier = Modifier.padding(20.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(12.dp)
                        ) {
                            Text(
                                text = "YOUR NEW QUOTA",
                                style = MaterialTheme.typography.labelSmall,
                                fontWeight = FontWeight.Bold,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                            val displayGb = if (rollingGb.value >= 10f) {
                                "${rollingGb.value.toInt()} GB"
                            } else {
                                String.format(java.util.Locale.US, "%.1f GB", rollingGb.value)
                            }
                            Text(
                                text = displayGb,
                                style = MaterialTheme.typography.displaySmall,
                                fontWeight = FontWeight.ExtraBold,
                                color = PhotoHubOrange
                            )

                            // Expanding capacity bar (fill shrinks proportionally as quota expands)
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(14.dp)
                                    .clip(CircleShape)
                                    .background(MaterialTheme.colorScheme.surfaceVariant)
                            ) {
                                Box(
                                    modifier = Modifier
                                        .fillMaxHeight()
                                        .fillMaxWidth(barFill.value)
                                        .clip(CircleShape)
                                        .background(
                                            Brush.horizontalGradient(
                                                listOf(PhotoHubOrange, PhotoHubAmber)
                                            )
                                        )
                                )
                            }

                            Text(
                                text = "Expanded from ${oldGb.toInt()} GB to ${newGb.toInt()} GB · Plenty of breathing room",
                                style = MaterialTheme.typography.labelMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                textAlign = TextAlign.Center
                            )
                        }
                    }

                    Surface(
                        shape = RoundedCornerShape(14.dp),
                        color = PhotoHubMint.copy(alpha = 0.14f),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Row(
                            modifier = Modifier.padding(12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.Center
                        ) {
                            Icon(Icons.Rounded.VerifiedUser, null, tint = PhotoHubMint, modifier = Modifier.size(18.dp))
                            Spacer(modifier = Modifier.width(8.dp))
                            Text(
                                text = "Your photos remain 100% private",
                                style = MaterialTheme.typography.bodySmall,
                                fontWeight = FontWeight.Bold,
                                color = PhotoHubMint
                            )
                        }
                    }
                }

                Spacer(modifier = Modifier.height(20.dp))

                Button(
                    onClick = onDone,
                    shape = RoundedCornerShape(14.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = PhotoHubOrange),
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 52.dp)
                ) {
                    Text(
                        text = "Awesome, Let's Back Up",
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.ExtraBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }
        }
    }
}

@Composable
private fun SegmentedPoolStorageBar(
    selfUsedBytes: Long,
    othersUsedBytes: Long,
    poolFreeBytes: Long,
    totalQuotaBytes: Long
) {
    val denom = totalQuotaBytes.coerceAtLeast(selfUsedBytes + othersUsedBytes + poolFreeBytes).coerceAtLeast(1L).toFloat()
    val selfWeight = (selfUsedBytes.toFloat() / denom).coerceIn(0f, 1f)
    val othersWeight = (othersUsedBytes.toFloat() / denom).coerceIn(0f, (1f - selfWeight).coerceAtLeast(0f))
    val freeWeight = (1f - selfWeight - othersWeight).coerceAtLeast(0f)

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .height(12.dp)
            .clip(CircleShape)
            .background(PoolFreeWarmSand)
    ) {
        if (selfWeight > 0.002f) {
            Box(
                modifier = Modifier
                    .fillMaxHeight()
                    .weight(selfWeight)
                    .background(PoolSelfTerracotta)
            )
        }
        if (othersWeight > 0.002f) {
            Box(
                modifier = Modifier
                    .fillMaxHeight()
                    .weight(othersWeight)
                    .background(PoolOthersSlateBlue)
            )
        }
        if (freeWeight > 0.002f) {
            Box(
                modifier = Modifier
                    .fillMaxHeight()
                    .weight(freeWeight)
                    .background(PoolFreeWarmSand)
            )
        }
    }
}

@Composable
private fun PoolLegendChip(
    color: Color,
    label: String,
    hasBorder: Boolean = false
) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp)
    ) {
        Box(
            modifier = Modifier
                .size(9.dp)
                .clip(CircleShape)
                .background(color)
                .then(
                    if (hasBorder) {
                        Modifier.background(color)
                    } else Modifier
                )
        )
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            softWrap = false
        )
    }
}
