package com.photohub.compressor.ui.components

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.ExpandLess
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay

/**
 * Reusable collapsible drawer for raw diagnostic codes, HTTP status codes, and exception text.
 * Always collapsed by default so everyday screens stay calm and jargon-free.
 */
@Composable
fun TechnicalDetailsSection(
    details: String?,
    modifier: Modifier = Modifier,
    title: String = "Technical Details"
) {
    val clean = details?.trim().orEmpty()
    if (clean.isEmpty()) return

    var expanded by remember { mutableStateOf(false) }
    var copied by remember { mutableStateOf(false) }
    val clipboard = LocalClipboardManager.current

    LaunchedEffect(copied) {
        if (copied) {
            delay(2000L)
            copied = false
        }
    }

    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.45f))
            .padding(horizontal = 10.dp, vertical = 6.dp)
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clickable { expanded = !expanded }
                .padding(vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.labelMedium,
                fontWeight = FontWeight.SemiBold,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
            Icon(
                imageVector = if (expanded) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore,
                contentDescription = if (expanded) "Collapse" else "Expand",
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.size(18.dp)
            )
        }

        AnimatedVisibility(visible = expanded) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 6.dp, bottom = 4.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                SelectionContainer {
                    Text(
                        text = clean,
                        style = MaterialTheme.typography.bodySmall.copy(
                            fontFamily = FontFamily.Monospace,
                            fontSize = 11.sp,
                            lineHeight = 15.sp
                        ),
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.End
                ) {
                    TextButton(
                        onClick = {
                            clipboard.setText(AnnotatedString(clean))
                            copied = true
                        },
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp)
                    ) {
                        Icon(
                            imageVector = if (copied) Icons.Rounded.Check else Icons.Rounded.ContentCopy,
                            contentDescription = null,
                            modifier = Modifier.size(14.dp)
                        )
                        Spacer(Modifier.width(4.dp))
                        Text(
                            text = if (copied) "Copied" else "Copy Details",
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.SemiBold
                        )
                    }
                }
            }
        }
    }
}

data class FriendlyErrorSummary(
    val title: String,
    val helper: String? = null,
    val technicalDetails: String? = null
)

object PlainLanguageErrorMapper {
    fun format(raw: String): FriendlyErrorSummary {
        val trimmed = raw.trim()
        val lower = trimmed.lowercase()
        return when {
            lower.contains("home_node_offline") || lower.contains("http 503") || lower.contains("home storage node is offline") ->
                FriendlyErrorSummary(
                    title = "Home storage is offline.",
                    helper = "Uploads are paused to keep your photos safe and will retry when it's back online.",
                    technicalDetails = trimmed
                )
            lower.contains("staging_buffer_full") || lower.contains("http 507") || lower.contains("staging buffer") ->
                FriendlyErrorSummary(
                    title = "Upload queue is busy right now.",
                    helper = "Wait a few minutes and try again.",
                    technicalDetails = trimmed
                )
            lower.contains("http 413") || lower.contains("413") || lower.contains("too large") || lower.contains("payload too large") ->
                FriendlyErrorSummary(
                    title = "This file is too large for this connection.",
                    helper = "Connect via your direct home/Tailscale route or split into smaller parts.",
                    technicalDetails = trimmed
                )
            else ->
                FriendlyErrorSummary(
                    title = trimmed,
                    helper = null,
                    technicalDetails = null
                )
        }
    }
}
