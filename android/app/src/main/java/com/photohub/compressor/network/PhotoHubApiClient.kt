package com.photohub.compressor.network

import android.content.Context
import android.util.Base64
import com.photohub.compressor.data.*
import com.photohub.compressor.media.OriginalDownloadCache
import com.photohub.compressor.media.ProxyGenerator
import com.photohub.compressor.sync.LocalProxyStore
import com.photohub.compressor.sync.LocalProxyTracker
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import okhttp3.CacheControl
import okhttp3.CertificatePinner
import okhttp3.ConnectionPool
import okhttp3.Dispatcher
import okhttp3.HttpUrl
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.ResponseBody
import okio.BufferedSink
import okio.source
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.net.URI
import java.net.URLDecoder
import java.net.URLEncoder
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

class ApiHttpException(
    val statusCode: Int,
    override val message: String,
    val errorCode: String? = null
) : Exception(message) {
    val isHomeNodeOffline: Boolean
        get() = statusCode == 503 && errorCode == "HOME_NODE_OFFLINE"

    val isStagingBufferFull: Boolean
        get() = statusCode == 507 && errorCode == "STAGING_BUFFER_FULL"

    val isTransientPauseableStorageError: Boolean
        get() = isHomeNodeOffline || isStagingBufferFull || statusCode == 503
}

sealed class DeviceProxyDownloadResult {
    data class Downloaded(val file: File, val mimeType: String) : DeviceProxyDownloadResult()
    data class Generating(val retryAfterSeconds: Int) : DeviceProxyDownloadResult()
}

private class StreamingFileRequestBody(
    private val file: File,
    private val mediaType: okhttp3.MediaType?,
    private val onProgress: ((Double) -> Unit)?
) : RequestBody() {
    override fun contentType(): okhttp3.MediaType? = mediaType
    override fun contentLength(): Long = file.length()

    override fun writeTo(sink: BufferedSink) {
        val total = contentLength().coerceAtLeast(1L)
        var uploaded = 0L
        var lastReportedPercent = -1
        file.source().use { source ->
            val buffer = okio.Buffer()
            while (true) {
                val read = source.read(buffer, 128 * 1024L)
                if (read == -1L) break
                sink.write(buffer, read)
                uploaded += read
                val pct = ((uploaded.toDouble() / total.toDouble()) * 100.0).toInt()
                if (pct != lastReportedPercent) {
                    lastReportedPercent = pct
                    onProgress?.invoke((uploaded.toDouble() / total.toDouble()).coerceIn(0.0, 1.0))
                }
            }
        }
    }
}

/**
 * Zero-heap-buffering RequestBody that streams raw bytes directly from Android `ContentResolver`
 * (`openInputStream(uri)`) using a fixed 128 KB buffer — never loads full files into a ByteArray.
 */
class StreamingContentUriRequestBody(
    private val contentResolver: android.content.ContentResolver,
    private val uri: android.net.Uri,
    private val contentSize: Long,
    private val mediaType: okhttp3.MediaType?,
    private val bufferSizeBytes: Int = 128 * 1024,
    private val onProgress: ((Double) -> Unit)? = null
) : RequestBody() {
    override fun contentType(): okhttp3.MediaType? = mediaType
    override fun contentLength(): Long = if (contentSize > 0L) contentSize else -1L

    override fun writeTo(sink: BufferedSink) {
        val total = contentSize.coerceAtLeast(1L)
        val buf = ByteArray(bufferSizeBytes.coerceIn(64 * 1024, 256 * 1024))
        var uploaded = 0L
        var lastReportedPercent = -1
        val stream = contentResolver.openInputStream(uri)
            ?: throw IOException("Unable to open ContentResolver InputStream for $uri")
        stream.use { input ->
            while (true) {
                val read = input.read(buf)
                if (read == -1) break
                sink.write(buf, 0, read)
                uploaded += read.toLong()
                if (contentSize > 0L) {
                    val pct = ((uploaded.toDouble() / total.toDouble()) * 100.0).toInt()
                    if (pct != lastReportedPercent) {
                        lastReportedPercent = pct
                        onProgress?.invoke((uploaded.toDouble() / total.toDouble()).coerceIn(0.0, 1.0))
                    }
                }
            }
        }
    }
}

private class StreamingFileSliceRequestBody(
    private val file: File,
    private val offset: Long,
    private val length: Long,
    private val mediaType: okhttp3.MediaType?
) : RequestBody() {
    override fun contentType(): okhttp3.MediaType? = mediaType
    override fun contentLength(): Long = length

    override fun writeTo(sink: BufferedSink) {
        RandomAccessFile(file, "r").use { raf ->
            val channel: FileChannel = raf.channel
            channel.position(offset)
            val byteBuf = ByteBuffer.allocate(64 * 1024)
            var remaining = length
            while (remaining > 0L) {
                byteBuf.clear()
                if (remaining < byteBuf.capacity().toLong()) {
                    byteBuf.limit(remaining.toInt())
                }
                val read = channel.read(byteBuf)
                if (read <= 0) break
                byteBuf.flip()
                sink.write(byteBuf.array(), 0, read)
                remaining -= read.toLong()
            }
        }
    }
}

/**
 * Process-wide OkHttp connection & HTTP/2 socket pool shared across all PhotoHub API clients,
 * matching iOS URLSession pooling so TLS handshakes and connections stay warm.
 */
private data class OriginHostTag(val host: String)

private object SharedHttpClientPool {
    private val sharedConnectionPool = ConnectionPool(16, 5, TimeUnit.MINUTES)
    private val sharedDispatcher = Dispatcher().apply {
        maxRequests = 48
        maxRequestsPerHost = 16
    }

    private val baseClient: OkHttpClient = OkHttpClient.Builder()
        .connectionPool(sharedConnectionPool)
        .dispatcher(sharedDispatcher)
        .protocols(listOf(Protocol.HTTP_2, Protocol.HTTP_1_1))
        .retryOnConnectionFailure(true)
        .addNetworkInterceptor { chain ->
            val req = chain.request()
            val originHost = req.tag(OriginHostTag::class.java)?.host
            val targetHost = req.url.host.lowercase()
            val isS3Presigned = req.url.queryParameter("X-Amz-Signature") != null ||
                req.url.queryParameter("X-Amz-Algorithm") != null
            val isCrossOriginRedirect = originHost != null && originHost != targetHost
            if (isCrossOriginRedirect || isS3Presigned) {
                val sanitized = req.newBuilder()
                    .removeHeader("Authorization")
                    .removeHeader("X-API-Key")
                    .build()
                chain.proceed(sanitized)
            } else {
                chain.proceed(req)
            }
        }
        .connectTimeout(30, TimeUnit.SECONDS)
        .readTimeout(600, TimeUnit.SECONDS)
        .writeTimeout(1800, TimeUnit.SECONDS)
        .build()

    private val pinnedClients = ConcurrentHashMap<String, OkHttpClient>()
    private val lastWarmAtMs = ConcurrentHashMap<String, Long>()
    private val photosEtagByScope = ConcurrentHashMap<String, Pair<String, Int>>()

    fun getSavedPhotosEtag(scopeKey: String): Pair<String, Int>? = photosEtagByScope[scopeKey]

    fun savePhotosEtag(scopeKey: String, etag: String, totalCount: Int) {
        photosEtagByScope[scopeKey] = etag to totalCount
    }

    fun clearPhotosEtag(scopeKey: String) {
        photosEtagByScope.remove(scopeKey)
    }

    fun clientFor(hosts: List<String>, pins: List<String>): OkHttpClient {
        if (pins.isEmpty() || hosts.isEmpty()) return baseClient
        val key = "${hosts.sorted().joinToString(",")}|${pins.sorted().joinToString(",")}"
        return pinnedClients.getOrPut(key) {
            val pinner = CertificatePinner.Builder()
            for (h in hosts) {
                for (pin in pins) {
                    val formatted = if (pin.startsWith("sha256/")) pin else "sha256/$pin"
                    pinner.add(h, formatted)
                }
            }
            baseClient.newBuilder()
                .certificatePinner(pinner.build())
                .build()
        }
    }

    fun shouldWarm(baseUrl: String, nowMs: Long = System.currentTimeMillis()): Boolean {
        val prev = lastWarmAtMs[baseUrl] ?: 0L
        if (nowMs - prev < 30_000L) return false
        lastWarmAtMs[baseUrl] = nowMs
        return true
    }
}

data class ContentRangeInfo(
    val start: Long,
    val end: Long,
    val total: Long
)

object DownloadRangePlanner {
    private val CONTENT_RANGE_REGEX = Regex("""bytes\s+(\d+)-(\d+)/(\d+)""", RegexOption.IGNORE_CASE)
    private const val MIN_SEGMENT_BYTES = 1024L * 1024L

    fun parseContentRangeInfo(header: String?): ContentRangeInfo? {
        header ?: return null
        val match = CONTENT_RANGE_REGEX.find(header.trim()) ?: return null
        val start = match.groupValues[1].toLongOrNull() ?: return null
        val end = match.groupValues[2].toLongOrNull() ?: return null
        val total = match.groupValues[3].toLongOrNull() ?: return null
        if (start < 0L || end < start || total <= end) return null
        return ContentRangeInfo(start, end, total)
    }

    fun buildRemainingByteRanges(
        startOffset: Long,
        totalSize: Long,
        maxSegments: Int = 3
    ): List<LongRange> {
        val remaining = totalSize - startOffset
        if (remaining <= 0L || maxSegments <= 0) return emptyList()
        val count = minOf(
            maxSegments,
            maxOf(1, (remaining / MIN_SEGMENT_BYTES).toInt())
        )
        if (count <= 1) {
            return listOf(startOffset until totalSize)
        }
        val step = (remaining + count - 1L) / count
        val ranges = ArrayList<LongRange>(count)
        var cursor = startOffset
        while (cursor < totalSize) {
            val end = minOf(totalSize - 1L, cursor + step - 1L)
            ranges.add(cursor..end)
            cursor = end + 1L
        }
        return ranges
    }
}

data class DeletePhotosResult(
    val success: Boolean,
    val deleted: List<String>,
    val missing: List<String>,
    val freedBytes: Long
)

