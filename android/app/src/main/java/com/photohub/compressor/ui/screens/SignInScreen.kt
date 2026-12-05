package com.photohub.compressor.ui.screens

import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.AccountCircle
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.CloudUpload
import androidx.compose.material.icons.rounded.Dns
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
import com.photohub.compressor.network.PhotoHubApiClient
import kotlinx.coroutines.launch
import com.photohub.compressor.ui.components.GradientPrimaryButton
import com.photohub.compressor.ui.components.MascotMood
import com.photohub.compressor.ui.components.SunnyMascot
import com.photohub.compressor.ui.components.WarmStatChip
import com.photohub.compressor.ui.theme.PhotoHubAmber
import com.photohub.compressor.ui.theme.PhotoHubMint
import com.photohub.compressor.ui.theme.PhotoHubOrange

@Composable
fun SignInScreen(
    settingsState: AppSettingsState,
    authManager: GoogleAuthManager
) {
    val context = LocalContext.current
    val settings = remember(context) { AppSettings.getInstance(context) }
    val scope = rememberCoroutineScope()
    val isAuthenticating by authManager.isAuthenticating.collectAsStateWithLifecycle()
    val errorMessage by authManager.errorMessage.collectAsStateWithLifecycle()

    var showServerEditor by remember { mutableStateOf(false) }
    var gatewayDraft by remember(settingsState.activeGatewayDisplayString) {
        mutableStateOf(settingsState.activeGatewayDisplayString)
    }
    var isTestingGateway by remember { mutableStateOf(false) }
    var gatewayMessage by remember { mutableStateOf<String?>(null) }
    var gatewayMessageIsError by remember { mutableStateOf(false) }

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
            .systemBarsPadding()
            .padding(horizontal = 28.dp, vertical = 28.dp)
    ) {
        Column(
            modifier = Modifier.fillMaxSize(),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.SpaceBetween
        ) {
            Spacer(modifier = Modifier.height(16.dp))

            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(16.dp)
            ) {
                SunnyMascot(
                    mood = if (isAuthenticating) MascotMood.UPLOADING else MascotMood.HAPPY,
                    size = 132.dp,
                    modifier = Modifier.scale(heroScale)
                )

                Text(
                    text = "photoHub",
                    style = MaterialTheme.typography.headlineLarge,
                    fontWeight = FontWeight.ExtraBold,
                    color = MaterialTheme.colorScheme.onBackground
                )

                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    WarmStatChip(text = "Backup", tint = PhotoHubOrange, icon = Icons.Rounded.CloudUpload)
                    WarmStatChip(text = "Compress", tint = PhotoHubAmber, icon = Icons.Rounded.AutoAwesome)
                    WarmStatChip(text = "Free", tint = PhotoHubMint, icon = Icons.Rounded.Verified)
                }
            }

            Column(
                modifier = Modifier.fillMaxWidth(),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(12.dp)
            ) {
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

                TextButton(
                    onClick = { showServerEditor = !showServerEditor }
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Dns,
                        contentDescription = null,
                        modifier = Modifier.size(16.dp)
                    )
                    Spacer(modifier = Modifier.width(6.dp))
                    Text(if (showServerEditor) "Hide Server Settings" else "Change Server")
                }

                if (showServerEditor) {
                    Surface(
                        shape = RoundedCornerShape(16.dp),
                        tonalElevation = 2.dp,
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Column(
                            modifier = Modifier.padding(12.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            OutlinedTextField(
                                value = gatewayDraft,
                                onValueChange = { gatewayDraft = it },
                                placeholder = { Text("https://photohub.yourdomain.com") },
                                singleLine = true,
                                modifier = Modifier.fillMaxWidth(),
                                shape = RoundedCornerShape(10.dp)
                            )
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                Button(
                                    onClick = {
                                        val validated = AppSettingsState.validateGatewayUrl(gatewayDraft)
                                        if (validated == null) {
                                            gatewayMessageIsError = true
                                            gatewayMessage = "Enter a valid https:// server URL."
                                            return@Button
                                        }
                                        isTestingGateway = true
                                        gatewayMessage = null
                                        scope.launch {
                                            try {
                                                val cfg = PhotoHubApiClient(context, settings).testGatewayConnection(validated)
                                                val target = cfg.gatewayUrl?.takeIf { it.isNotBlank() } ?: validated
                                                settings.updateGatewayUrl(target, resetNodeIfChanged = true)
                                                gatewayMessageIsError = false
                                                gatewayMessage = "Connected & saved."
                                            } catch (err: Exception) {
                                                gatewayMessageIsError = true
                                                gatewayMessage = "Unreachable: ${err.localizedMessage ?: "error"}"
                                            } finally {
                                                isTestingGateway = false
                                            }
                                        }
                                    },
                                    enabled = !isTestingGateway && gatewayDraft.isNotBlank(),
                                    modifier = Modifier.weight(1f),
                                    colors = ButtonDefaults.buttonColors(containerColor = PhotoHubOrange)
                                ) {
                                    Text(if (isTestingGateway) "Testing…" else "Test & Save")
                                }
                                OutlinedButton(
                                    onClick = {
                                        settings.resetGatewayUrlToDefault()
                                        gatewayMessageIsError = false
                                        gatewayMessage = "Reset to default server."
                                    },
                                    enabled = !isTestingGateway && settingsState.hasCustomGatewayOverride
                                ) {
                                    Text("Reset")
                                }
                            }
                            if (!gatewayMessage.isNullOrBlank()) {
                                Text(
                                    text = gatewayMessage.orEmpty(),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = if (gatewayMessageIsError) MaterialTheme.colorScheme.error else PhotoHubMint
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}
