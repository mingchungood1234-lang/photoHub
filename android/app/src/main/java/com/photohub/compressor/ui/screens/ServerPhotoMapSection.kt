package com.photohub.compressor.ui.screens

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.Typeface
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.photohub.compressor.data.PhotoMapConfig
import com.photohub.compressor.data.ServerPhoto
import com.photohub.compressor.ui.theme.*
import com.photohub.compressor.viewmodel.PhotoMapClusterBuilder
import com.photohub.compressor.viewmodel.ServerGalleryUiState
import com.photohub.compressor.viewmodel.ServerGalleryViewModel
import com.photohub.compressor.viewmodel.VisualMapCluster
import org.maplibre.android.MapLibre
import org.maplibre.android.annotations.IconFactory
import org.maplibre.android.annotations.MarkerOptions
import org.maplibre.android.camera.CameraPosition
import org.maplibre.android.camera.CameraUpdateFactory
import org.maplibre.android.geometry.LatLng
import org.maplibre.android.geometry.LatLngBounds
import org.maplibre.android.maps.MapLibreMap
import org.maplibre.android.maps.MapView

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ServerPhotoMapSection(
    uiState: ServerGalleryUiState,
    viewModel: ServerGalleryViewModel,
    modifier: Modifier = Modifier
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current

    LaunchedEffect(Unit) {
        if (uiState.mapData == null && !uiState.isLoadingMap) {
            viewModel.loadPhotoMap(rescan = false)
        }
    }

    val mapPhotos = uiState.mapData?.photos.orEmpty()
    val placeClusters = uiState.mapData?.clusters.orEmpty()
    val mapConfig = uiState.mapData?.mapConfig ?: PhotoMapConfig()
    val styleUrl = mapConfig.styleUrlFor(uiState.mapStyle)

    var mapLibreRef by remember { mutableStateOf<MapLibreMap?>(null) }
    var currentZoom by remember { mutableDoubleStateOf(2.0) }
    var didInitialFit by remember { mutableStateOf(false) }

    val visualClusters = remember(mapPhotos, currentZoom) {
        PhotoMapClusterBuilder.build(mapPhotos, currentZoom)
    }

    val mapView = remember {
        MapLibre.getInstance(context.applicationContext)
        MapView(context).apply { onCreate(null) }
    }

    DisposableEffect(lifecycleOwner, mapView) {
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_START -> mapView.onStart()
                Lifecycle.Event.ON_RESUME -> mapView.onResume()
                Lifecycle.Event.ON_PAUSE -> mapView.onPause()
                Lifecycle.Event.ON_STOP -> mapView.onStop()
                Lifecycle.Event.ON_DESTROY -> mapView.onDestroy()
                else -> Unit
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            mapView.onPause()
            mapView.onStop()
            mapView.onDestroy()
        }
    }

    fun fitAllPins(map: MapLibreMap?) {
        map ?: return
        val coords = mapPhotos.mapNotNull { p ->
            val lat = p.gpsLat ?: return@mapNotNull null
            val lng = p.gpsLng ?: return@mapNotNull null
            LatLng(lat, lng)
        }
        if (coords.isEmpty()) return

        var minLat = coords[0].latitude
        var maxLat = coords[0].latitude
        var minLng = coords[0].longitude
        var maxLng = coords[0].longitude
        for (c in coords) {
            if (c.latitude < minLat) minLat = c.latitude
            if (c.latitude > maxLat) maxLat = c.latitude
            if (c.longitude < minLng) minLng = c.longitude
            if (c.longitude > maxLng) maxLng = c.longitude
        }
        val latSpan = maxLat - minLat
        val lngSpan = maxLng - minLng
        val center = LatLng((minLat + maxLat) / 2.0, (minLng + maxLng) / 2.0)

        // Single pin or tight cluster (< 0.01° span): frame cleanly at city/neighborhood zoom 12.5
        if (coords.size == 1 || (latSpan < 0.01 && lngSpan < 0.01)) {
            map.animateCamera(
                CameraUpdateFactory.newCameraPosition(
                    CameraPosition.Builder().target(center).zoom(12.5).build()
                ),
                450
            )
            return
        }

        val builder = LatLngBounds.Builder()
        coords.forEach { builder.include(it) }
        runCatching {
            val bounds = builder.build()
            val fitted = map.getCameraForLatLngBounds(bounds, intArrayOf(96, 128, 96, 128))
            if (fitted != null) {
                val clampedZoom = fitted.zoom.coerceAtMost(13.0)
                map.animateCamera(
                    CameraUpdateFactory.newCameraPosition(
                        CameraPosition.Builder(fitted).zoom(clampedZoom).build()
                    ),
                    450
                )
            } else {
                map.animateCamera(CameraUpdateFactory.newLatLngBounds(bounds, 96), 450)
            }
        }
    }

    // Apply style updates cleanly
    LaunchedEffect(mapLibreRef, styleUrl) {
        val map = mapLibreRef ?: return@LaunchedEffect
        map.setStyle(styleUrl)
    }

    // Focus requested photo from ServerPhotoDetailDialog ("View on Map")
    LaunchedEffect(mapLibreRef, uiState.mapFocusPhoto) {
        val map = mapLibreRef ?: return@LaunchedEffect
        val target = uiState.mapFocusPhoto ?: return@LaunchedEffect
        val lat = target.gpsLat
        val lng = target.gpsLng
        if (lat != null && lng != null) {
            map.animateCamera(
                CameraUpdateFactory.newCameraPosition(
                    CameraPosition.Builder().target(LatLng(lat, lng)).zoom(15.0).build()
                ),
                500
            )
            viewModel.clearMapFocus()
        }
    }

    // Fit bounds once after initial map load
    LaunchedEffect(mapLibreRef, mapPhotos.size) {
        val map = mapLibreRef ?: return@LaunchedEffect
        if (!didInitialFit && mapPhotos.isNotEmpty() && uiState.mapFocusPhoto == null) {
            didInitialFit = true
            fitAllPins(map)
        }
    }

    // Render photo thumbnail markers whenever visualClusters or thumbnail cache updates
    val clusterByMarkerId = remember { mutableStateMapOf<Long, VisualMapCluster>() }
    LaunchedEffect(mapLibreRef, visualClusters, uiState.thumbnailCacheVersion) {
        val map = mapLibreRef ?: return@LaunchedEffect
        map.clear()
        clusterByMarkerId.clear()
        val iconFactory = IconFactory.getInstance(context)
        for (cluster in visualClusters) {
            val coverPhoto = cluster.photos.firstOrNull()
            if (coverPhoto != null && viewModel.getCachedThumbnail(coverPhoto.hash) == null) {
                viewModel.loadGridThumbnail(coverPhoto)
            }
            val thumbBmp = viewModel.getCachedThumbnail(cluster.coverHash)
            val pinBmp = createMapPinBitmap(thumbBmp, cluster.count)
            val marker = map.addMarker(
                MarkerOptions()
                    .position(LatLng(cluster.lat, cluster.lng))
                    .title(cluster.label)
                    .icon(iconFactory.fromBitmap(pinBmp))
            )
            clusterByMarkerId[marker.id] = cluster
        }
    }

    uiState.selectedMapCluster?.let { cluster ->
        ModalBottomSheet(
            onDismissRequest = { viewModel.selectMapCluster(null) },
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
                        .padding(horizontal = 16.dp)
                        .padding(bottom = 24.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp)
                ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Icon(Icons.Rounded.Place, contentDescription = null, tint = PhotoHubOrange)
                    Spacer(modifier = Modifier.width(6.dp))
                    Text(
                        text = "${cluster.label} · ${cluster.count}",
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.ExtraBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f)
                    )
                    IconButton(onClick = { viewModel.selectMapCluster(null) }) {
                        Icon(Icons.Rounded.Close, contentDescription = "Close")
                    }
                }

                LazyVerticalGrid(
                    columns = GridCells.Fixed(3),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                    modifier = Modifier.heightIn(min = 160.dp, max = 380.dp)
                ) {
                    items(cluster.photos, key = { it.hash }) { photo ->
                        LaunchedEffect(photo.hash) {
                            viewModel.loadGridThumbnail(photo)
                        }
                        val bmp = remember(photo.hash, uiState.thumbnailCacheVersion) {
                            viewModel.getCachedThumbnail(photo.hash)
                        }
                        Box(
                            modifier = Modifier
                                .aspectRatio(1f)
                                .clip(RoundedCornerShape(10.dp))
                                .background(PhotoHubOrange.copy(alpha = 0.12f))
                                .clickable {
                                    viewModel.selectMapCluster(null)
                                    viewModel.openPhotoDetail(photo)
                                }
                        ) {
                            if (bmp != null) {
                                Image(
                                    bitmap = bmp.asImageBitmap(),
                                    contentDescription = photo.originalName,
                                    contentScale = ContentScale.Crop,
                                    modifier = Modifier.fillMaxSize()
                                )
                            }
                            if (photo.isVideo) {
                                Surface(
                                    shape = CircleShape,
                                    color = Color.Black.copy(alpha = 0.65f),
                                    modifier = Modifier
                                        .align(Alignment.BottomEnd)
                                        .padding(5.dp)
                                        .size(22.dp)
                                ) {
                                    Box(contentAlignment = Alignment.Center) {
                                        Icon(
                                            Icons.Rounded.PlayArrow,
                                            contentDescription = null,
                                            tint = Color.White,
                                            modifier = Modifier.size(14.dp)
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
            }
        }
    }

    Box(
        modifier = modifier
            .fillMaxWidth()
            .height(520.dp)
            .padding(horizontal = 10.dp, vertical = 6.dp)
            .clip(RoundedCornerShape(20.dp))
    ) {
        AndroidView(
            factory = {
                mapView.getMapAsync { map ->
                    mapLibreRef = map
                    map.setStyle(styleUrl)
                    map.addOnCameraIdleListener {
                        currentZoom = map.cameraPosition.zoom
                    }
                    map.setOnMarkerClickListener { marker ->
                        val cluster = clusterByMarkerId[marker.id] ?: return@setOnMarkerClickListener true
                        if (cluster.count == 1) {
                            cluster.photos.firstOrNull()?.let { viewModel.openPhotoDetail(it) }
                        } else if (map.cameraPosition.zoom < 14.0 && cluster.spread > 0.002) {
                            val b = LatLngBounds.Builder()
                            cluster.photos.forEach { p ->
                                val la = p.gpsLat ?: return@forEach
                                val ln = p.gpsLng ?: return@forEach
                                b.include(LatLng(la, ln))
                            }
                            runCatching {
                                val bounds = b.build()
                                val fitted = map.getCameraForLatLngBounds(bounds, intArrayOf(96, 120, 96, 120))
                                if (fitted != null) {
                                    map.animateCamera(
                                        CameraUpdateFactory.newCameraPosition(
                                            CameraPosition.Builder(fitted).zoom(fitted.zoom.coerceAtMost(15.0)).build()
                                        ),
                                        450
                                    )
                                } else {
                                    map.animateCamera(CameraUpdateFactory.newLatLngBounds(bounds, 96), 450)
                                }
                            }
                        } else {
                            viewModel.selectMapCluster(cluster)
                        }
                        true
                    }
                }
                mapView
            },
            modifier = Modifier.fillMaxSize()
        )

        // Top floating controls: count badge, style chips, Fit All, Scan GPS
        Column(
            modifier = Modifier
                .align(Alignment.TopCenter)
                .fillMaxWidth()
                .padding(10.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                Surface(
                    shape = CircleShape,
                    color = MaterialTheme.colorScheme.surface.copy(alpha = 0.92f),
                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant)
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp)
                    ) {
                        Icon(Icons.Rounded.Map, null, tint = PhotoHubOrange, modifier = Modifier.size(14.dp))
                        Text(
                            text = if (uiState.isLoadingMap) "Loading…" else "${uiState.mapData?.geoTaggedCount ?: 0} places",
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.Bold
                        )
                    }
                }

                Spacer(modifier = Modifier.weight(1f))

                Surface(
                    onClick = { fitAllPins(mapLibreRef) },
                    shape = CircleShape,
                    color = MaterialTheme.colorScheme.surface.copy(alpha = 0.92f),
                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant)
                ) {
                    Icon(
                        Icons.Rounded.CenterFocusStrong,
                        contentDescription = "Fit All Pins",
                        modifier = Modifier.padding(7.dp).size(18.dp)
                    )
                }

                Surface(
                    onClick = { if (!uiState.isRescanningGps) viewModel.loadPhotoMap(rescan = true) },
                    shape = CircleShape,
                    color = MaterialTheme.colorScheme.surface.copy(alpha = 0.92f),
                    border = BorderStroke(1.dp, PhotoHubOrange.copy(alpha = 0.45f))
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp)
                    ) {
                        if (uiState.isRescanningGps) {
                            CircularProgressIndicator(modifier = Modifier.size(12.dp), strokeWidth = 2.dp, color = PhotoHubOrange)
                        } else {
                            Icon(Icons.Rounded.Refresh, null, tint = PhotoHubOrange, modifier = Modifier.size(14.dp))
                        }
                        Text(
                            text = if (uiState.isRescanningGps) "Scanning…" else "Scan GPS",
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.Bold,
                            color = PhotoHubOrange
                        )
                    }
                }
            }

            // Style pills: street / bright / positron
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                listOf("street" to "Classic", "bright" to "Bright", "positron" to "Clean").forEach { (key, label) ->
                    val active = uiState.mapStyle == key
                    Surface(
                        onClick = { viewModel.setMapStyle(key) },
                        shape = CircleShape,
                        color = if (active) PhotoHubOrange else MaterialTheme.colorScheme.surface.copy(alpha = 0.9f),
                        border = BorderStroke(1.dp, if (active) PhotoHubOrange else MaterialTheme.colorScheme.outlineVariant)
                    ) {
                        Text(
                            text = label,
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.Bold,
                            color = if (active) Color.White else MaterialTheme.colorScheme.onSurface,
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp)
                        )
                    }
                }
            }
        }

        // Bottom scrollable Place Pills
        if (placeClusters.isNotEmpty()) {
            LazyRow(
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .fillMaxWidth()
                    .padding(bottom = 10.dp),
                contentPadding = PaddingValues(horizontal = 10.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                items(placeClusters, key = { it.id }) { place ->
                    Surface(
                        onClick = {
                            mapLibreRef?.animateCamera(
                                CameraUpdateFactory.newLatLngZoom(LatLng(place.lat, place.lng), 12.5),
                                450
                            )
                        },
                        shape = CircleShape,
                        color = MaterialTheme.colorScheme.surface.copy(alpha = 0.94f),
                        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant)
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp)
                        ) {
                            Icon(Icons.Rounded.Place, null, tint = PhotoHubOrange, modifier = Modifier.size(14.dp))
                            Text(
                                text = "${place.label} (${place.count})",
                                style = MaterialTheme.typography.labelSmall,
                                fontWeight = FontWeight.Bold,
                                maxLines = 1
                            )
                        }
                    }
                }
            }
        }
    }
}