class PhotoHubApiClient(
    private val context: Context,
    private val settings: AppSettings
) {
    private val client: OkHttpClient
        get() {
            val pins = settings.pinnedCertHashes
            val baseHost = settings.current.normalizedBaseUrl?.let { safeHost(it) }
            val defaultGatewayHost = AppSettingsState.normalizeUrl(
                com.photohub.compressor.BuildConfig.DEFAULT_GATEWAY_URL,
                defaultScheme = "https"
            )?.let { safeHost(it) }
            val gatewayHost = defaultGatewayHost ?: settings.current.gatewayUrl?.let { safeHost(it) }
            val hosts = listOfNotNull(baseHost, gatewayHost).distinct()
            return SharedHttpClientPool.clientFor(hosts, pins)
        }

    /** Pre-establishes TLS / HTTP/2 socket cleanly before the user triggers an original download. */
    suspend fun warmConnectionIfNeeded() = withContext(Dispatchers.IO) {
        val base = settings.current.normalizedBaseUrl ?: return@withContext
        if (!SharedHttpClientPool.shouldWarm(base)) return@withContext
        runCatching {
            val req = Request.Builder()
                .url("${base.trimEnd('/')}/api/health")
                .get()
                .build()
            client.newCall(req).execute().use { it.body?.close() }
        }
    }

    private fun safeHost(url: String): String? = try {
        URI(url).host
    } catch (_: Exception) {
        null
    }

    private fun makeUrl(path: String): String {
        val base = settings.current.normalizedBaseUrl
            ?: throw IOException("Server gateway URL is not configured.")
        val cleanPath = path.trimStart('/')
        return "${base.trimEnd('/')}/$cleanPath"
    }

    private fun Request.Builder.applyAuth(): Request.Builder {
        val token = settings.current.authToken.trim()
        if (token.isNotEmpty()) {
            header("Authorization", "Bearer $token")
        }
        val originHost = settings.current.normalizedBaseUrl?.let { safeHost(it)?.lowercase() }
        if (!originHost.isNullOrBlank()) {
            tag(OriginHostTag::class.java, OriginHostTag(originHost))
        }
        return this
    }

    private fun parseErrorMessage(code: Int, rawBody: String): String {
        return try {
            val obj = JSONObject(rawBody)
            obj.optString("message").takeIf { it.isNotBlank() }
                ?: obj.optString("error").takeIf { it.isNotBlank() }
                ?: "HTTP $code"
        } catch (_: Exception) {
            rawBody.ifBlank { "HTTP $code" }
        }
    }

    suspend fun exchangeGoogleAuthCode(
        code: String,
        codeVerifier: String,
        gatewayUrl: String
    ): GoogleExchangeResponse = withContext(Dispatchers.IO) {
        val payload = JSONObject().apply {
            put("code", code)
            put("codeVerifier", codeVerifier)
        }.toString()
        val req = Request.Builder()
            .url("${gatewayUrl.trimEnd('/')}/api/auth/exchange")
            .post(payload.toRequestBody("application/json; charset=utf-8".toMediaTypeOrNull()))
            .build()

        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            val json = JSONObject(text)
            val userObj = json.getJSONObject("user")
            GoogleExchangeResponse(
                success = json.optBoolean("success", false),
                token = json.getString("token"),
                serverUrl = json.getString("serverUrl"),
                nodeId = json.optString("nodeId", "primary"),
                user = GoogleUserProfile(
                    email = userObj.optString("email", ""),
                    name = userObj.optString("name", ""),
                    folderName = userObj.optString("folderName", "")
                ),
                gatewayUrl = json.optString("gatewayUrl", "").takeIf { it.isNotBlank() }
            )
        }
    }

    suspend fun resolveAssignedNode(gatewayUrl: String): AuthResolveResponse = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url("${gatewayUrl.trimEnd('/')}/api/auth/resolve")
            .post("{}".toRequestBody("application/json; charset=utf-8".toMediaTypeOrNull()))
            .applyAuth()
            .build()

        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            val json = JSONObject(text)
            val userObj = json.optJSONObject("user")
            AuthResolveResponse(
                success = json.optBoolean("success", false),
                serverUrl = json.getString("serverUrl"),
                nodeId = json.optString("nodeId", "").takeIf { it.isNotBlank() },
                user = userObj?.let {
                    GoogleUserProfile(
                        email = it.optString("email", ""),
                        name = it.optString("name", ""),
                        folderName = it.optString("folderName", "")
                    )
                },
                refreshedToken = json.optString("refreshedToken", "").takeIf { it.isNotBlank() },
                gatewayUrl = json.optString("gatewayUrl", "").takeIf { it.isNotBlank() }
            )
        }
    }

    suspend fun whoami(): WhoAmIResponse = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url(makeUrl("/api/whoami"))
            .get()
            .applyAuth()
            .build()
        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            val json = JSONObject(text)
            WhoAmIResponse(
                success = json.optBoolean("success", true),
                authMode = json.optString("authMode").takeIf { it.isNotBlank() },
                userFolder = if (json.isNull("userFolder")) null else json.optString("userFolder").takeIf { it.isNotBlank() },
                email = json.optString("email").takeIf { it.isNotBlank() },
                name = json.optString("name").takeIf { it.isNotBlank() },
                nodeId = json.optString("nodeId").takeIf { it.isNotBlank() },
                indexedPhotos = json.optInt("indexedPhotos", 0),
                s3Enabled = if (json.has("s3Enabled") && !json.isNull("s3Enabled")) json.optBoolean("s3Enabled") else null,
                storage = ServerStorageInfo.fromJson(json.optJSONObject("storage")),
                gatewayUrl = json.optString("gatewayUrl", "").takeIf { it.isNotBlank() },
                serverUrl = json.optString("serverUrl", "").takeIf { it.isNotBlank() }
            )
        }
    }

    suspend fun fetchClientConfig(gatewayUrl: String): ClientConfigResponse = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url("${gatewayUrl.trimEnd('/')}/api/client-config")
            .get()
            .build()
        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            val json = JSONObject(text)
            val fallbackArr = json.optJSONArray("fallbackGatewayUrls")
            val fallbacks = buildList {
                if (fallbackArr != null) {
                    for (i in 0 until fallbackArr.length()) {
                        val u = fallbackArr.optString(i).trim()
                        if (u.isNotEmpty()) add(u)
                    }
                }
            }
            ClientConfigResponse(
                success = json.optBoolean("success", true),
                gatewayUrl = json.optString("gatewayUrl", "").takeIf { it.isNotBlank() },
                fallbackGatewayUrls = fallbacks,
                serverUrl = json.optString("serverUrl", "").takeIf { it.isNotBlank() },
                s3Enabled = if (json.has("s3Enabled") && !json.isNull("s3Enabled")) json.optBoolean("s3Enabled") else null
            )
        }
    }

    suspend fun fetchBootstrapConfig(bootstrapUrl: String): ClientConfigResponse = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url(bootstrapUrl.trim())
            .get()
            .build()
        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            val json = JSONObject(text)
            val fallbackArr = json.optJSONArray("fallbackGatewayUrls")
            val fallbacks = buildList {
                if (fallbackArr != null) {
                    for (i in 0 until fallbackArr.length()) {
                        val u = fallbackArr.optString(i).trim()
                        if (u.isNotEmpty()) add(u)
                    }
                }
            }
            ClientConfigResponse(
                success = json.optBoolean("success", true),
                gatewayUrl = json.optString("gatewayUrl", "").takeIf { it.isNotBlank() },
                fallbackGatewayUrls = fallbacks,
                serverUrl = json.optString("serverUrl", "").takeIf { it.isNotBlank() },
                s3Enabled = if (json.has("s3Enabled") && !json.isNull("s3Enabled")) json.optBoolean("s3Enabled") else null
            )
        }
    }

    suspend fun fetchAllServerPhotos(
        sync: Boolean = true,
        bypassEtag: Boolean = false,
        onPageLoaded: ((photos: List<ServerPhoto>, trashCount: Int) -> Unit)? = null
    ): List<ServerPhoto> = withContext(Dispatchers.IO) {
        val cur = settings.current
        val scopeKey = "${cur.normalizedBaseUrl.orEmpty()}|${cur.apiKeyCacheScope}"
        val cachedLocal = LocalProxyStore.getInstance(context)
            .cachedPhotos(cur.normalizedBaseUrl, cur.apiKeyCacheScope)
        val savedEtag = SharedHttpClientPool.getSavedPhotosEtag(scopeKey)
        val conditionalEtag = if (!bypassEtag && savedEtag != null && cachedLocal.isNotEmpty() && savedEtag.second == cachedLocal.size) {
            savedEtag.first
        } else {
            null
        }

        val collected = mutableListOf<ServerPhoto>()
        val seenHashes = hashSetOf<String>()
        var offset = 0
        val pageSize = 300
        var firstPageEtag: String? = null
        var trashCount = 0

        while (true) {
            val syncParam = if (sync && offset == 0) "&sync=1" else ""
            val url = makeUrl("/api/photos?limit=$pageSize&offset=$offset$syncParam")
            val reqBuilder = Request.Builder()
                .url(url)
                .cacheControl(CacheControl.FORCE_NETWORK)
                .header("Cache-Control", "no-cache")
                .get()
                .applyAuth()
            if (offset == 0 && !conditionalEtag.isNullOrBlank()) {
                reqBuilder.header("If-None-Match", conditionalEtag)
            }
            var pageCount = 0
            var total = 0
            var serverHasMore: Boolean? = null
            var notModified = false

            client.newCall(reqBuilder.build()).execute().use { resp ->
                if (resp.code == 304) {
                    notModified = true
                    return@use
                }
                val text = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
                if (offset == 0) {
                    firstPageEtag = resp.header("ETag")
                }
                val json = JSONObject(text)
                total = json.optInt("total", 0)
                if (offset == 0 && json.has("trashCount")) {
                    trashCount = json.optInt("trashCount", 0)
                }
                serverHasMore = if (json.has("hasMore") && !json.isNull("hasMore")) json.optBoolean("hasMore") else null
                val pagePhotos = ServerPhoto.listFromJsonArray(json.optJSONArray("photos"))
                pageCount = pagePhotos.size
                for (item in pagePhotos) {
                    if (seenHashes.add(item.hash.lowercase())) {
                        collected.add(item)
                    }
                }
            }

            if (notModified) {
                return@withContext cachedLocal
            }

            if (pageCount > 0 && onPageLoaded != null) {
                onPageLoaded(collected.toList(), trashCount)
            }

            if (pageCount == 0) break
            offset += pageCount
            val hasMore = serverHasMore ?: (offset < total)
            if (!hasMore || offset >= total) break
        }
        firstPageEtag?.takeIf { it.isNotBlank() }?.let { etag ->
            SharedHttpClientPool.savePhotosEtag(scopeKey, etag, collected.size)
        }
        collected
    }

    private fun parseCheckResponse(json: JSONObject): CheckResponse = CheckResponse(
        success = json.optBoolean("success", true),
        exists = json.optBoolean("exists", false),
        isMaster = json.optBoolean("isMaster", false),
        isProxy = json.optBoolean("isProxy", false),
        hasProxy = json.optBoolean("hasProxy", false),
        proxySize = if (json.has("proxySize") && !json.isNull("proxySize")) json.optLong("proxySize") else null,
        isProtectedOriginal = json.optBoolean("isProtectedOriginal", false),
        keepOriginalOnDevice = json.optBoolean("keepOriginalOnDevice", false),
        canReplaceWithProxy = json.optBoolean("canReplaceWithProxy", false),
        masterHash = json.optString("masterHash").takeIf { it.isNotBlank() && !json.isNull("masterHash") },
        savedPath = json.optString("savedPath").takeIf { it.isNotBlank() && !json.isNull("savedPath") },
        originalName = json.optString("originalName").takeIf { it.isNotBlank() && !json.isNull("originalName") },
        originalFilename = json.optString("originalFilename").takeIf { it.isNotBlank() && !json.isNull("originalFilename") }
            ?: json.optString("originalName").takeIf { it.isNotBlank() && !json.isNull("originalName") },
        size = if (json.has("size") && !json.isNull("size")) json.optLong("size") else null,
        isLivePhoto = json.optBoolean("isLivePhoto", false),
        pairedVideoHash = json.optString("pairedVideoHash").takeIf { it.isNotBlank() && !json.isNull("pairedVideoHash") },
        isMotionPhoto = json.optBoolean("isMotionPhoto", false),
        motionPhotoFormat = json.optString("motionPhotoFormat").takeIf { it.isNotBlank() && !json.isNull("motionPhotoFormat") },
        assetRole = json.optString("assetRole").takeIf { it.isNotBlank() && !json.isNull("assetRole") },
        isTrashed = json.optBoolean("isTrashed", json.optBoolean("inTrash", false)),
        storageState = json.optString("storageState").takeIf { it.isNotBlank() && !json.isNull("storageState") },
        safeToDeleteLocal = json.optBoolean("safeToDeleteLocal", json.optBoolean("canDelete", true))
    )

    suspend fun checkHash(sha256: String): CheckResponse = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url(makeUrl("/api/check/$sha256"))
            .get()
            .applyAuth()
            .build()
        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            parseCheckResponse(JSONObject(text))
        }
    }

    private fun isRetryableStatusCode(code: Int): Boolean =
        code == 429 || (code >= 500 && code != 507)

    private fun retryDelayMs(attempt: Int, retryAfterHeader: String? = null): Long {
        val expMs = RETRY_BACKOFF_MS[attempt.coerceIn(0, RETRY_BACKOFF_MS.lastIndex)]
        val headerMs = retryAfterHeader?.trim()?.toDoubleOrNull()?.let { (it * 1000.0).toLong() } ?: 0L
        return maxOf(expMs, headerMs).coerceAtMost(30_000L)
    }

    private suspend fun executeJsonWithBackoff(request: Request): Pair<Int, String> {
        var lastError: Throwable? = null
        for (attempt in 0..RETRY_BACKOFF_MS.size) {
            currentCoroutineContext().ensureActive()
            try {
                client.newCall(request).execute().use { resp ->
                    val text = resp.body?.string().orEmpty()
                    if (isRetryableStatusCode(resp.code) && attempt < RETRY_BACKOFF_MS.size) {
                        delay(retryDelayMs(attempt, resp.header("Retry-After")))
                        return@use
                    }
                    if (!resp.isSuccessful) {
                        throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
                    }
                    return resp.code to text
                }
            } catch (apiErr: ApiHttpException) {
                if (!isRetryableStatusCode(apiErr.statusCode) || attempt >= RETRY_BACKOFF_MS.size) {
                    throw apiErr
                }
                lastError = apiErr
                delay(retryDelayMs(attempt))
            } catch (t: Throwable) {
                if (t is kotlinx.coroutines.CancellationException) throw t
                lastError = t
                if (attempt < RETRY_BACKOFF_MS.size) {
                    delay(retryDelayMs(attempt))
                } else {
                    throw t
                }
            }
        }
        throw lastError ?: IOException("Request failed after retries")
    }

    /**
     * Batch pre-check against `POST /api/upload/check-hashes` in chunks of 100.
     * Returns lowercased SHA-256 hashes already backed up on the server.
     */
    suspend fun checkExistingHashes(hashes: List<String>): Set<String> = withContext(Dispatchers.IO) {
        val cleaned = hashes
            .map { it.trim().lowercase(Locale.US) }
            .filter { it.length in 16..128 }
            .distinct()
        if (cleaned.isEmpty()) return@withContext emptySet()

        val existingSet = HashSet<String>()
        val jsonMediaType = "application/json; charset=utf-8".toMediaTypeOrNull()
        for (chunk in cleaned.chunked(100)) {
            currentCoroutineContext().ensureActive()
            val payload = JSONObject().apply {
                val arr = JSONArray()
                chunk.forEach { arr.put(it) }
                put("hashes", arr)
            }.toString()
            val req = Request.Builder()
                .url(makeUrl("/api/upload/check-hashes"))
                .post(payload.toRequestBody(jsonMediaType))
                .applyAuth()
                .build()
            val (_, text) = executeJsonWithBackoff(req)
            val json = JSONObject(text)
            val existingArr = json.optJSONArray("existing") ?: continue
            for (i in 0 until existingArr.length()) {
                val h = existingArr.optString(i).trim().lowercase(Locale.US)
                if (h.isNotEmpty()) existingSet.add(h)
            }
        }
        existingSet
    }

    suspend fun checkHashesBatch(
        hashes: List<String>,
        batchSize: Int = DEFAULT_CHECK_BATCH_SIZE
    ): Map<String, CheckResponse> = withContext(Dispatchers.IO) {
        val chunks = chunkHashesForBatchCheck(hashes, batchSize)
        if (chunks.isEmpty()) return@withContext emptyMap()

        val merged = mutableMapOf<String, CheckResponse>()
        val jsonMediaType = "application/json; charset=utf-8".toMediaTypeOrNull()
        for (chunk in chunks) {
            currentCoroutineContext().ensureActive()
            val payload = JSONObject().apply {
                val arr = org.json.JSONArray()
                chunk.forEach { arr.put(it) }
                put("hashes", arr)
            }.toString()
            val primaryReq = Request.Builder()
                .url(makeUrl("/api/check"))
                .post(payload.toRequestBody(jsonMediaType))
                .applyAuth()
                .build()
            val text = client.newCall(primaryReq).execute().use { resp ->
                val bodyText = resp.body?.string().orEmpty()
                if (resp.isSuccessful) {
                    bodyText
                } else if (resp.code == 400 || resp.code == 404) {
                    // Older backend fallback (`/api/check/batch`)
                    val fallbackReq = Request.Builder()
                        .url(makeUrl("/api/check/batch"))
                        .post(payload.toRequestBody(jsonMediaType))
                        .applyAuth()
                        .build()
                    client.newCall(fallbackReq).execute().use { fbResp ->
                        val fbText = fbResp.body?.string().orEmpty()
                        if (!fbResp.isSuccessful) {
                            throw ApiHttpException(fbResp.code, parseErrorMessage(fbResp.code, fbText), parseErrorCode(fbText))
                        }
                        fbText
                    }
                } else {
                    throw ApiHttpException(resp.code, parseErrorMessage(resp.code, bodyText), parseErrorCode(bodyText))
                }
            }
            val json = JSONObject(text)
            val resultsObj = json.optJSONObject("results") ?: continue
            val keys = resultsObj.keys()
            while (keys.hasNext()) {
                val key = keys.next()
                val itemObj = resultsObj.optJSONObject(key) ?: continue
                merged[key.lowercase(Locale.US)] = parseCheckResponse(itemObj)
            }
        }
        merged
    }

    private fun chunkResumePrefs() =
        context.applicationContext.getSharedPreferences(CHUNK_RESUME_PREFS, Context.MODE_PRIVATE)

    private fun loadChunkResumeId(key: String): String? =
        chunkResumePrefs().getString(key, null)?.takeIf { it.isNotBlank() }

    private fun saveChunkResumeId(key: String, uploadId: String?) {
        val prefs = chunkResumePrefs()
        val editor = prefs.edit()
        if (uploadId.isNullOrBlank()) {
            editor.remove(key)
        } else {
            if (prefs.all.size > 64) {
                editor.clear()
            }
            editor.putString(key, uploadId)
        }
        editor.apply()
    }

    private fun readFileSlice(file: File, offset: Long, length: Int): ByteArray {
        val buf = ByteArray(length)
        RandomAccessFile(file, "r").use { raf ->
            raf.seek(offset)
            raf.readFully(buf, 0, length)
        }
        return buf
    }

    private fun sha256Hex(bytes: ByteArray): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
        val sb = StringBuilder(digest.size * 2)
        for (b in digest) {
            sb.append(String.format(Locale.US, "%02x", b))
        }
        return sb.toString()
    }

    suspend fun uploadMasterDirect(
        file: File,
        filename: String,
        mimeType: String,
        createdAtMs: Long?,
        expectedSha256: String,
        gpsLat: Double? = null,
        gpsLng: Double? = null,
        isMotionPhoto: Boolean = false,
        motionPhotoFormat: String? = null,
        onProgress: ((Double) -> Unit)? = null
    ): UploadConfirmResponse = withContext(Dispatchers.IO) {
        val fileSize = file.length()
        if (fileSize >= CHUNKED_UPLOAD_THRESHOLD_BYTES) {
            try {
                return@withContext uploadMasterChunked(
                    file = file,
                    fileSize = fileSize,
                    filename = filename,
                    mimeType = mimeType,
                    createdAtMs = createdAtMs,
                    expectedSha256 = expectedSha256,
                    gpsLat = gpsLat,
                    gpsLng = gpsLng,
                    isMotionPhoto = isMotionPhoto,
                    motionPhotoFormat = motionPhotoFormat,
                    onProgress = onProgress
                )
            } catch (apiErr: ApiHttpException) {
                // Gracefully fall back to single-stream POST /api/upload only if an older server lacks chunked endpoints
                if (apiErr.statusCode != 404 && apiErr.statusCode != 501) {
                    throw apiErr
                }
            }
        }

        val encodedName = URLEncoder.encode(filename, "UTF-8").replace("+", "%20")
        val builder = Request.Builder()
            .url(makeUrl("/api/upload"))
            .applyAuth()
            .header("Content-Type", mimeType)
            .header("X-File-Name", encodedName)
            .header("X-File-Sha256", expectedSha256)
            .header("X-Verify-Checksum", "strict")

        if (createdAtMs != null && createdAtMs > 0L) {
            val iso = DateTimeFormatter.ISO_OFFSET_DATE_TIME.format(
                Instant.ofEpochMilli(createdAtMs).atZone(java.time.ZoneId.systemDefault())
            )
            builder.header("X-Photo-Date", iso)
            builder.header("X-Photo-Created-At", Instant.ofEpochMilli(createdAtMs).toString())
        }
        if (gpsLat != null && gpsLng != null) {
            builder.header("X-GPS-Lat", gpsLat.toString())
            builder.header("X-GPS-Lng", gpsLng.toString())
        }
        if (isMotionPhoto) {
            builder.header("X-Is-Motion-Photo", "1")
            if (!motionPhotoFormat.isNullOrBlank()) {
                builder.header("X-Motion-Photo-Format", motionPhotoFormat)
            }
        }

        val body = StreamingFileRequestBody(file, mimeType.toMediaTypeOrNull(), onProgress)
        builder.post(body)

        client.newCall(builder.build()).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            val parsed = parseUploadConfirm(JSONObject(text))
            ensureChecksumConfirmed(parsed, expectedSha256)
            parsed
        }
    }

    /**
     * Resumable 5 MB chunked uploader (`/api/upload/chunked/init|part/:idx|complete`) for large 4K videos & RAWs.
     * Survives reverse-proxy timeouts, Cloudflare 100 MB caps, and brief Wi-Fi/5G drops without restarting from 0%.
     */
    suspend fun uploadMasterChunked(
        file: File,
        fileSize: Long,
        filename: String,
        mimeType: String,
        createdAtMs: Long?,
        expectedSha256: String,
        gpsLat: Double? = null,
        gpsLng: Double? = null,
        isMotionPhoto: Boolean = false,
        motionPhotoFormat: String? = null,
        onProgress: ((Double) -> Unit)? = null
    ): UploadConfirmResponse = withContext(Dispatchers.IO) {
        val resumeKey = "$filename|$fileSize|${expectedSha256.lowercase(Locale.US)}"
        val savedUploadId = loadChunkResumeId(resumeKey)

        // 1. Initialize or resume chunked upload session
        val initPayload = JSONObject().apply {
            put("fileName", filename)
            put("mimeType", mimeType)
            put("fileSize", fileSize)
            put("chunkSize", CHUNKED_UPLOAD_PART_BYTES)
            put("expectedHash", expectedSha256)
            put("strictChecksum", true)
            if (createdAtMs != null && createdAtMs > 0L) {
                val isoLocal = DateTimeFormatter.ISO_OFFSET_DATE_TIME.format(
                    Instant.ofEpochMilli(createdAtMs).atZone(java.time.ZoneId.systemDefault())
                )
                put("photoDate", isoLocal)
                put("createdAt", isoLocal)
            }
            if (gpsLat != null && gpsLng != null) {
                put("gpsLat", gpsLat)
                put("gpsLng", gpsLng)
            }
            if (!savedUploadId.isNullOrBlank()) {
                put("resumeUploadId", savedUploadId)
            }
        }
        val initReq = Request.Builder()
            .url(makeUrl("/api/upload/chunked/init"))
            .applyAuth()
            .post(initPayload.toString().toRequestBody("application/json; charset=utf-8".toMediaTypeOrNull()))
            .build()

        val initJson = client.newCall(initReq).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            JSONObject(text)
        }
        if (!initJson.optBoolean("success", false)) {
            throw ApiHttpException(500, initJson.optString("error", "Chunked upload init failed"))
        }

        if (initJson.optBoolean("alreadyExists", false)) {
            saveChunkResumeId(resumeKey, null)
            onProgress?.invoke(1.0)
            val existing = parseUploadConfirm(initJson)
            ensureChecksumConfirmed(existing, expectedSha256)
            return@withContext existing
        }

        val uploadId = initJson.optString("uploadId").takeIf { it.isNotBlank() }
            ?: throw IOException("Server did not return uploadId for chunked upload")
        val chunkSize = initJson.optInt("chunkSize", CHUNKED_UPLOAD_PART_BYTES).coerceAtLeast(256 * 1024)
        val totalChunks = initJson.optInt("totalChunks", 0)
        if (totalChunks <= 0) throw IOException("Invalid totalChunks returned by server")

        saveChunkResumeId(resumeKey, uploadId)

        val uploadedSet = HashSet<Int>()
        val uploadedArr = initJson.optJSONArray("uploadedChunks")
        if (uploadedArr != null) {
            for (i in 0 until uploadedArr.length()) {
                uploadedSet.add(uploadedArr.optInt(i, -1))
            }
        }

        var initialDone = 0L
        val pendingIndices = ArrayList<Int>(totalChunks)
        for (idx in 0 until totalChunks) {
            val start = idx.toLong() * chunkSize.toLong()
            val end = minOf(fileSize, start + chunkSize.toLong())
            if (uploadedSet.contains(idx)) {
                initialDone += (end - start)
            } else {
                pendingIndices.add(idx)
            }
        }

        val completedBytes = AtomicLong(initialDone)
        if (initialDone > 0L && fileSize > 0L) {
            onProgress?.invoke((initialDone.toDouble() / fileSize.toDouble()).coerceIn(0.0, 0.99))
        }

        // 2. Upload remaining 5 MB parts (2 parallel workers, per-part SHA-256 + retry/backoff)
        val encodedUploadId = URLEncoder.encode(uploadId, "UTF-8").replace("+", "%20")
        val partSemaphore = Semaphore(2)
        val octetMediaType = "application/octet-stream".toMediaTypeOrNull()

        coroutineScope {
            pendingIndices.map { idx ->
                async(Dispatchers.IO) {
                    partSemaphore.withPermit {
                        ensureActive()
                        val offset = idx.toLong() * chunkSize.toLong()
                        val length = minOf(chunkSize.toLong(), fileSize - offset).toInt()
                        val slice = readFileSlice(file, offset, length)
                        val chunkSha = sha256Hex(slice)
                        val partUrl = makeUrl("/api/upload/chunked/$encodedUploadId/part/$idx")

                        var lastError: Throwable? = null
                        for (attempt in 0 until 4) {
                            ensureActive()
                            val partReq = Request.Builder()
                                .url(partUrl)
                                .applyAuth()
                                .header("X-Chunk-Sha256", chunkSha)
                                .put(slice.toRequestBody(octetMediaType))
                                .build()
                            try {
                                client.newCall(partReq).execute().use { resp ->
                                    val bodyText = resp.body?.string().orEmpty()
                                    if ((resp.code == 429 || resp.code == 502 || resp.code == 503) && attempt < 3) {
                                        val retrySec = resp.header("Retry-After")?.toDoubleOrNull()
                                            ?: ((attempt + 1) * 1.5)
                                        delay((retrySec.coerceIn(0.8, 20.0) * 1000.0).toLong())
                                        return@use
                                    }
                                    if (!resp.isSuccessful) {
                                        throw ApiHttpException(resp.code, parseErrorMessage(resp.code, bodyText))
                                    }
                                    val done = completedBytes.addAndGet(length.toLong())
                                    if (fileSize > 0L) {
                                        onProgress?.invoke((done.toDouble() / fileSize.toDouble()).coerceIn(0.0, 0.99))
                                    }
                                    return@withPermit
                                }
                            } catch (apiErr: ApiHttpException) {
                                if (apiErr.statusCode == 507 ||
                                    (apiErr.statusCode in 400..499 && apiErr.statusCode != 429 && apiErr.statusCode != 408)
                                ) {
                                    throw apiErr
                                }
                                lastError = apiErr
                                if (attempt < 3) delay(((attempt + 1) * 1200L))
                            } catch (t: Throwable) {
                                if (t is kotlinx.coroutines.CancellationException) throw t
                                lastError = t
                                if (attempt < 3) delay(((attempt + 1) * 1200L))
                            }
                        }
                        throw lastError ?: IOException("Chunk $idx upload failed")
                    }
                }
            }.awaitAll()
        }

        // 3. Finalize & verify full-file SHA-256 on server
        val completePayload = JSONObject().apply {
            put("expectedHash", expectedSha256)
            put("strictChecksum", true)
            if (isMotionPhoto) {
                put("isMotionPhoto", true)
                if (!motionPhotoFormat.isNullOrBlank()) put("motionPhotoFormat", motionPhotoFormat)
            }
        }
        val completeReq = Request.Builder()
            .url(makeUrl("/api/upload/chunked/$encodedUploadId/complete"))
            .applyAuth()
            .header("X-Upload-Source", "chunked-android")
            .post(completePayload.toString().toRequestBody("application/json; charset=utf-8".toMediaTypeOrNull()))
            .build()

        client.newCall(completeReq).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            val parsed = parseUploadConfirm(JSONObject(text))
            ensureChecksumConfirmed(parsed, expectedSha256)
            saveChunkResumeId(resumeKey, null)
            onProgress?.invoke(1.0)
            parsed
        }
    }

    /**
     * Direct-to-S3 Multipart Upload (`/api/upload/multipart/init|part-urls|complete|abort`) for large files (> 50 MB).
     * Streams 16 MB parts directly from `RandomAccessFile` / `FileChannel` (64 KB buffer, zero full-file RAM buffering)
     * with bounded 3-way part concurrency, exponential backoff (2s, 4s, 8s), ETag capture, and `/abort` on failure.
     */
    suspend fun uploadMasterMultipartS3(
        file: File,
        filename: String,
        mimeType: String,
        createdAtMs: Long?,
        expectedSha256: String,
        gpsLat: Double? = null,
        gpsLng: Double? = null,
        isMotionPhoto: Boolean = false,
        motionPhotoFormat: String? = null,
        onProgress: ((Double) -> Unit)? = null
    ): UploadConfirmResponse = withContext(Dispatchers.IO) {
        val fileSize = file.length()
        if (fileSize <= 0L) throw IOException("Cannot upload empty file: $filename")

        val jsonMediaType = "application/json; charset=utf-8".toMediaTypeOrNull()
        val octetMediaType = "application/octet-stream".toMediaTypeOrNull()
        val dateStr = if (createdAtMs != null && createdAtMs > 0L) {
            DateTimeFormatter.ISO_OFFSET_DATE_TIME.format(
                Instant.ofEpochMilli(createdAtMs).atZone(java.time.ZoneId.systemDefault())
            )
        } else {
            ""
        }

        // 1. Initialize S3 Multipart Upload session on backend
        val initPayload = JSONObject().apply {
            put("hash", expectedSha256.lowercase(Locale.US))
            put("filename", filename)
            put("sizeBytes", fileSize)
            put("mimeType", mimeType)
            if (dateStr.isNotEmpty()) {
                put("capturedAt", dateStr)
                put("createdAt", dateStr)
            }
            if (gpsLat != null && gpsLng != null) {
                put("gpsLat", gpsLat)
                put("gpsLng", gpsLng)
            }
            if (isMotionPhoto) {
                put("isMotionPhoto", true)
                if (!motionPhotoFormat.isNullOrBlank()) put("motionPhotoFormat", motionPhotoFormat)
            }
        }.toString()

        val initReq = Request.Builder()
            .url(makeUrl("/api/upload/multipart/init"))
            .applyAuth()
            .post(initPayload.toRequestBody(jsonMediaType))
            .build()
        val (_, initText) = executeJsonWithBackoff(initReq)
        val initJson = JSONObject(initText)
        if (!initJson.optBoolean("success", false)) {
            throw ApiHttpException(500, initJson.optString("error", "Multipart upload init failed"))
        }

        if (initJson.optBoolean("alreadyExists", false)) {
            onProgress?.invoke(1.0)
            val existing = parseUploadConfirm(initJson)
            ensureChecksumConfirmed(existing, expectedSha256)
            return@withContext existing
        }

        val uploadId = initJson.optString("uploadId").takeIf { it.isNotBlank() }
            ?: throw IOException("Server did not return uploadId for S3 multipart upload")
        val partSize = initJson.optInt("partSizeBytes", S3_MULTIPART_PART_BYTES).coerceAtLeast(5 * 1024 * 1024)
        val totalParts = initJson.optInt(
            "totalParts",
            ((fileSize + partSize.toLong() - 1L) / partSize.toLong()).toInt()
        ).coerceAtLeast(1)

        try {
            // 2. Request presigned part URLs in batches of up to 20
            val presignedParts = ArrayList<Pair<Int, String>>(totalParts)
            var nextPart = 1
            while (nextPart <= totalParts) {
                currentCoroutineContext().ensureActive()
                val batchEnd = minOf(totalParts, nextPart + 19)
                val partNumbersArr = JSONArray()
                for (p in nextPart..batchEnd) partNumbersArr.put(p)
                val expectedBatchCount = batchEnd - nextPart + 1
                nextPart = batchEnd + 1

                val urlPayload = JSONObject().apply {
                    put("uploadId", uploadId)
                    put("partNumbers", partNumbersArr)
                }.toString()
                val urlReq = Request.Builder()
                    .url(makeUrl("/api/upload/multipart/part-urls"))
                    .applyAuth()
                    .post(urlPayload.toRequestBody(jsonMediaType))
                    .build()
                val (_, urlText) = executeJsonWithBackoff(urlReq)
                val urlJson = JSONObject(urlText)
                val urlsArr = urlJson.optJSONArray("urls")
                    ?: throw IOException("Missing urls array in multipart part-urls response")
                if (urlsArr.length() != expectedBatchCount) {
                    throw IOException("Unexpected multipart part-urls count")
                }
                for (i in 0 until urlsArr.length()) {
                    val item = urlsArr.getJSONObject(i)
                    val pNum = item.optInt("partNumber", 0)
                    val pUrl = item.optString("url").takeIf { it.isNotBlank() }
                        ?: throw IOException("Missing URL for multipart part $pNum")
                    presignedParts.add(pNum to pUrl)
                }
            }

            // 3. Stream 16 MB parts via RandomAccessFile/FileChannel with up to 3 concurrent parts & backoff
            val completedBytes = AtomicLong(0L)
            val partSemaphore = Semaphore(S3_MULTIPART_MAX_CONCURRENT_PARTS)
            val completedParts: List<Pair<Int, String>> = coroutineScope {
                presignedParts.map { (partNumber, putUrl) ->
                    async(Dispatchers.IO) {
                        partSemaphore.withPermit {
                            currentCoroutineContext().ensureActive()
                            val offset = (partNumber - 1).toLong() * partSize.toLong()
                            val length = minOf(partSize.toLong(), fileSize - offset)
                            if (length <= 0L) throw IOException("Invalid multipart slice length for part $partNumber")

                            var lastError: Throwable? = null
                            for (attempt in 0..RETRY_BACKOFF_MS.size) {
                                currentCoroutineContext().ensureActive()
                                val partBody = StreamingFileSliceRequestBody(file, offset, length, octetMediaType)
                                val partReq = Request.Builder()
                                    .url(putUrl)
                                    .put(partBody)
                                    .build()
                                try {
                                    client.newCall(partReq).execute().use { resp ->
                                        val bodyText = resp.body?.string().orEmpty()
                                        if (isRetryableStatusCode(resp.code) && attempt < RETRY_BACKOFF_MS.size) {
                                            delay(retryDelayMs(attempt, resp.header("Retry-After")))
                                            return@use
                                        }
                                        if (!resp.isSuccessful) {
                                            throw ApiHttpException(resp.code, parseErrorMessage(resp.code, bodyText))
                                        }
                                        val eTag = resp.header("ETag")?.trim()?.takeIf { it.isNotEmpty() }
                                            ?: throw IOException("Missing ETag header for multipart part $partNumber")
                                        val done = completedBytes.addAndGet(length)
                                        onProgress?.invoke((done.toDouble() / fileSize.toDouble()).coerceIn(0.0, 0.99))
                                        return@withPermit partNumber to eTag
                                    }
                                } catch (apiErr: ApiHttpException) {
                                    if (!isRetryableStatusCode(apiErr.statusCode) || attempt >= RETRY_BACKOFF_MS.size) {
                                        throw apiErr
                                    }
                                    lastError = apiErr
                                    delay(retryDelayMs(attempt))
                                } catch (t: Throwable) {
                                    if (t is kotlinx.coroutines.CancellationException) throw t
                                    lastError = t
                                    if (attempt < RETRY_BACKOFF_MS.size) {
                                        delay(retryDelayMs(attempt))
                                    } else {
                                        throw t
                                    }
                                }
                            }
                            throw lastError ?: IOException("Multipart part $partNumber failed")
                        }
                    }
                }.awaitAll()
            }.sortedBy { it.first }

            // 4. Finalize multipart upload on backend
            val partsArr = JSONArray()
            for ((partNumber, eTag) in completedParts) {
                partsArr.put(
                    JSONObject().apply {
                        put("PartNumber", partNumber)
                        put("ETag", eTag)
                    }
                )
            }
            val completePayload = JSONObject().apply {
                put("uploadId", uploadId)
                put("parts", partsArr)
            }.toString()
            val completeReq = Request.Builder()
                .url(makeUrl("/api/upload/multipart/complete"))
                .applyAuth()
                .post(completePayload.toRequestBody(jsonMediaType))
                .build()
            val (_, completeText) = executeJsonWithBackoff(completeReq)
            val parsed = parseUploadConfirm(JSONObject(completeText))
            ensureChecksumConfirmed(parsed, expectedSha256)
            onProgress?.invoke(1.0)
            parsed
        } catch (t: Throwable) {
            abortMultipartUploadS3(uploadId)
            throw t
        }
    }

    private fun abortMultipartUploadS3(uploadId: String) {
        if (uploadId.isBlank()) return
        runCatching {
            val payload = JSONObject().apply { put("uploadId", uploadId) }.toString()
            val req = Request.Builder()
                .url(makeUrl("/api/upload/multipart/abort"))
                .applyAuth()
                .post(payload.toRequestBody("application/json; charset=utf-8".toMediaTypeOrNull()))
                .build()
            client.newCall(req).execute().close()
        }
    }

    suspend fun uploadMasterPresigned(
        file: File,
        filename: String,
        mimeType: String,
        createdAtMs: Long?,
        expectedSha256: String,
        gpsLat: Double? = null,
        gpsLng: Double? = null,
        isMotionPhoto: Boolean = false,
        motionPhotoFormat: String? = null,
        onProgress: ((Double) -> Unit)? = null
    ): UploadConfirmResponse = withContext(Dispatchers.IO) {
        val dateStr = if (createdAtMs != null && createdAtMs > 0L) {
            DateTimeFormatter.ISO_OFFSET_DATE_TIME.format(
                Instant.ofEpochMilli(createdAtMs).atZone(java.time.ZoneId.systemDefault())
            )
        } else {
            ""
        }
        val presignPayload = JSONObject().apply {
            put("fileName", filename)
            put("mimeType", mimeType)
            put("photoDate", dateStr)
            put("createdAt", dateStr)
            put("expectedHash", expectedSha256)
            put("fileSize", file.length())
            if (gpsLat != null && gpsLng != null) {
                put("gpsLat", gpsLat)
                put("gpsLng", gpsLng)
            }
            if (isMotionPhoto) {
                put("isMotionPhoto", true)
                if (!motionPhotoFormat.isNullOrBlank()) put("motionPhotoFormat", motionPhotoFormat)
            }
        }.toString()

        val presignReq = Request.Builder()
            .url(makeUrl("/api/upload/presign"))
            .applyAuth()
            .post(presignPayload.toRequestBody("application/json; charset=utf-8".toMediaTypeOrNull()))
            .build()

        val (_, presignText) = executeJsonWithBackoff(presignReq)
        val presignJson = JSONObject(presignText)

        if (presignJson.optBoolean("alreadyExists", false)) {
            val existing = UploadConfirmResponse(
                success = true,
                canDelete = true,
                checksumVerified = presignJson.optBoolean("checksumVerified", true),
                canReplaceWithProxy = presignJson.optBoolean("canReplaceWithProxy", true),
                serverSha256 = presignJson.optString("serverSha256").takeIf { it.isNotBlank() },
                hash = presignJson.optString("serverSha256").takeIf { it.isNotBlank() },
                savedPath = null,
                error = null
            )
            ensureChecksumConfirmed(existing, expectedSha256)
            return@withContext existing
        }

        val uploadUrl = presignJson.optString("uploadUrl").takeIf { it.isNotBlank() }
            ?: throw IOException("Missing S3 presign uploadUrl")
        val objectKey = presignJson.optString("objectKey").takeIf { it.isNotBlank() }
            ?: throw IOException("Missing S3 presign objectKey")

        var lastPutErr: Throwable? = null
        var putSucceeded = false
        for (attempt in 0..RETRY_BACKOFF_MS.size) {
            currentCoroutineContext().ensureActive()
            val putReq = Request.Builder()
                .url(uploadUrl)
                .put(StreamingFileRequestBody(file, mimeType.toMediaTypeOrNull(), onProgress))
                .build()
            try {
                client.newCall(putReq).execute().use { resp ->
                    val text = resp.body?.string().orEmpty()
                    if (isRetryableStatusCode(resp.code) && attempt < RETRY_BACKOFF_MS.size) {
                        onProgress?.invoke(0.0)
                        delay(retryDelayMs(attempt, resp.header("Retry-After")))
                        return@use
                    }
                    if (!resp.isSuccessful) {
                        throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
                    }
                    putSucceeded = true
                }
                if (putSucceeded) break
            } catch (apiErr: ApiHttpException) {
                if (!isRetryableStatusCode(apiErr.statusCode) || attempt >= RETRY_BACKOFF_MS.size) {
                    throw apiErr
                }
                lastPutErr = apiErr
                onProgress?.invoke(0.0)
                delay(retryDelayMs(attempt))
            } catch (t: Throwable) {
                if (t is kotlinx.coroutines.CancellationException) throw t
                lastPutErr = t
                if (attempt < RETRY_BACKOFF_MS.size) {
                    onProgress?.invoke(0.0)
                    delay(retryDelayMs(attempt))
                } else {
                    throw t
                }
            }
        }
        if (!putSucceeded) {
            throw lastPutErr ?: IOException("Presigned S3 upload failed")
        }

        val confirmPayload = JSONObject().apply {
            put("objectKey", objectKey)
            put("expectedHash", expectedSha256)
            put("fileName", filename)
            put("photoDate", dateStr)
            put("createdAt", dateStr)
            if (gpsLat != null && gpsLng != null) {
                put("gpsLat", gpsLat)
                put("gpsLng", gpsLng)
            }
            if (isMotionPhoto) {
                put("isMotionPhoto", true)
                if (!motionPhotoFormat.isNullOrBlank()) put("motionPhotoFormat", motionPhotoFormat)
            }
        }.toString()

        val confirmReq = Request.Builder()
            .url(makeUrl("/api/upload/confirm"))
            .applyAuth()
            .post(confirmPayload.toRequestBody("application/json; charset=utf-8".toMediaTypeOrNull()))
            .build()

        val (_, confirmText) = executeJsonWithBackoff(confirmReq)
        val parsed = parseUploadConfirm(JSONObject(confirmText))
        ensureChecksumConfirmed(parsed, expectedSha256)
        parsed
    }

    suspend fun registerProxy(
        masterHash: String,
        proxyHash: String,
        assetId: String,
        proxyFile: File? = null,
        proxyFormat: String = "jpeg",
        videoProxyFile: File? = null,
        deviceProxySize: Long? = null
    ) = withContext(Dispatchers.IO) {
        val effectiveDeviceProxySize = deviceProxySize
            ?: videoProxyFile?.takeIf { it.exists() }?.length()
            ?: proxyFile?.takeIf { it.exists() }?.length()
        val payload = JSONObject().apply {
            put("masterHash", masterHash)
            put("proxyHash", proxyHash)
            put("assetId", assetId)
            put("proxyFormat", proxyFormat)
            if (effectiveDeviceProxySize != null && effectiveDeviceProxySize >= 0L) {
                put("deviceProxySize", effectiveDeviceProxySize)
            }
            if (proxyFile != null && proxyFile.exists()) {
                put("proxyBase64", Base64.encodeToString(proxyFile.readBytes(), Base64.NO_WRAP))
            }
        }

        val req = Request.Builder()
            .url(makeUrl("/api/proxy/register"))
            .applyAuth()
            .post(payload.toString().toRequestBody("application/json; charset=utf-8".toMediaTypeOrNull()))
            .build()

        var updatedStorage: ServerStorageInfo? = null
        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            updatedStorage = runCatching {
                ServerStorageInfo.fromJson(JSONObject(text).optJSONObject("storage"))
            }.getOrNull()
        }

        if (videoProxyFile != null && videoProxyFile.exists()) {
            try {
                uploadVideoProxyBinary(masterHash, proxyHash, assetId, videoProxyFile)
            } catch (err: ApiHttpException) {
                if (err.statusCode == 404 && videoProxyFile.length() in 1L..(25L * 1024L * 1024L)) {
                    payload.put(
                        "videoProxyBase64",
                        Base64.encodeToString(videoProxyFile.readBytes(), Base64.NO_WRAP)
                    )
                    val fallbackReq = Request.Builder()
                        .url(makeUrl("/api/proxy/register"))
                        .applyAuth()
                        .post(payload.toString().toRequestBody("application/json; charset=utf-8".toMediaTypeOrNull()))
                        .build()
                    client.newCall(fallbackReq).execute().use { resp ->
                        val text = resp.body?.string().orEmpty()
                        if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
                        val fallbackStorage = runCatching {
                            ServerStorageInfo.fromJson(JSONObject(text).optJSONObject("storage"))
                        }.getOrNull()
                        if (fallbackStorage != null) updatedStorage = fallbackStorage
                    }
                } else {
                    throw err
                }
            }
        }
        updatedStorage?.let { settings.updateServerStorage(it) }
        updatedStorage
    }

    private fun uploadVideoProxyBinary(
        masterHash: String,
        proxyHash: String,
        assetId: String,
        videoProxyFile: File
    ) {
        val builder = Request.Builder()
            .url(makeUrl("/api/proxy/$masterHash/video"))
            .applyAuth()
            .header("Content-Type", "video/mp4")
            .header("X-Proxy-Hash", proxyHash)
        if (assetId.isNotBlank()) {
            builder.header("X-Asset-Id", assetId)
        }
        builder.post(StreamingFileRequestBody(videoProxyFile, "video/mp4".toMediaTypeOrNull(), null))
        client.newCall(builder.build()).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
        }
    }

    suspend fun createAndRegisterProxy(photo: ServerPhoto): ServerPhoto {
        val current = settings.current
        val serverUpdated = runCatching { generateProxyOnServer(photo) }.getOrNull()
        if (serverUpdated != null) {
            runCatching {
                val previewBytes = downloadPhotoPreviewData(serverUpdated.hash)
                if (previewBytes.isNotEmpty()) {
                    LocalProxyStore.getInstance(context).cacheDownloadedPreviewData(previewBytes, serverUpdated.hash)
                }
            }
            LocalProxyStore.getInstance(context).updatePhoto(
                serverUpdated,
                current.normalizedBaseUrl,
                current.apiKeyCacheScope,
                notify = false
            )
            return serverUpdated
        }

        val masterFile = downloadMasterToTempFile(photo.hash, photo.originalName)
        var proxyFile: File? = null
        var posterFile: File? = null
        try {
            val generated = if (photo.isVideo) {
                ProxyGenerator.createVideoProxy(
                    context = context,
                    masterFile = masterFile,
                    maxPixelSize = current.proxyMaxPixelSize,
                    quality = current.proxyQuality,
                    masterHash = photo.hash
                )
            } else {
                ProxyGenerator.createImageProxy(
                    context = context,
                    masterFile = masterFile,
                    format = current.proxyFormat,
                    maxPixelSize = current.proxyMaxPixelSize,
                    quality = current.proxyQuality,
                    masterHash = photo.hash
                )
            }
            proxyFile = generated.file
            posterFile = generated.posterFile

            val previewFile = if (photo.isVideo) generated.posterFile else generated.file
            val previewFmt = if (photo.isVideo) "jpeg" else "jpeg"
            val videoProxy = if (photo.isVideo) generated.file else null

            registerProxy(
                masterHash = photo.hash,
                proxyHash = generated.sha256,
                assetId = "",
                proxyFile = previewFile,
                proxyFormat = previewFmt,
                videoProxyFile = videoProxy
            )

            val store = LocalProxyStore.getInstance(context)
            if (previewFile != null) store.copyPreviewFile(previewFile, photo.hash)
            if (photo.isVideo) store.copyVideoProxy(generated.file, photo.hash)

            val posterBytes = previewFile?.takeIf { it.exists() }?.length()
            val updated = photo.copy(
                hasProxy = true,
                hasPreview = previewFile != null,
                proxyHash = generated.sha256,
                proxySize = if (photo.isVideo) posterBytes else generated.sizeBytes,
                hasVideoProxy = if (photo.isVideo) true else photo.hasVideoProxy,
                videoProxySize = if (photo.isVideo) generated.sizeBytes else photo.videoProxySize
            )
            store.updatePhoto(updated, current.normalizedBaseUrl, current.apiKeyCacheScope, notify = false)
            return updated
        } finally {
            masterFile.delete()
            ProxyGenerator.cleanupTempFile(proxyFile)
            ProxyGenerator.cleanupTempFile(posterFile)
        }
    }

    private suspend fun generateProxyOnServer(photo: ServerPhoto): ServerPhoto = withContext(Dispatchers.IO) {
        val current = settings.current
        val body = JSONObject().apply {
            put("masterHash", photo.hash)
            put("maxPixelSize", current.proxyMaxPixelSize)
            put("quality", current.proxyQuality.toDouble())
        }.toString()

        val req = Request.Builder()
            .url(makeUrl("/api/proxy/generate"))
            .applyAuth()
            .post(body.toRequestBody("application/json; charset=utf-8".toMediaTypeOrNull()))
            .build()

        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            val json = JSONObject(text)
            val photoJson = json.optJSONObject("photo")
            if (!json.optBoolean("success", false) || photoJson == null) {
                throw IOException("Invalid proxy generate response")
            }
            ServerPhoto.fromJson(photoJson)
        }
    }

    private suspend fun <T> withMediaProxyFallback(block: suspend (forceProxy: Boolean) -> T): T {
        if (shouldUseProxyFallbackForMedia()) {
            return block(true)
        }
        return try {
            val result = block(false)
            recordDirectS3Success()
            result
        } catch (err: Throwable) {
            if (!shouldRetryWithProxyFallback(err)) throw err
            recordDirectS3Failure()
            currentCoroutineContext().ensureActive()
            block(true)
        }
    }

    suspend fun downloadPhotoPreviewData(hash: String, size: String? = null): ByteArray = withContext(Dispatchers.IO) {
        withMediaProxyFallback { forceProxy ->
            val basePath = if (size == "thumb") "/api/photo/$hash/preview?size=thumb" else "/api/photo/$hash/preview"
            val finalPath = if (forceProxy) appendProxyQuery(basePath) else basePath
            var attempt = 0
            val maxRetries = 2
            while (true) {
                try {
                    val builder = Request.Builder()
                        .url(makeUrl(finalPath))
                        .get()
                        .applyAuth()
                    if (size == "thumb") {
                        // Request compact 360px SSD-cached WebP (Android BitmapFactory decodes WebP natively) with JPEG fallback
                        builder.header("Accept", "image/webp,image/jpeg,image/*;q=0.8")
                    }
                    client.newCall(builder.build()).execute().use { resp ->
                        if (!resp.isSuccessful) {
                            val errText = resp.body?.string().orEmpty()
                            val ex = ApiHttpException(resp.code, parseErrorMessage(resp.code, errText))
                            if (resp.code in setOf(502, 503, 504) && attempt < maxRetries) {
                                attempt += 1
                                kotlinx.coroutines.delay(if (attempt == 1) 350L else 900L)
                                continue
                            }
                            throw ex
                        }
                        return@withMediaProxyFallback resp.body?.bytes() ?: ByteArray(0)
                    }
                } catch (io: IOException) {
                    if (attempt < maxRetries) {
                        attempt += 1
                        kotlinx.coroutines.delay(if (attempt == 1) 350L else 900L)
                        continue
                    }
                    throw io
                }
            }
            @Suppress("UNREACHABLE_CODE")
            ByteArray(0)
        }
    }

    data class DownloadedFileResult(
        val file: File,
        val suggestedFilename: String,
        val bytesWritten: Long
    )

    suspend fun lookupPhotoByHashPrefix(rawPrefix: String): ServerPhoto? = withContext(Dispatchers.IO) {
        val cleanPrefix = rawPrefix.trim().lowercase().filter { it in '0'..'9' || it in 'a'..'f' }
        if (cleanPrefix.length < 8) return@withContext null

        val url = makeUrl("/api/photos?prefix=$cleanPrefix&limit=50&offset=0")
        val req = Request.Builder().url(url).get().applyAuth().build()
        var pagePhotos: List<ServerPhoto> = emptyList()
        var hasMore = false

        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            val json = JSONObject(text)
            pagePhotos = ServerPhoto.listFromJsonArray(json.optJSONArray("photos"))
            val total = json.optInt("total", pagePhotos.size)
            hasMore = if (json.has("hasMore") && !json.isNull("hasMore")) {
                json.optBoolean("hasMore")
            } else {
                pagePhotos.size < total
            }
        }

        val directMatch = pagePhotos.firstOrNull { it.hash.startsWith(cleanPrefix, ignoreCase = true) }
        if (directMatch != null || !hasMore) {
            return@withContext directMatch
        }

        // Fallback for older server instances that ignore ?prefix=.
        fetchAllServerPhotos(sync = true).firstOrNull { it.hash.startsWith(cleanPrefix, ignoreCase = true) }
    }

    private class SegmentedFallbackException : Exception()

    suspend fun downloadMasterToTempFile(
        hash: String,
        preferredFilename: String? = null,
        expectedSizeBytes: Long? = null,
        isVideo: Boolean = false,
        allowParallelRanges: Boolean = true,
        onProgress: ((downloadedBytes: Long, totalBytes: Long?) -> Unit)? = null
    ): File {
        val shareDir = File(context.cacheDir, "photohub_share_${UUID.randomUUID().toString().take(8)}")
        return downloadMasterToDirectory(hash, shareDir, preferredFilename, expectedSizeBytes, isVideo, allowParallelRanges, onProgress).file
    }

    suspend fun downloadMasterToDirectory(
        hash: String,
        destDir: File,
        preferredFilename: String? = null,
        expectedSizeBytes: Long? = null,
        isVideo: Boolean = false,
        allowParallelRanges: Boolean = true,
        onProgress: ((downloadedBytes: Long, totalBytes: Long?) -> Unit)? = null
    ): DownloadedFileResult {
        val path = "/api/photo/$hash?download=1"
        val fallback = if (isVideo) "video_${hash.take(8)}.mp4" else "photo_${hash.take(8)}.jpg"
        // During batch restore with 6 concurrent files, single-stream avoids 24-30 competing range sockets
        // and keeps server disk reads sequential; small files (< 4 MB) also finish faster in 1 keep-alive GET.
        if (!allowParallelRanges || (expectedSizeBytes != null && expectedSizeBytes in 1L until SMALL_SINGLE_STREAM_THRESHOLD_BYTES)) {
            return streamDownloadToDirectory(path, destDir, preferredFilename, fallback, onProgress)
        }
        return try {
            downloadWithParallelRanges(path, destDir, preferredFilename, fallback, expectedSizeBytes, onProgress)
        } catch (_: SegmentedFallbackException) {
            streamDownloadToDirectory(path, destDir, preferredFilename, fallback, onProgress)
        } catch (err: Throwable) {
            if (!shouldRetryWithProxyFallback(err)) throw err
            recordDirectS3Failure()
            streamDownloadToDirectory(path, destDir, preferredFilename, fallback, onProgress)
        }
    }

    suspend fun downloadVideoProxyToTempFile(hash: String): File {
        val shareDir = File(context.cacheDir, "photohub_share_${UUID.randomUUID().toString().take(8)}")
        return streamDownloadToDirectory(
            path = "/api/photo/$hash/video-proxy",
            destDir = shareDir,
            preferredFilename = "${hash.take(16)}.mp4",
            fallbackFilename = "${hash.take(16)}.mp4",
            onProgress = null
        ).file
    }

    private suspend fun downloadWithParallelRanges(
        path: String,
        destDir: File,
        preferredFilename: String?,
        fallbackFilename: String,
        expectedSizeBytes: Long?,
        onProgress: ((downloadedBytes: Long, totalBytes: Long?) -> Unit)?
    ): DownloadedFileResult = withContext(Dispatchers.IO) {
        val effectivePath = if (shouldUseProxyFallbackForMedia()) appendProxyQuery(path) else path
        val origUrl = makeUrl(effectivePath)
        val initialWindow = if (expectedSizeBytes != null && expectedSizeBytes >= 16L * 1024L * 1024L) {
            minOf(4L * 1024L * 1024L, maxOf(INITIAL_RANGE_BYTES, expectedSizeBytes / 5L))
        } else {
            INITIAL_RANGE_BYTES
        }
        val req = Request.Builder()
            .url(origUrl)
            .get()
            .applyAuth()
            .header("Range", "bytes=0-${initialWindow - 1L}")
            .build()

        destDir.mkdirs()
        val partFile = File(destDir, ".part_${UUID.randomUUID().toString().take(8)}")
        val origHost = safeHost(origUrl)

        try {
            var suggestedName = fallbackFilename
            var finalBytes = 0L

            client.newCall(req).execute().use { resp ->
                if (resp.code == 416) {
                    throw SegmentedFallbackException()
                }
                if (!resp.isSuccessful) {
                    val errText = resp.body?.string().orEmpty()
                    throw ApiHttpException(resp.code, parseErrorMessage(resp.code, errText))
                }

                suggestedName = resolveDownloadFilename(
                    preferredFilename = preferredFilename,
                    contentDisposition = resp.header("Content-Disposition"),
                    fallbackFilename = fallbackFilename
                )

                val body = resp.body ?: throw IOException("Empty download response")
                val rangeInfo = if (resp.code == 206) {
                    DownloadRangePlanner.parseContentRangeInfo(resp.header("Content-Range"))
                } else {
                    null
                }

                // If server sent full 200 OK or full file fit inside the initial 2 MB window, stream linearly.
                if (rangeInfo == null || rangeInfo.start != 0L || rangeInfo.end + 1L >= rangeInfo.total) {
                    val totalLen = rangeInfo?.total ?: body.contentLength().takeIf { it > 0L }
                    finalBytes = streamBodyToPartFile(body, partFile, totalLen, onProgress)
                } else {
                    val totalSize = rangeInfo.total
                    val remainingRanges = DownloadRangePlanner.buildRemainingByteRanges(
                        startOffset = rangeInfo.end + 1L,
                        totalSize = totalSize,
                        maxSegments = MAX_EXTRA_PARALLEL_SEGMENTS
                    )
                    val resolvedUrl = resp.request.url
                    val sameHost = origHost != null && resolvedUrl.host.equals(origHost, ignoreCase = true)

                    onProgress?.invoke(0L, totalSize)
                    val downloaded = AtomicLong(0L)
                    val lastNotify = AtomicLong(0L)
                    fun reportChunkBytes(added: Long) {
                        val curTotal = downloaded.addAndGet(added)
                        if (onProgress != null) {
                            val prev = lastNotify.get()
                            if (curTotal - prev >= PROGRESS_STEP_BYTES || curTotal >= totalSize) {
                                if (lastNotify.compareAndSet(prev, curTotal)) {
                                    onProgress.invoke(curTotal, totalSize)
                                }
                            }
                        }
                    }

                    RandomAccessFile(partFile, "rw").use { raf ->
                        raf.setLength(totalSize)
                        val channel = raf.channel
                        coroutineScope {
                            val firstJob = async {
                                streamBodyToChannel(body, channel, 0L, ::reportChunkBytes)
                            }
                            val extraJobs = remainingRanges.map { range ->
                                async {
                                    downloadRangeSegment(
                                        targetUrl = resolvedUrl,
                                        applyAuthHeader = sameHost,
                                        range = range,
                                        channel = channel,
                                        onBytes = ::reportChunkBytes
                                    )
                                }
                            }
                            firstJob.await()
                            extraJobs.awaitAll()
                        }
                    }

                    if (partFile.length() != totalSize) {
                        throw SegmentedFallbackException()
                    }
                    finalBytes = totalSize
                    onProgress?.invoke(finalBytes, totalSize)
                }
            }

            promotePartFile(partFile, destDir, suggestedName, finalBytes)
        } catch (err: Exception) {
            partFile.delete()
            throw err
        }
    }

    private suspend fun downloadRangeSegment(
        targetUrl: HttpUrl,
        applyAuthHeader: Boolean,
        range: LongRange,
        channel: FileChannel,
        onBytes: (Long) -> Unit
    ) {
        val builder = Request.Builder()
            .url(targetUrl)
            .get()
            .header("Range", "bytes=${range.first}-${range.last}")
        if (applyAuthHeader) builder.applyAuth()

        client.newCall(builder.build()).execute().use { resp ->
            if (!resp.isSuccessful) {
                val errText = resp.body?.string().orEmpty()
                throw ApiHttpException(resp.code, parseErrorMessage(resp.code, errText))
            }
            if (resp.code != 206) {
                throw SegmentedFallbackException()
            }
            val body = resp.body ?: throw SegmentedFallbackException()
            val expectedLen = (range.last - range.first) + 1L
            val written = streamBodyToChannel(body, channel, range.first, onBytes)
            if (written != expectedLen) {
                throw SegmentedFallbackException()
            }
        }
    }

    private suspend fun streamBodyToChannel(
        body: ResponseBody,
        channel: FileChannel,
        startPos: Long,
        onBytes: (Long) -> Unit
    ): Long {
        val coroutineCtx = currentCoroutineContext()
        val buffer = ByteArray(256 * 1024)
        var pos = startPos
        var total = 0L
        body.byteStream().use { input ->
            while (true) {
                coroutineCtx.ensureActive()
                val read = input.read(buffer)
                if (read <= 0) break
                pos = writeFullyAtPosition(channel, buffer, read, pos)
                total += read
                onBytes(read.toLong())
            }
        }
        return total
    }

    private fun writeFullyAtPosition(channel: FileChannel, bytes: ByteArray, length: Int, startPos: Long): Long {
        val buf = ByteBuffer.wrap(bytes, 0, length)
        var pos = startPos
        while (buf.hasRemaining()) {
            pos += channel.write(buf, pos)
        }
        return pos
    }

    private suspend fun streamDownloadToDirectory(
        path: String,
        destDir: File,
        preferredFilename: String?,
        fallbackFilename: String,
        onProgress: ((downloadedBytes: Long, totalBytes: Long?) -> Unit)?
    ): DownloadedFileResult = withContext(Dispatchers.IO) {
        withMediaProxyFallback { forceProxy ->
            val effectivePath = if (forceProxy) appendProxyQuery(path) else path
            val req = Request.Builder()
                .url(makeUrl(effectivePath))
                .get()
                .applyAuth()
                .build()

            destDir.mkdirs()
            val partFile = File(destDir, ".part_${UUID.randomUUID().toString().take(8)}")

            try {
                var suggestedName = fallbackFilename
                var downloaded = 0L

                client.newCall(req).execute().use { resp ->
                    if (!resp.isSuccessful) {
                        val errText = resp.body?.string().orEmpty()
                        throw ApiHttpException(resp.code, parseErrorMessage(resp.code, errText))
                    }
                    suggestedName = resolveDownloadFilename(
                        preferredFilename = preferredFilename,
                        contentDisposition = resp.header("Content-Disposition"),
                        fallbackFilename = fallbackFilename
                    )
                    val body = resp.body ?: throw IOException("Empty download response")
                    val totalLen = body.contentLength().takeIf { it > 0L }
                    downloaded = streamBodyToPartFile(body, partFile, totalLen, onProgress)
                }

                promotePartFile(partFile, destDir, suggestedName, downloaded)
            } catch (err: Exception) {
                partFile.delete()
                throw err
            }
        }
    }

    private suspend fun streamBodyToPartFile(
        body: ResponseBody,
        partFile: File,
        totalLen: Long?,
        onProgress: ((downloadedBytes: Long, totalBytes: Long?) -> Unit)?
    ): Long {
        onProgress?.invoke(0L, totalLen)
        var downloaded = 0L
        var lastNotifyBytes = 0L
        val coroutineCtx = currentCoroutineContext()
        body.byteStream().use { input ->
            partFile.outputStream().use { output ->
                val buffer = ByteArray(256 * 1024)
                while (true) {
                    coroutineCtx.ensureActive()
                    val read = input.read(buffer)
                    if (read <= 0) break
                    output.write(buffer, 0, read)
                    downloaded += read
                    if (onProgress != null && (downloaded - lastNotifyBytes >= PROGRESS_STEP_BYTES || (totalLen != null && downloaded >= totalLen))) {
                        lastNotifyBytes = downloaded
                        onProgress.invoke(downloaded, totalLen)
                    }
                }
            }
        }
        if (totalLen != null && totalLen > 0L && downloaded != totalLen) {
            throw IOException("Truncated download: expected $totalLen bytes from Content-Length, received $downloaded bytes.")
        }
        onProgress?.invoke(downloaded, totalLen)
        return downloaded
    }

    private fun resolveDownloadFilename(
        preferredFilename: String?,
        contentDisposition: String?,
        fallbackFilename: String
    ): String {
        val dispositionName = extractDispositionFilename(contentDisposition)
        val rawName = preferredFilename?.trim()?.takeIf { it.isNotEmpty() }
            ?: dispositionName
            ?: fallbackFilename
        return File(rawName).name.ifBlank { fallbackFilename }
    }

    private fun promotePartFile(
        partFile: File,
        destDir: File,
        suggestedName: String,
        bytesWritten: Long
    ): DownloadedFileResult {
        if (!partFile.exists() || partFile.length() <= 0L) {
            throw IOException("Downloaded file was empty.")
        }
        val finalFile = File(destDir, suggestedName)
        if (finalFile.exists()) finalFile.delete()
        if (!partFile.renameTo(finalFile)) {
            partFile.copyTo(finalFile, overwrite = true)
            partFile.delete()
        }
        return DownloadedFileResult(file = finalFile, suggestedFilename = suggestedName, bytesWritten = bytesWritten)
    }

    companion object {
        private const val SMALL_SINGLE_STREAM_THRESHOLD_BYTES = 4_000_000L
        private const val INITIAL_RANGE_BYTES = 1L * 1024L * 1024L
        private const val MAX_EXTRA_PARALLEL_SEGMENTS = 4
        private const val PROGRESS_STEP_BYTES = 128L * 1024L
        private const val CHUNK_RESUME_PREFS = "photohub_android_chunked_resume_v1"
        private const val CHUNKED_UPLOAD_THRESHOLD_BYTES = 16L * 1024L * 1024L
        private const val CHUNKED_UPLOAD_PART_BYTES = 8 * 1024 * 1024
        const val S3_MULTIPART_THRESHOLD_BYTES = 50L * 1024L * 1024L
        private const val S3_MULTIPART_PART_BYTES = 16 * 1024 * 1024
        private const val S3_MULTIPART_MAX_CONCURRENT_PARTS = 3
        const val DEFAULT_CHECK_BATCH_SIZE = 100
        private val RETRY_BACKOFF_MS = longArrayOf(2_000L, 4_000L, 8_000L)

        /**
         * Normalizes, deduplicates, and splits SHA-256 hashes into batches of 50..100 for `POST /api/check`.
         */
        fun chunkHashesForBatchCheck(
            hashes: List<String>,
            batchSize: Int = DEFAULT_CHECK_BATCH_SIZE
        ): List<List<String>> {
            val safeSize = batchSize.coerceIn(1, 100)
            val cleaned = hashes
                .map { it.trim().lowercase(Locale.US) }
                .filter { it.isNotEmpty() }
                .distinct()
            if (cleaned.isEmpty()) return emptyList()
            return cleaned.chunked(safeSize)
        }

        // Hybrid S3 streaming fallback state: after 2 consecutive direct-S3 failures,
        // route media requests through VPS (?proxy=1) for 10 minutes before probing direct S3 again.
        private val directS3Lock = Any()
        private var consecutiveDirectS3Failures = 0
        private var directS3FallbackUntilMs = 0L
        private const val DIRECT_S3_COOLDOWN_MS = 10L * 60L * 1000L

        fun shouldUseProxyFallbackForMedia(): Boolean = synchronized(directS3Lock) {
            if (directS3FallbackUntilMs <= 0L) return@synchronized false
            if (System.currentTimeMillis() < directS3FallbackUntilMs) {
                true
            } else {
                directS3FallbackUntilMs = 0L
                consecutiveDirectS3Failures = 0
                false
            }
        }

        fun recordDirectS3Success() = synchronized(directS3Lock) {
            consecutiveDirectS3Failures = 0
            directS3FallbackUntilMs = 0L
        }

        fun recordDirectS3Failure() = synchronized(directS3Lock) {
            consecutiveDirectS3Failures += 1
            if (consecutiveDirectS3Failures >= 2) {
                directS3FallbackUntilMs = System.currentTimeMillis() + DIRECT_S3_COOLDOWN_MS
            }
        }

        fun shouldRetryWithProxyFallback(err: Throwable): Boolean {
            if (err is kotlinx.coroutines.CancellationException) return false
            if (err is IOException) return true
            if (err is ApiHttpException) {
                return err.statusCode == 400 || err.statusCode == 403 || err.statusCode >= 500
            }
            return false
        }

        fun appendProxyQuery(path: String): String {
            if (path.contains("proxy=1") || path.contains("proxy=true")) return path
            return if (path.contains('?')) "$path&proxy=1" else "$path?proxy=1"
        }
    }

    fun invalidatePhotosEtagCache() {
        val cur = settings.current
        val scopeKey = "${cur.normalizedBaseUrl.orEmpty()}|${cur.apiKeyCacheScope}"
        SharedHttpClientPool.clearPhotosEtag(scopeKey)
    }

    /**
     * Lightweight sync endpoint returning the authoritative set of protected master hashes on the server
     * (`GET /api/photos?protected=1`), returning null safely on older servers without `?protected=1`.
     */
    suspend fun fetchProtectedMasterHashes(): Set<String>? = withContext(Dispatchers.IO) {
        val collected = HashSet<String>()
        var offset = 0
        val pageSize = 1000
        while (true) {
            val req = Request.Builder()
                .url(makeUrl("/api/photos?protected=1&limit=$pageSize&offset=$offset"))
                .get()
                .applyAuth()
                .build()
            var pageCount = 0
            var total = 0
            var hasMore: Boolean? = null
            var unsupportedOlderServer = false
            client.newCall(req).execute().use { resp ->
                val text = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
                val json = JSONObject(text)
                if (!json.has("protectedCount")) {
                    unsupportedOlderServer = true
                    return@use
                }
                total = json.optInt("total", 0)
                hasMore = if (json.has("hasMore") && !json.isNull("hasMore")) json.optBoolean("hasMore") else null
                val photos = ServerPhoto.listFromJsonArray(json.optJSONArray("photos"))
                pageCount = photos.size
                for (item in photos) {
                    if (item.isProtectedOriginal) {
                        collected.add(item.hash.trim().lowercase(Locale.ROOT))
                    }
                }
            }
            if (unsupportedOlderServer) return@withContext null
            if (pageCount == 0) break
            offset += pageCount
            val serverHasMore = hasMore ?: (offset < total)
            if (!serverHasMore || offset >= total) break
        }
        collected
    }

    /**
     * Pushes any locally restored original protections that previously failed to reach the server (offline restore).
     */
    suspend fun flushPendingProtectionUploads() {
        val tracker = LocalProxyTracker.getInstance(context)
        val pending = tracker.pendingProtectionSyncHashes()
        if (pending.isEmpty()) return
        val ok = runCatching {
            setOriginalsProtectedBatch(masterHashes = pending, protected = true, notifyStore = false)
            true
        }.getOrDefault(false)
        if (ok) {
            tracker.clearPendingProtectionSync(pending)
        }
    }

    suspend fun setOriginalProtected(masterHash: String, protected: Boolean): ServerPhoto = withContext(Dispatchers.IO) {
        val body = JSONObject().apply { put("keepOriginalOnDevice", protected) }.toString()
        val req = Request.Builder()
            .url(makeUrl("/api/photo/$masterHash/protect-original"))
            .applyAuth()
            .post(body.toRequestBody("application/json; charset=utf-8".toMediaTypeOrNull()))
            .build()

        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            val json = JSONObject(text)
            val photoObj = json.optJSONObject("photo")
            if (!json.optBoolean("success", false) || photoObj == null) {
                throw IOException("Invalid protect-original response")
            }
            val updated = ServerPhoto.fromJson(photoObj)
            val cur = settings.current
            LocalProxyStore.getInstance(context).updatePhoto(
                updated,
                cur.normalizedBaseUrl,
                cur.apiKeyCacheScope,
                notify = true
            )
            invalidatePhotosEtagCache()
            updated
        }
    }

    /**
     * Marks up to hundreds of restored originals protected in one HTTP call + atomic server persist,
     * falling back gracefully to single-item calls on older backends that return HTTP 404.
     */
    suspend fun setOriginalsProtectedBatch(
        masterHashes: List<String>,
        protected: Boolean,
        notifyStore: Boolean = false
    ): List<ServerPhoto> = withContext(Dispatchers.IO) {
        val cleaned = masterHashes
            .map { it.trim().lowercase(Locale.ROOT) }
            .filter { it.isNotEmpty() }
            .distinct()
        if (cleaned.isEmpty()) return@withContext emptyList()

        val allUpdated = mutableListOf<ServerPhoto>()
        for (chunk in cleaned.chunked(200)) {
            val payload = JSONObject().apply {
                put("hashes", JSONArray(chunk))
                put("keepOriginalOnDevice", protected)
            }.toString()
            val req = Request.Builder()
                .url(makeUrl("/api/photos/protect-original"))
                .applyAuth()
                .post(payload.toRequestBody("application/json; charset=utf-8".toMediaTypeOrNull()))
                .build()

            var needFallback = false
            client.newCall(req).execute().use { resp ->
                if (resp.code == 404) {
                    needFallback = true
                    return@use
                }
                val text = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
                val json = JSONObject(text)
                val photos = ServerPhoto.listFromJsonArray(json.optJSONArray("photos"))
                allUpdated.addAll(photos)
            }

            if (needFallback) {
                for (h in chunk) {
                    runCatching { setOriginalProtected(h, protected) }.getOrNull()?.let(allUpdated::add)
                }
            }
        }

        if (allUpdated.isNotEmpty()) {
            val cur = settings.current
            LocalProxyStore.getInstance(context).updatePhotos(
                allUpdated,
                cur.normalizedBaseUrl,
                cur.apiKeyCacheScope,
                notify = notifyStore
            )
            invalidatePhotosEtagCache()
        }
        allUpdated
    }

    suspend fun setPhotoFavorite(masterHash: String, isFavorite: Boolean): ServerPhoto = withContext(Dispatchers.IO) {
        val body = JSONObject().apply { put("isFavorite", isFavorite) }.toString()
        val req = Request.Builder()
            .url(makeUrl("/api/photo/$masterHash/favorite"))
            .applyAuth()
            .post(body.toRequestBody("application/json; charset=utf-8".toMediaTypeOrNull()))
            .build()

        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            val json = JSONObject(text)
            val photoObj = json.optJSONObject("photo")
            if (!json.optBoolean("success", false) || photoObj == null) {
                throw IOException("Invalid favorite response")
            }
            val updated = ServerPhoto.fromJson(photoObj)
            val cur = settings.current
            LocalProxyStore.getInstance(context).updatePhoto(
                updated,
                cur.normalizedBaseUrl,
                cur.apiKeyCacheScope,
                notify = true
            )
            invalidatePhotosEtagCache()
            updated
        }
    }

    suspend fun fetchTrashPhotos(): TrashListResult = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url(makeUrl("/api/photos/trash"))
            .get()
            .applyAuth()
            .build()
        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            val json = JSONObject(text)
            val photos = ServerPhoto.listFromJsonArray(json.optJSONArray("photos"))
            TrashListResult(
                photos = photos,
                total = json.optInt("total", photos.size),
                trashBytes = json.optLong("trashBytes", 0L),
                retentionDays = json.optInt("retentionDays", 30)
            )
        }
    }

    suspend fun moveServerPhotosToTrash(hashes: List<String>): DeletePhotosResult = withContext(Dispatchers.IO) {
        val cleaned = hashes.map { it.trim().lowercase(Locale.ROOT) }.filter { it.isNotEmpty() }.distinct()
        if (cleaned.isEmpty()) {
            return@withContext DeletePhotosResult(true, emptyList(), emptyList(), 0L)
        }
        val payload = JSONObject().apply { put("hashes", JSONArray(cleaned)) }.toString()
        val req = Request.Builder()
            .url(makeUrl("/api/photos/trash"))
            .applyAuth()
            .post(payload.toRequestBody("application/json; charset=utf-8".toMediaTypeOrNull()))
            .build()

        val trashed = mutableListOf<String>()
        val missing = mutableListOf<String>()
        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            val json = JSONObject(text)
            json.optJSONArray("trashed")?.let { arr ->
                for (i in 0 until arr.length()) arr.optString(i).takeIf { it.isNotBlank() }?.let(trashed::add)
            }
            json.optJSONArray("missing")?.let { arr ->
                for (i in 0 until arr.length()) arr.optString(i).takeIf { it.isNotBlank() }?.let(missing::add)
            }
        }
        val cur = settings.current
        val toEvict = (trashed + missing).distinct()
        if (toEvict.isNotEmpty()) {
            LocalProxyStore.getInstance(context).removePhotos(
                hashes = toEvict,
                baseUrl = cur.normalizedBaseUrl,
                scopeKey = cur.apiKeyCacheScope,
                notify = true
            )
            invalidatePhotosEtagCache()
        }
        DeletePhotosResult(success = true, deleted = trashed, missing = missing, freedBytes = 0L)
    }

    suspend fun restoreServerPhotosFromTrash(hashes: List<String>): List<String> = withContext(Dispatchers.IO) {
        val cleaned = hashes.map { it.trim().lowercase(Locale.ROOT) }.filter { it.isNotEmpty() }.distinct()
        if (cleaned.isEmpty()) return@withContext emptyList()
        val payload = JSONObject().apply { put("hashes", JSONArray(cleaned)) }.toString()
        val req = Request.Builder()
            .url(makeUrl("/api/photos/trash/restore"))
            .applyAuth()
            .post(payload.toRequestBody("application/json; charset=utf-8".toMediaTypeOrNull()))
            .build()
        val restored = mutableListOf<String>()
        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            val json = JSONObject(text)
            json.optJSONArray("restored")?.let { arr ->
                for (i in 0 until arr.length()) arr.optString(i).takeIf { it.isNotBlank() }?.let(restored::add)
            }
        }
        if (restored.isNotEmpty()) {
            invalidatePhotosEtagCache()
        }
        restored
    }

    suspend fun emptyServerTrash(hashes: List<String>? = null): DeletePhotosResult = withContext(Dispatchers.IO) {
        val payload = JSONObject().apply {
            if (!hashes.isNullOrEmpty()) {
                put("hashes", JSONArray(hashes.map { it.trim().lowercase(Locale.ROOT) }.filter { it.isNotEmpty() }))
            }
        }.toString()
        val req = Request.Builder()
            .url(makeUrl("/api/photos/trash/empty"))
            .applyAuth()
            .post(payload.toRequestBody("application/json; charset=utf-8".toMediaTypeOrNull()))
            .build()
        val deleted = mutableListOf<String>()
        var freed = 0L
        var ok = true
        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            val json = JSONObject(text)
            ok = json.optBoolean("success", true)
            freed = json.optLong("freedBytes", 0L)
            json.optJSONArray("deleted")?.let { arr ->
                for (i in 0 until arr.length()) arr.optString(i).takeIf { it.isNotBlank() }?.let(deleted::add)
            }
        }
        if (deleted.isNotEmpty()) {
            val tracker = LocalProxyTracker.getInstance(context)
            deleted.forEach { tracker.clearRestoredProtection(it) }
            OriginalDownloadCache.removeCachedOriginals(context, deleted)
        }
        DeletePhotosResult(success = ok, deleted = deleted, missing = emptyList(), freedBytes = freed)
    }

    suspend fun createShareLink(
        hashes: List<String>,
        title: String = "",
        expiresInHours: Int = 168,
        passcode: String = ""
    ): ShareLinkResult = withContext(Dispatchers.IO) {
        val payload = JSONObject().apply {
            put("hashes", JSONArray(hashes))
            if (title.isNotBlank()) put("title", title.trim())
            put("expiresInHours", expiresInHours)
            if (passcode.isNotBlank()) put("passcode", passcode.trim())
        }.toString()
        val req = Request.Builder()
            .url(makeUrl("/api/shares"))
            .applyAuth()
            .post(payload.toRequestBody("application/json; charset=utf-8".toMediaTypeOrNull()))
            .build()
        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            val json = JSONObject(text)
            val shareObj = json.optJSONObject("share") ?: throw IOException("Invalid share link response")
            ShareLinkResult(
                token = shareObj.optString("token"),
                shareUrl = shareObj.optString("shareUrl").ifBlank {
                    val base = (settings.current.gatewayUrl ?: settings.current.normalizedBaseUrl.orEmpty()).trimEnd('/')
                    "$base${shareObj.optString("sharePath")}"
                },
                title = shareObj.optString("title", "Shared Photos"),
                expiresAt = shareObj.optString("expiresAt", ""),
                hasPasscode = shareObj.optBoolean("hasPasscode", false)
            )
        }
    }

    suspend fun updatePhotoMetadata(
        masterHash: String,
        photoDate: String? = null,
        locationLabel: String? = null,
        gpsLat: Double? = null,
        gpsLng: Double? = null
    ): ServerPhoto = withContext(Dispatchers.IO) {
        val cleanHash = masterHash.trim().lowercase(Locale.ROOT)
        val payload = JSONObject().apply {
            if (photoDate != null) put("photoDate", photoDate)
            if (locationLabel != null) put("locationLabel", locationLabel)
            if (gpsLat != null && gpsLng != null) {
                put("gpsLat", gpsLat)
                put("gpsLng", gpsLng)
            }
        }
        val req = Request.Builder()
            .url(makeUrl("/api/photo/$cleanHash/metadata"))
            .applyAuth()
            .patch(payload.toString().toRequestBody("application/json; charset=utf-8".toMediaTypeOrNull()))
            .build()

        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            val json = JSONObject(text)
            val photoObj = json.optJSONObject("photo") ?: throw IOException("Missing updated photo in metadata response")
            ServerPhoto.fromJson(photoObj)
        }
    }

    private fun parseServerAlbum(obj: JSONObject, fallbackName: String = "Untitled Album", fallbackCategory: String = "General"): ServerAlbum {
        val hashesArr = obj.optJSONArray("hashes") ?: obj.optJSONArray("photoHashes")
        val hashes = mutableListOf<String>()
        if (hashesArr != null) {
            for (j in 0 until hashesArr.length()) {
                hashesArr.optString(j).takeIf { it.isNotBlank() }?.let { hashes.add(it) }
            }
        }
        val count = when {
            obj.has("photoCount") && !obj.isNull("photoCount") -> obj.optInt("photoCount", hashes.size)
            obj.has("itemCount") && !obj.isNull("itemCount") -> obj.optInt("itemCount", hashes.size)
            else -> hashes.size
        }
        return ServerAlbum(
            id = obj.optString("id"),
            name = obj.optString("name", fallbackName).ifBlank { fallbackName },
            category = obj.optString("category", fallbackCategory).ifBlank { fallbackCategory },
            description = obj.optString("description", ""),
            coverHash = obj.optString("coverHash", "").takeIf { it.isNotBlank() && !obj.isNull("coverHash") },
            photoCount = count,
            hashes = hashes
        )
    }

    suspend fun fetchAlbums(): List<ServerAlbum> = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url(makeUrl("/api/albums"))
            .applyAuth()
            .get()
            .build()

        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty().trim()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            val arr = if (text.startsWith("[")) {
                JSONArray(text)
            } else {
                JSONObject(text).optJSONArray("albums") ?: JSONArray()
            }
            val out = ArrayList<ServerAlbum>(arr.length())
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                out.add(parseServerAlbum(obj))
            }
            out
        }
    }

    suspend fun fetchAlbumDetail(albumId: String): Pair<ServerAlbum?, List<ServerPhoto>> = withContext(Dispatchers.IO) {
        val encoded = URLEncoder.encode(albumId, "UTF-8")
        val req = Request.Builder()
            .url(makeUrl("/api/albums/$encoded"))
            .applyAuth()
            .get()
            .build()

        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            val json = JSONObject(text)
            val album = json.optJSONObject("album")?.let { parseServerAlbum(it) }
            val photosArr = json.optJSONArray("photos") ?: JSONArray()
            val photos = ArrayList<ServerPhoto>(photosArr.length())
            for (i in 0 until photosArr.length()) {
                val pObj = photosArr.optJSONObject(i) ?: continue
                val h = pObj.optString("hash").trim()
                if (h.isEmpty()) continue
                photos.add(
                    ServerPhoto(
                        hash = h,
                        originalName = pObj.optString("originalName", h),
                        size = pObj.optLong("size", 0L),
                        photoDate = pObj.optString("photoDate", ""),
                        takenAt = pObj.optString("takenAt", "").takeIf { it.isNotBlank() && !pObj.isNull("takenAt") },
                        uploadedAt = pObj.optString("uploadedAt", ""),
                        savedPath = pObj.optString("savedPath", ""),
                        hasProxy = if (pObj.has("hasProxy")) pObj.optBoolean("hasProxy") else null,
                        hasPreview = if (pObj.has("hasPreview")) pObj.optBoolean("hasPreview") else null,
                        proxyHash = pObj.optString("proxyHash", "").takeIf { it.isNotBlank() && !pObj.isNull("proxyHash") },
                        proxySize = if (pObj.has("proxySize") && !pObj.isNull("proxySize")) pObj.optLong("proxySize") else null,
                        hasVideoProxy = if (pObj.has("hasVideoProxy")) pObj.optBoolean("hasVideoProxy") else null,
                        videoProxySize = if (pObj.has("videoProxySize") && !pObj.isNull("videoProxySize")) pObj.optLong("videoProxySize") else null,
                        keepOriginalOnDevice = if (pObj.has("keepOriginalOnDevice")) pObj.optBoolean("keepOriginalOnDevice") else null,
                        isFavorite = if (pObj.has("isFavorite")) pObj.optBoolean("isFavorite") else null
                    )
                )
            }
            album to photos
        }
    }

    suspend fun createAlbum(
        name: String,
        category: String = "General",
        hashes: List<String> = emptyList()
    ): ServerAlbum = withContext(Dispatchers.IO) {
        val payload = JSONObject().apply {
            put("name", name.trim())
            put("category", category.trim().ifBlank { "General" })
            if (hashes.isNotEmpty()) put("hashes", JSONArray(hashes))
        }
        val req = Request.Builder()
            .url(makeUrl("/api/albums"))
            .applyAuth()
            .post(payload.toString().toRequestBody("application/json; charset=utf-8".toMediaTypeOrNull()))
            .build()

        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            val obj = JSONObject(text).optJSONObject("album") ?: throw IOException("Invalid create album response")
            parseServerAlbum(obj, fallbackName = name, fallbackCategory = category)
        }
    }

    suspend fun addPhotosToAlbum(albumId: String, hashes: List<String>): Int = withContext(Dispatchers.IO) {
        val payload = JSONObject().apply {
            put("hashes", JSONArray(hashes))
        }
        val req = Request.Builder()
            .url(makeUrl("/api/albums/$albumId/photos"))
            .applyAuth()
            .post(payload.toString().toRequestBody("application/json; charset=utf-8".toMediaTypeOrNull()))
            .build()

        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            val albumObj = JSONObject(text).optJSONObject("album")
            if (albumObj != null) parseServerAlbum(albumObj).photoCount else hashes.size
        }
    }

    suspend fun fetchCleanupSuggestions(scan: Boolean = true): CleanupSuggestionsResult = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url(makeUrl("/api/photos/cleanup-suggestions?scan=${if (scan) "1" else "0"}"))
            .applyAuth()
            .get()
            .build()

        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            val json = JSONObject(text)
            val groupsArr = json.optJSONArray("similarGroups") ?: JSONArray()
            val groups = ArrayList<CleanupSuggestionGroup>(groupsArr.length())
            for (i in 0 until groupsArr.length()) {
                val g = groupsArr.optJSONObject(i) ?: continue
                val photosArr = g.optJSONArray("photos") ?: JSONArray()
                val photos = ArrayList<ServerPhoto>(photosArr.length())
                for (j in 0 until photosArr.length()) {
                    photosArr.optJSONObject(j)?.let { photos.add(ServerPhoto.fromJson(it)) }
                }
                val sugArr = g.optJSONArray("suggestedTrashHashes") ?: JSONArray()
                val sugHashes = ArrayList<String>(sugArr.length())
                for (j in 0 until sugArr.length()) {
                    sugArr.optString(j).takeIf { it.isNotBlank() }?.let { sugHashes.add(it) }
                }
                groups.add(
                    CleanupSuggestionGroup(
                        id = g.optString("id", "group_$i"),
                        kind = g.optString("kind", "similar"),
                        title = g.optString("title", "Similar Shots (${photos.size})"),
                        keepHash = g.optString("keepHash", "").takeIf { it.isNotBlank() },
                        suggestedHashes = sugHashes,
                        reclaimableBytes = g.optLong("reclaimableBytes", 0L),
                        photos = photos
                    )
                )
            }
            val blurryArr = json.optJSONArray("blurryPhotos") ?: JSONArray()
            val blurry = ArrayList<ServerPhoto>(blurryArr.length())
            for (i in 0 until blurryArr.length()) {
                blurryArr.optJSONObject(i)?.let { blurry.add(ServerPhoto.fromJson(it)) }
            }
            CleanupSuggestionsResult(
                similarGroups = groups,
                blurryPhotos = blurry,
                totalReclaimableBytes = json.optLong("totalReclaimableBytes", 0L)
            )
        }
    }

    suspend fun revokeAllSessions() = withContext(Dispatchers.IO) {
        val payload = JSONObject().apply { put("all", true) }.toString()
        val req = Request.Builder()
            .url(makeUrl("/api/auth/sessions/revoke"))
            .applyAuth()
            .post(payload.toRequestBody("application/json; charset=utf-8".toMediaTypeOrNull()))
            .build()
        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
        }
    }

    data class BillingStatusSummary(
        val planId: String,
        val planName: String,
        val status: String,
        val quotaBytes: Long?,
        val usedBytes: Long?,
        val provider: String?
    )

    suspend fun fetchBillingStatus(): BillingStatusSummary? = withContext(Dispatchers.IO) {
        runCatching {
            val req = Request.Builder()
                .url(makeUrl("/api/billing/status"))
                .applyAuth()
                .get()
                .build()
            client.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) return@runCatching null
                val json = JSONObject(resp.body?.string().orEmpty())
                val planObj = json.optJSONObject("plan")
                val storageObj = json.optJSONObject("storage")
                BillingStatusSummary(
                    planId = json.optString("planId").ifBlank { planObj?.optString("id").orEmpty().ifBlank { "free" } },
                    planName = planObj?.optString("name").orEmpty().ifBlank { json.optString("planName").ifBlank { "Free" } },
                    status = json.optString("status").ifBlank { "active" },
                    quotaBytes = storageObj?.let { if (it.has("quotaBytes") && !it.isNull("quotaBytes")) it.optLong("quotaBytes") else null },
                    usedBytes = storageObj?.let { if (it.has("usedBytes") && !it.isNull("usedBytes")) it.optLong("usedBytes") else null },
                    provider = json.optString("provider").takeIf { it.isNotBlank() }
                )
            }
        }.getOrNull()
    }

    suspend fun deleteAccount() = withContext(Dispatchers.IO) {
        val payload = JSONObject().apply { put("confirm", "DELETE") }.toString()
        val req = Request.Builder()
            .url(makeUrl("/api/account"))
            .applyAuth()
            .delete(payload.toRequestBody("application/json; charset=utf-8".toMediaTypeOrNull()))
            .build()
        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
        }
    }

    suspend fun deleteServerPhoto(hash: String) = withContext(Dispatchers.IO) {
        val cleanHash = hash.trim().lowercase(Locale.ROOT)
        if (cleanHash.isEmpty()) throw IOException("Photo hash is required.")

        val req = Request.Builder()
            .url(makeUrl("/api/photo/$cleanHash"))
            .applyAuth()
            .delete()
            .build()

        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
        }

        val cur = settings.current
        LocalProxyStore.getInstance(context).removePhoto(
            hash = cleanHash,
            baseUrl = cur.normalizedBaseUrl,
            scopeKey = cur.apiKeyCacheScope,
            notify = true
        )
        LocalProxyTracker.getInstance(context).clearRestoredProtection(cleanHash)
        OriginalDownloadCache.removeCachedOriginals(context, listOf(cleanHash))
    }

    suspend fun deleteServerPhotosBatch(hashes: List<String>): DeletePhotosResult = withContext(Dispatchers.IO) {
        val cleaned = hashes
            .map { it.trim().lowercase(Locale.ROOT) }
            .filter { it.isNotEmpty() }
            .distinct()
        if (cleaned.isEmpty()) {
            return@withContext DeletePhotosResult(
                success = true,
                deleted = emptyList(),
                missing = emptyList(),
                freedBytes = 0L
            )
        }

        val allDeleted = mutableListOf<String>()
        val allMissing = mutableListOf<String>()
        var totalFreed = 0L
        var anyFailed = false

        var idx = 0
        while (idx < cleaned.size) {
            val end = minOf(cleaned.size, idx + 200)
            val chunk = cleaned.subList(idx, end)
            idx = end

            val payload = JSONObject().apply {
                put("hashes", JSONArray(chunk))
            }.toString()

            val req = Request.Builder()
                .url(makeUrl("/api/photos/delete"))
                .applyAuth()
                .post(payload.toRequestBody("application/json; charset=utf-8".toMediaTypeOrNull()))
                .build()

            client.newCall(req).execute().use { resp ->
                val text = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
                val json = JSONObject(text)
                if (!json.optBoolean("success", false)) {
                    anyFailed = true
                }
                json.optJSONArray("deleted")?.let { arr ->
                    for (i in 0 until arr.length()) {
                        arr.optString(i).takeIf { it.isNotBlank() }?.let { allDeleted.add(it) }
                    }
                }
                json.optJSONArray("missing")?.let { arr ->
                    for (i in 0 until arr.length()) {
                        arr.optString(i).takeIf { it.isNotBlank() }?.let { allMissing.add(it) }
                    }
                }
                totalFreed += json.optLong("freedBytes", 0L)
            }
        }

        val toEvict = (allDeleted + allMissing).distinct()
        if (toEvict.isNotEmpty()) {
            val cur = settings.current
            LocalProxyStore.getInstance(context).removePhotos(
                hashes = toEvict,
                baseUrl = cur.normalizedBaseUrl,
                scopeKey = cur.apiKeyCacheScope,
                notify = true
            )
            val tracker = LocalProxyTracker.getInstance(context)
            toEvict.forEach { tracker.clearRestoredProtection(it) }
            OriginalDownloadCache.removeCachedOriginals(context, toEvict)
        }

        DeletePhotosResult(
            success = !anyFailed,
            deleted = allDeleted,
            missing = allMissing,
            freedBytes = totalFreed
        )
    }

    private fun extractDispositionFilename(header: String?): String? {
        header ?: return null
        val idx = header.indexOf("filename=")
        if (idx < 0) return null
        var value = header.substring(idx + 9)
        val semi = value.indexOf(';')
        if (semi >= 0) value = value.substring(0, semi)
        value = value.trim().trim('"', '\'')
        return try {
            URLDecoder.decode(value, StandardCharsets.UTF_8.name())
        } catch (_: Exception) {
            value
        }
    }

    suspend fun fetchPhotoMap(rescan: Boolean = false): PhotoMapResponse = withContext(Dispatchers.IO) {
        val path = if (rescan) "/api/photos/map?rescan=1" else "/api/photos/map"
        val req = Request.Builder()
            .url(makeUrl(path))
            .applyAuth()
            .get()
            .build()
        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            PhotoMapResponse.fromJson(JSONObject(text))
        }
    }

    suspend fun getStoragePool(): StoragePoolInfo = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url(makeUrl("/api/storage-pool"))
            .applyAuth()
            .get()
            .build()
        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            val json = JSONObject(text)
            StoragePoolInfo.fromJson(json.optJSONObject("pool") ?: json)
        }
    }

    suspend fun getOrCreateStoragePoolInvite(): StoragePoolInvite = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url(makeUrl("/api/storage-pool/invite"))
            .applyAuth()
            .get()
            .build()
        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text), parseErrorCode(text))
            val json = JSONObject(text)
            StoragePoolInvite.fromJson(json.optJSONObject("invite") ?: json)
        }
    }

    suspend fun rotateStoragePoolInvite(
        personalCapBytes: Long? = null
    ): Pair<StoragePoolInvite, StoragePoolInfo?> = withContext(Dispatchers.IO) {
        val payload = JSONObject().apply {
            if (personalCapBytes != null && personalCapBytes > 0L) {
                put("personalCapBytes", personalCapBytes)
            }
        }
        val req = Request.Builder()
            .url(makeUrl("/api/storage-pool/invite/rotate"))
            .applyAuth()
            .post(payload.toString().toRequestBody("application/json; charset=utf-8".toMediaTypeOrNull()))
            .build()
        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text), parseErrorCode(text))
            val json = JSONObject(text)
            val inv = StoragePoolInvite.fromJson(json.optJSONObject("invite") ?: json)
            val updatedPool = json.optJSONObject("pool")?.let { StoragePoolInfo.fromJson(it) }
            inv to updatedPool
        }
    }

    suspend fun createStoragePoolInvite(
        personalCapBytes: Long? = null
    ): StoragePoolInvite = withContext(Dispatchers.IO) {
        val payload = JSONObject().apply {
            if (personalCapBytes != null && personalCapBytes > 0L) {
                put("personalCapBytes", personalCapBytes)
            } else {
                put("personalCapBytes", JSONObject.NULL)
            }
        }
        val req = Request.Builder()
            .url(makeUrl("/api/storage-pool/invites"))
            .applyAuth()
            .post(payload.toString().toRequestBody("application/json; charset=utf-8".toMediaTypeOrNull()))
            .build()
        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text), parseErrorCode(text))
            val json = JSONObject(text)
            StoragePoolInvite.fromJson(json.optJSONObject("invite") ?: json)
        }
    }

    suspend fun joinStoragePool(token: String): StoragePoolJoinResult = withContext(Dispatchers.IO) {
        val payload = JSONObject().apply {
            put("token", token.trim())
        }
        val req = Request.Builder()
            .url(makeUrl("/api/storage-pool/join"))
            .applyAuth()
            .post(payload.toString().toRequestBody("application/json; charset=utf-8".toMediaTypeOrNull()))
            .build()
        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            StoragePoolJoinResult.fromJson(JSONObject(text))
        }
    }

    suspend fun updateMemberCap(userId: String, personalCapBytes: Long?): StoragePoolInfo = withContext(Dispatchers.IO) {
        val encodedId = URLEncoder.encode(userId, StandardCharsets.UTF_8.name())
        val payload = JSONObject().apply {
            if (personalCapBytes != null && personalCapBytes > 0L) {
                put("personalCapBytes", personalCapBytes)
            } else {
                put("personalCapBytes", JSONObject.NULL)
            }
        }
        val req = Request.Builder()
            .url(makeUrl("/api/storage-pool/members/$encodedId"))
            .applyAuth()
            .patch(payload.toString().toRequestBody("application/json; charset=utf-8".toMediaTypeOrNull()))
            .build()
        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            val json = JSONObject(text)
            StoragePoolInfo.fromJson(json.optJSONObject("pool") ?: json)
        }
    }

    suspend fun removeMember(userId: String): StoragePoolInfo = withContext(Dispatchers.IO) {
        val encodedId = URLEncoder.encode(userId, StandardCharsets.UTF_8.name())
        val req = Request.Builder()
            .url(makeUrl("/api/storage-pool/members/$encodedId"))
            .applyAuth()
            .delete()
            .build()
        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            val json = JSONObject(text)
            StoragePoolInfo.fromJson(json.optJSONObject("pool") ?: json)
        }
    }

    suspend fun leaveStoragePool(): StoragePoolInfo = withContext(Dispatchers.IO) {
        val req = Request.Builder()
            .url(makeUrl("/api/storage-pool/leave"))
            .applyAuth()
            .post("{}".toRequestBody("application/json; charset=utf-8".toMediaTypeOrNull()))
            .build()
        client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text))
            val json = JSONObject(text)
            StoragePoolInfo.fromJson(json.optJSONObject("pool") ?: json)
        }
    }

    private fun parseErrorCode(body: String): String? = runCatching {
        JSONObject(body).optString("code").takeIf { it.isNotBlank() }
    }.getOrNull()

    suspend fun uploadDeviceProxy(
        masterHash: String,
        file: File,
        mimeType: String,
        filename: String? = null
    ): Boolean = withContext(Dispatchers.IO) {
        val cleanHash = masterHash.trim().lowercase(Locale.US)
        val url = makeUrl("/api/photo/$cleanHash/device-proxy")
        val mediaType = mimeType.toMediaTypeOrNull() ?: "application/octet-stream".toMediaTypeOrNull()
        val body = StreamingFileRequestBody(file, mediaType, null)
        val builder = Request.Builder()
            .url(url)
            .applyAuth()
            .put(body)
        if (!filename.isNullOrBlank()) {
            val encoded = URLEncoder.encode(filename, StandardCharsets.UTF_8.name()).replace("+", "%20")
            builder.header("X-File-Name", encoded)
        }
        client.newCall(builder.build()).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) {
                throw ApiHttpException(resp.code, parseErrorMessage(resp.code, text), parseErrorCode(text))
            }
            true
        }
    }

    suspend fun downloadDeviceProxy(
        hash: String,
        generate: Boolean = true
    ): DeviceProxyDownloadResult = withContext(Dispatchers.IO) {
        val cleanHash = hash.trim().lowercase(Locale.US)
        val query = if (generate) "?generate=1" else ""
        val url = makeUrl("/api/photo/$cleanHash/device-proxy$query")
        val req = Request.Builder()
            .url(url)
            .cacheControl(CacheControl.FORCE_NETWORK)
            .applyAuth()
            .get()
            .build()

        client.newCall(req).execute().use { resp ->
            if (resp.code == 202) {
                val text = resp.body?.string().orEmpty()
                val retryFromBody = runCatching { JSONObject(text).optInt("retryAfterSeconds", 0) }.getOrDefault(0)
                val retryFromHeader = resp.header("Retry-After")?.toIntOrNull() ?: 0
                val retry = (if (retryFromBody > 0) retryFromBody else retryFromHeader).coerceAtLeast(1)
                return@withContext DeviceProxyDownloadResult.Generating(retry)
            }
            if (!resp.isSuccessful) {
                val errText = resp.body?.string().orEmpty()
                throw ApiHttpException(resp.code, parseErrorMessage(resp.code, errText), parseErrorCode(errText))
            }
            val contentType = (resp.header("Content-Type") ?: "image/jpeg")
                .substringBefore(';')
                .trim()
                .lowercase(Locale.US)
            val ext = when (contentType) {
                "video/mp4" -> "mp4"
                "video/quicktime" -> "mov"
                "image/heic" -> "heic"
                "image/heif" -> "heif"
                "image/png" -> "png"
                "image/webp" -> "webp"
                else -> "jpg"
            }
            val outFile = File(context.cacheDir, "devproxy_${cleanHash.take(12)}_${UUID.randomUUID()}.$ext")
            try {
                val stream = resp.body?.byteStream() ?: throw IOException("Empty device-proxy response body.")
                stream.use { input ->
                    outFile.outputStream().use { output ->
                        input.copyTo(output, bufferSize = 256 * 1024)
                    }
                }
                DeviceProxyDownloadResult.Downloaded(outFile, contentType)
            } catch (err: Exception) {
                outFile.delete()
                throw err
            }
        }
    }

    private fun parseUploadConfirm(json: JSONObject): UploadConfirmResponse = UploadConfirmResponse(
        success = json.optBoolean("success", false),
        canDelete = if (json.has("canDelete") && !json.isNull("canDelete")) json.optBoolean("canDelete") else false,
        checksumVerified = if (json.has("checksumVerified") && !json.isNull("checksumVerified")) json.optBoolean("checksumVerified") else false,
        canReplaceWithProxy = if (json.has("canReplaceWithProxy") && !json.isNull("canReplaceWithProxy")) json.optBoolean("canReplaceWithProxy") else false,
        serverSha256 = json.optString("serverSha256").takeIf { it.isNotBlank() },
        hash = json.optString("hash").takeIf { it.isNotBlank() },
        savedPath = json.optString("savedPath").takeIf { it.isNotBlank() },
        error = json.optString("error").takeIf { it.isNotBlank() }
    )

    private fun ensureChecksumConfirmed(result: UploadConfirmResponse, expectedSha256: String) {
        val serverHash = (result.serverSha256 ?: result.hash)?.lowercase()
        val verified = result.checksumVerified || result.canDelete
        if (!result.success || !verified || serverHash != expectedSha256.lowercase()) {
            val detail = result.error
                ?: "Server hash (${serverHash ?: "null"}) did not match local master (${expectedSha256.take(12)}…)"
            throw IOException(detail)
        }
    }
}
