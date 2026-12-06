package com.photohub.compressor.ui.screens

import android.content.Intent
import android.net.Uri
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.AccountCircle
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.CloudUpload
import androidx.compose.material.icons.rounded.ExpandLess
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material.icons.rounded.Verified
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.scale
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.photohub.compressor.auth.GoogleAuthManager
import com.photohub.compressor.data.AppSettings
import com.photohub.compressor.data.AppSettingsState
import com.photohub.compressor.ui.components.GradientPrimaryButton
import com.photohub.compressor.ui.components.MascotMood
import com.photohub.compressor.ui.components.SunnyMascot
import com.photohub.compressor.ui.components.WarmStatChip
import com.photohub.compressor.ui.theme.PhotoHubAmber
import com.photohub.compressor.ui.theme.PhotoHubMint
import com.photohub.compressor.ui.theme.PhotoHubOrange

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun SignInScreen(
    settingsState: AppSettingsState,
    authManager: GoogleAuthManager
) {
    val context = LocalContext.current
    val isAuthenticating by authManager.isAuthenticating.collectAsStateWithLifecycle()
    val errorMessage by authManager.errorMessage.collectAsStateWithLifecycle()

    var entered by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) { entered = true }
    val heroScale by animateFloatAsState(
        targetValue = if (entered) 1f else 0.85f,
        animationSpec = spring(dampingRatio = Spring.DampingRatioMediumBouncy),
        label = "signInHero"
    )

    val bgBrush = Brush.verticalGradient(
        colors = listOf(
            MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.85f),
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
        Column(
            modifier = Modifier
                .fillMaxSize()
                .widthIn(max = 560.dp)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 24.dp, vertical = 24.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(24.dp)
        ) {
            Spacer(modifier = Modifier.height(12.dp))

            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(16.dp)
            ) {
                SunnyMascot(
                    mood = if (isAuthenticating) MascotMood.UPLOADING else MascotMood.HAPPY,
                    size = 124.dp,
                    modifier = Modifier.scale(heroScale)
                )

                Text(
                    text = "photoHub",
                    style = MaterialTheme.typography.headlineLarge,
                    fontWeight = FontWeight.ExtraBold,
                    color = MaterialTheme.colorScheme.onBackground
                )

                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                    verticalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    WarmStatChip(text = "Backup", tint = PhotoHubOrange, icon = Icons.Rounded.CloudUpload)
                    WarmStatChip(text = "Compress", tint = PhotoHubAmber, icon = Icons.Rounded.AutoAwesome)
                    WarmStatChip(text = "Free", tint = PhotoHubMint, icon = Icons.Rounded.Verified)
                }
            }

            Column(
                modifier = Modifier.fillMaxWidth(),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                var showAdvancedServer by remember { mutableStateOf(false) }
                var customUrlInput by remember(settingsState.customServerUrl) {
                    mutableStateOf(settingsState.customServerUrl)
                }
                var customUrlFeedback by remember { mutableStateOf<String?>(null) }

                GradientPrimaryButton(
                    text = if (isAuthenticating) "Signing in…" else "Continue with Google",
                    icon = Icons.Rounded.AccountCircle,
                    enabled = settingsState.gatewayUrl != null,
                    loading = isAuthenticating,
                    onClick = { authManager.startSignIn(context) },
                    modifier = Modifier.fillMaxWidth()
                )

                if (!errorMessage.isNullOrBlank()) {
                    Text(
                        text = errorMessage.orEmpty(),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                        textAlign = TextAlign.Center
                    )
                }

                // Expandable Self-Hosted / Custom Server (Advanced) toggle (collapsed by default)
                TextButton(onClick = { showAdvancedServer = !showAdvancedServer }) {
                    Text(
                        text = "Self-Hosted / Custom Server (Advanced)",
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                    Spacer(modifier = Modifier.width(4.dp))
                    Icon(
                        imageVector = if (showAdvancedServer) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.size(18.dp)
                    )
                }

                AnimatedVisibility(visible = showAdvancedServer) {
                    Surface(
                        shape = RoundedCornerShape(16.dp),
                        color = MaterialTheme.colorScheme.surface.copy(alpha = 0.92f),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Column(
                            modifier = Modifier.padding(14.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            OutlinedTextField(
                                value = customUrlInput,
                                onValueChange = {
                                    customUrlInput = it
                                    customUrlFeedback = null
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
                                        AppSettings.getInstance(context).setCustomServerUrl("")
                                        customUrlInput = ""
                                        customUrlFeedback = "Reset to default cloud server."
                                    },
                                    modifier = Modifier.weight(1f)
                                ) {
                                    Text("Reset Default")
                                }
                                Button(
                                    onClick = {
                                        val ok = AppSettings.getInstance(context).setCustomServerUrl(customUrlInput)
                                        customUrlFeedback = if (ok) {
                                            "Custom server saved."
                                        } else {
                                            "Enter a valid https:// server URL."
                                        }
                                    },
                                    modifier = Modifier.weight(1f)
                                ) {
                                    Text("Apply")
                                }
                            }
                            customUrlFeedback?.let { msg ->
                                Text(
                                    text = msg,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant
                                )
                            }
                        }
                    }
                }

                settingsState.gatewayUrl?.trimEnd('/')?.takeIf { it.isNotBlank() }?.let { gw ->
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        TextButton(
                            onClick = {
                                runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("$gw/privacy"))) }
                            }
                        ) {
                            Text("Privacy Policy", style = MaterialTheme.typography.labelSmall)
                        }
                        Text("·", color = MaterialTheme.colorScheme.onSurfaceVariant)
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