private fun createMapPinBitmap(thumb: Bitmap?, count: Int): Bitmap {
    val size = 112
    val out = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(out)
    val cardRect = RectF(10f, 16f, size - 16f, size - 10f)
    val radius = 22f

    // White border frame
    val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = android.graphics.Color.WHITE
        setShadowLayer(8f, 0f, 4f, android.graphics.Color.argb(90, 0, 0, 0))
    }
    canvas.drawRoundRect(cardRect, radius, radius, borderPaint)

    // Clipped thumbnail inside frame
    val innerRect = RectF(cardRect.left + 5f, cardRect.top + 5f, cardRect.right - 5f, cardRect.bottom - 5f)
    val clipPath = Path().apply { addRoundRect(innerRect, radius - 4f, radius - 4f, Path.Direction.CW) }
    canvas.save()
    canvas.clipPath(clipPath)
    if (thumb != null) {
        canvas.drawBitmap(thumb, null, innerRect, Paint(Paint.FILTER_BITMAP_FLAG))
    } else {
        canvas.drawRect(innerRect, Paint().apply { color = android.graphics.Color.rgb(255, 237, 213) })
    }
    canvas.restore()

    // Warm orange count badge when count > 1
    if (count > 1) {
        val label = if (count > 999) "999+" else count.toString()
        val badgePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = android.graphics.Color.rgb(249, 115, 22)
        }
        val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = android.graphics.Color.WHITE
            textSize = 24f
            typeface = Typeface.DEFAULT_BOLD
            textAlign = Paint.Align.CENTER
        }
        val badgeW = maxOf(36f, textPaint.measureText(label) + 18f)
        val badgeRect = RectF(size - badgeW - 2f, 2f, size - 2f, 36f)
        canvas.drawRoundRect(badgeRect, 17f, 17f, badgePaint)
        canvas.drawText(label, badgeRect.centerX(), badgeRect.centerY() + 8f, textPaint)
    }

    return out
}
