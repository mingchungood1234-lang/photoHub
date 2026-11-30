# PhotoHub — Implemented Features & Architecture Guide

> Living documentation of every feature implemented in PhotoHub, how it works under the hood, and key files/configuration. Updated whenever new features or architectural changes are made.

---

## 1. Dual Storage Backend: Direct-to-Server Disk & Full MEGA S4 / S3 Object Storage

- **Modes (`STORAGE_BACKEND`):**
  - `STORAGE_BACKEND=disk` (**default**): Stores originals under `<STORAGE_DIR>/<userFolder>/<YYYY>/<YYYY-MM-DD>/` and compressed proxies under `<STORAGE_DIR>/<userFolder>/.proxies/`.
  - `STORAGE_BACKEND=s3` (aliases: `s4`, `mega-s4`, `megas4`, `object`): Stores **all media** (originals, image proxies, and video proxies) in MEGA S4 / AWS S3 / MinIO / Cloudflare R2 while keeping fast JSON indexes (`DATA_DIR/hash-index*.json`, `albums.json`, `shares.json`) and tiny 360px grid thumbnails (`DATA_DIR/thumb-cache/`) on local SSD.
- **How it works:**
  - Per-asset storage flags (`storageType`, `proxyStorageType`, `videoProxyStorageType`) let local-disk photos and MEGA S4/S3 photos coexist cleanly without forced migration.
  - Pure Node.js zero-dependency AWS SigV4 client ([s3Service.js](src/services/s3Service.js)) handles single streaming PUTs, automatic **S3 Multipart Uploads** (`> S3_MULTIPART_THRESHOLD_MB`, default 64 MB in 16 MB parts, with automatic abort on failure), and backend-proxied streaming (`S3_STREAM_PROXY=true`) with HTTP `206 Range` and `ETag 304` (avoiding browser CORS errors on MEGA S4).
  - Pre-signed direct client uploads (`/api/upload/presign` + `/api/upload/confirm`) also work in both `disk` and `s3` modes.
- **Key files:** [src/config/env.js](src/config/env.js), [src/services/s3Service.js](src/services/s3Service.js), [src/services/storageService.js](src/services/storageService.js), [src/models/hashIndexModel.js](src/models/hashIndexModel.js).

---

## 2. Multi-Node Architecture & Direct Allocated Storage-Node Fetching

- **How it works:**
  - **Gateway VPS + Storage Nodes (`STORAGE_NODES`, `NODE_ALLOCATION_MODE`, `USER_NODE_MAP`):** A central VPS handles Google OAuth PKCE login and assigns each user to a storage node (`ordered` spillover or consistent `hash`), signing a stateless HMAC Bearer session token shared via `AUTH_SESSION_SECRET`.
  - **Live Per-User Node Sync & External User Backend (`GATEWAY_URL`):**
    - Setting `GATEWAY_URL=https://photohub.yourdomain.com` (or `AUTH_GATEWAY_URL`) on a storage worker node (e.g. Windows GPU host on `:4000`) or a standalone webpage host lets the webpage authenticate through your **existing PhotoHub user backend** without duplicating `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `USER_NODE_MAP`, `STORAGE_NODES`, or `users.json` (and even works on zero-secret webpage-only hosts).
    - `/api/auth/config`, `/api/auth/exchange`, `/api/auth/resolve`, and `/api/web-node/*` delegate transparently to `GATEWAY_URL` (with a 30s per-token cache on `/api/web-node/*`) and recompute `isLocalNode` relative to the host serving the webpage — so users assigned to that host load directly from local disk (`<nodeId> (local)`), while users assigned to another node route directly via HTTPS/CORS or seamlessly through `/api/web-node/*`.
    - On every web boot, explicit gallery Refresh, and periodic tab-focus sync (every 60s), the webpage calls `GET /api/auth/resolve` to sync the user's **current** allocated storage node (honoring `USER_NODE_MAP`, `STORAGE_NODES`, and saved `users.json` `assignedUrl`).
    - If the user's allocated node changed, the Gateway updates `users.json`, issues a `refreshedToken` with the new `nodeId`, and the webpage automatically clears old cached thumbnails/ETags and reloads from the new node (displaying `<nodeId> (direct|relay|local)` in the navbar status pill).
    - The Gateway `/api/web-node/*` proxy also resolves the user's current node live on every request (instead of trusting only the stale `nodeId` inside an older 30-day JWT), so users never accidentally see old VPS local-disk media after switching nodes.
    - OAuth `redirect_uri` allowlisting automatically trusts `PUBLIC_URL`, `PUBLIC_WEB_URL`, `CORS_ALLOWED_ORIGINS`, configured `STORAGE_NODES` (and their `:WEB_PORT`), and standard RFC 8252 `http://localhost` / `http://127.0.0.1` loopback callbacks while continuing to block arbitrary external domains.
  - **Smart Direct Node Fetching (`DIRECT_NODE_MEDIA=true`):** On web login/load, the browser checks if its allocated `session.serverUrl` is protocol-compatible (`https://` for an HTTPS page, or `http://` on LAN) and runs a fast 2-second CORS `/api/whoami` probe:
    - **Reachable directly:** Grid thumbnails (`?size=thumb`), Lightbox previews, video proxies, original downloads, and uploads flow **directly (1 hop)** between Browser and the allocated Storage Node (saving VPS relay bandwidth and cutting latency; CORS preflights are cached for 24h via `Access-Control-Max-Age: 86400`).
    - **Unreachable / HTTP-only / Private Tailscale node / Mid-session drop:** Automatically falls back (including transparent live failover in `apiFetch` and XHR retries) to the VPS Gateway's same-origin `/api/web-node/*` proxy with zero user errors.
- **Key files:** [src/app.js](src/app.js), [src/services/nodeAllocationService.js](src/services/nodeAllocationService.js), [src/controllers/authController.js](src/controllers/authController.js), [src/views/web/app.js](src/views/web/app.js).

---

## 3. High-Throughput Upload Pipelines, SHA-256 Deduplication & Bulk-Upload Resilience

- **Upload paths:**
  - **Raw binary streaming (`POST /api/upload`):** Streams straight to temp staging/disk while computing SHA-256 on the fly (zero full-file RAM buffering; supports up to 50 GB via `MAX_FILE_SIZE_MB=50000`).
  - **Multipart form upload (`POST /api/upload`):** Supports Apple Shortcuts & multi-file forms (capped at `MAX_MULTIPART_MB=150` to protect RAM).
  - **Resumable chunked 4K uploads (`/api/upload/chunked/init|part/:idx|complete`):** Web, **iOS**, and **Android** uploaders all automatically split files ≥ 16 MB into 5 MB chunks (2 parallel parts, per-chunk `X-Chunk-Sha256` verification, `429 Retry-After` / transient retry backoff, resumable via `localStorage` / `UserDefaults` / `SharedPreferences` across network drops, reverse-proxy timeouts, and Cloudflare's 100 MB request cap, with automatic fallback to single-stream `POST /api/upload` on older servers).
- **Duplicate & proxy safety:**
  - Pre-upload dedup via `GET /api/check/:hash` and `POST /api/check/batch` (up to 500 hashes/call).
  - Serializes concurrent identical uploads (`withUploadHashLock`) and blocks compressed `PHOTOHUB_PROXY_*` or `PhotoHubProxy:`-tagged files from ever overwriting or duplicating full originals.
- **Web uploader `429 Retry-After` backoff, live throughput/ETA & per-file retry:** Automatically pauses & retries on `429`, `502`, `503`, or transient drops, displays live upload speed (`MB/s`) and remaining ETA in the upload tray, and retains failed files in the tray with a 1-click **Retry Failed (N)** button (plus **Dismiss**) so bulk folder drops never have to be re-selected.
- **Key files:** [src/controllers/uploadController.js](src/controllers/uploadController.js), [src/services/storageService.js](src/services/storageService.js), [src/services/chunkedUploadService.js](src/services/chunkedUploadService.js), [src/views/web/app.js](src/views/web/app.js).

---

## 4. Server-Side & Hardware-Accelerated Video Proxy Pipeline (NVIDIA NVENC + HDR Tone-Mapping)

- **How it works:**
  - **Image proxies (`sharp` / `libheif` `heif-convert` / `ffmpeg`):** Auto-generated on upload via background `ProxyQueueService` or on demand via `POST /api/proxy/generate`, plus mobile-uploaded proxies via `POST /api/proxy/register` and `POST /api/proxy/:masterHash/video`. Incoming iOS `proxyFormat: "heic"` base64 proxies are automatically converted to universal `.jpg` via `heif-convert` when available (while preserving iOS's original `proxyHash` for dedup).
  - **Background legacy `.heic` proxy migration & 360px SSD thumb pre-warming (`POST /api/admin/migrate-heic-proxies`):** Converts existing `.proxies/<hash>.heic` files in the background into universal `.proxies/<hash>.jpg` (preserving all prior iOS `proxyHashes` in `HashIndex`, removing the old `.heic` proxy + redundant `_preview.jpg`) and pre-warms missing 360px `.webp` grid thumbnails in `DATA_DIR/thumb-cache/<folder>/` (also auto-warmed on every new background proxy job).
  - **NVIDIA NVENC hardware transcoding (`VIDEO_HWACCEL=auto|nvenc|cpu`) + 10-bit HDR / Dolby Vision / HLG tone-mapping:**
    - Runs a cached 1-frame `256x256` `h264_nvenc` probe once at startup so GPU storage nodes (e.g. RTX 2060 Turing) encode with `-c:v h264_nvenc -preset p4 -rc vbr -cq <24|28|31> -b:v 0 -pix_fmt yuv420p -movflags +faststart` at up to `FFMPEG_CONCURRENCY=3` parallel jobs, while CPU-only VPS nodes automatically stay on `libx264` (`1` job).
    - Probes each video's color transfer/primaries via `ffprobe` (`smpte2084` PQ/Dolby Vision, `arib-std-b67` HLG, or 10-bit `bt2020`) and applies `zscale` + `tonemap=hable` → Rec.709 SDR tone-mapping (to both video poster and MP4 proxy when `zscale`+`tonemap` are compiled into `ffmpeg`), with automatic per-file fallback to non-tonemapped / CPU `libx264` if an unusual clip fails.
  - **Windows Docker Desktop (WSL 2) & Linux GPU support:** [Dockerfile.gpu](Dockerfile.gpu) (`node:22-bookworm-slim` glibc + `ffmpeg` + `libheif-examples` (`heif-convert`) + `NVIDIA_DRIVER_CAPABILITIES=compute,video,utility`) and [docker-gpu.yml](docker-gpu.yml) sit alongside the Alpine VPS [Dockerfile](Dockerfile) (`ffmpeg` + `libheif-tools`) / [docker-compose.yml](docker-compose.yml). `/api/health` exposes `heicSupported`, `nvencEnabled`, `hdrTonemap`, and `videoEncoder`.
- **Key files:** [src/services/proxyService.js](src/services/proxyService.js), [src/services/proxyQueueService.js](src/services/proxyQueueService.js), [src/controllers/proxyController.js](src/controllers/proxyController.js), [src/controllers/healthController.js](src/controllers/healthController.js), [Dockerfile.gpu](Dockerfile.gpu), [docker-gpu.yml](docker-gpu.yml).

---

## 5. Fast Webpage Proxy Photo Fetching, Timeline Scrubber, Lightbox Controls & Multi-Tier Caching

- **How it works:**
  - **Server 360px micro-thumbnails (`GET /api/photo/:hash/preview?size=thumb`):** Generates tiny WebP (or JPEG fallback) 360px grid thumbnails (~10–25 KB) from local or S3 proxies/masters using a `sharp` → native `libheif` (`heif-convert`) → `ffmpeg` cascade (including instant 1-frame poster extraction for newly uploaded un-proxied videos and automatic master fallback if a `.heic` proxy cannot decode) and caches them on fast local SSD (`DATA_DIR/thumb-cache/<user>/`) with `ETag 304` and automatic cleanup on photo delete. Used by the **Webpage**, **iOS** (`ServerGalleryView`), and **Android** (`ServerGalleryViewModel`) Cloud Gallery grids while keeping full-resolution `/preview` for fullscreen Lightbox viewing.
  - **Browser-safe full Lightbox previews (`GET /api/photo/:hash/preview`):** Automatically converts non-browser-native `.heic`/`.heif`/`.dng`/`.tif` proxies and masters via `heif-convert` + `sharp` into cached 1920px `<hash>_preview.jpg` files on SSD so every desktop & mobile browser (Chrome, Edge, Firefox, Safari) displays them natively.
  - **Browser 2-tier cache + LIFO visible-first queue:**
    - L1 in-memory LRU (`800` ObjectURLs) for instant zero-shimmer re-renders, with `img.onerror` recovery and eviction so broken/unreadable blobs never leave tiles blank.
    - L2 persistent Browser Cache Storage (`photohub-thumbs-v2`, up to `2500` entries; automatically purges legacy `v1` and never caches non-browser MIME types like `image/heic`) for 1–3 ms reload hits with zero server traffic.
    - `IntersectionObserver` + LIFO viewport-first queue (`MAX_CONCURRENT_THUMBS=10`) with `AbortController` cancellation of scrolled-past tiles and automatic follow-up refreshes (`2.8s` & `7.5s`) after web uploads.
  - **Draggable Timeline Date Scrubber:** Right-edge glass rail (`#timelineScrubber`) with Year/Month anchor ticks, click/pointer-drag scrubbing across rendered sections, and a live floating date pill (`#scrubberPill`).
  - **Progressive Lightbox + Video Quality Toggle + Slideshow + Shortcuts:** Displays the cached 360px thumbnail immediately while streaming the full preview and preloading adjacent items (`±1`, `±2`); adds an **HD Proxy / Original** video toggle (`#lbQualityBtn`, preserves playback timestamp!), a **Slideshow (`▶`/`⏸`)** mode (`#lbSlideshowBtn`, 4s photo interval + waits for video end), and power keyboard shortcuts (`Space`, `S`, `Q`, `F`, `Delete`/`Backspace`, `I`, `←`/`→`, `Esc`).
- **Key files:** [src/controllers/photoController.js](src/controllers/photoController.js), [src/services/proxyService.js](src/services/proxyService.js), [src/views/web/app.js](src/views/web/app.js), [src/views/web/index.html](src/views/web/index.html), [src/views/web/styles.css](src/views/web/styles.css), [src/views/web/sw.js](src/views/web/sw.js).

---

## 6. Cross-Device Protected Originals & Category Sync (Web + iOS + Android)

- **How it works:**
  - Restored or protected originals set `keepOriginalOnDevice: true` across canonical + alias keys atomically (`POST /api/photo/:hash/protect-original` and batch `POST /api/photos/protect-original`), preventing mobile clients from auto-recompressing them.
  - Toggling "Allow Re-Proxy" (`keepOriginalOnDevice: false`) or Favoriting/Trashing on the webpage returns authoritative category counts (`protectedCount`, `favoriteCount`, `trashCount`) and updates the index ETag so the webpage and iOS/Android clients stay cleanly in sync across **All**, **Favorites**, **Protected**, **Albums**, and **Trash** views.
- **Key files:** [src/models/hashIndexModel.js](src/models/hashIndexModel.js), [src/controllers/photoController.js](src/controllers/photoController.js), [src/views/web/app.js](src/views/web/app.js), iOS & Android sync services.

---

## 7. Interactive Photo Map & Multi-Format EXIF/GPS Extraction

- **How it works:**
  - Zero-dependency binary EXIF/GPS parser ([exifGeoService.js](src/services/exifGeoService.js)) extracts coordinates, camera model, and timestamps from **JPEG, HEIC/HEIF/AVIF, MOV/MP4 (`©xyz` / `loci` / ISO 6709), PNG, WebP, and TIFF/DNG**, plus offline reverse-geocoding into place labels.
  - Automatically backfills legacy `hash-index.json` records on demand via `GET /api/photos/map` (or `?rescan=1`).
  - **OpenFreeMap (`tiles.openfreemap.org`) Vector Map (default, 100% free & zero API keys):** Powered by MapLibre GL JS with smooth 60fps WebGL zooming, 3D buildings, compass/pitch & fullscreen controls, **Liberty**, **Bright**, **Minimal (Positron)**, and **Satellite (Esri)** styles, dark-mode vector adaptation (keeping photo pins full-color), zoom-aware photo-thumbnail pin clustering, place filter pills, 1-click **OpenStreetMap** & **Google Maps** links, automatic **Leaflet** fallback if WebGL is unavailable, and optional Google Maps toggle (`GOOGLE_MAPS_API_KEY`).
- **Key files:** [src/services/exifGeoService.js](src/services/exifGeoService.js), [src/controllers/photoController.js](src/controllers/photoController.js), [src/views/web/app.js](src/views/web/app.js), [src/views/web/index.html](src/views/web/index.html), [src/views/web/styles.css](src/views/web/styles.css).

---

## 8. Albums, Custom Categories, Search, Smart Cleanup, Trash & Public Shares

- **Albums & Dynamic Custom Categories:** Create/edit/delete albums with preset categories (`Trips`, `Events`, `Family`) or type any custom category name via the custom text field; custom categories automatically appear as dynamic pills in the album filter bar (no static "Custom" pill). *(Memories section removed from the webpage UI.)*
- **Smart Search (Full-Library Server-Side + Instant Client Feedback):** Typing in `#gallerySearchInput` shows instant local matches while querying `GET /api/photos?q=...` (debounced 220 ms, sequence-guarded, paginated on scroll, honoring active `mediaType` & `year` filters) across the user's entire cloud library — filenames, dates, months, locations, cameras, media types (`photo`/`video`), `favorite`, and `protected`.
- **Smart Cleanup (`GET /api/photos/cleanup-suggestions`):** Uses `sharp` to compute 64-bit perceptual `dHash` (burst/near-duplicate grouping) and Laplacian variance `blurScore` (blurry shot detection) across both local disk and MEGA S4/S3 photos.
- **30-Day Trash & Bulk ZIP:** Soft-delete to Trash with 30-day retention, restore, permanent empty, and zero-temp-file streaming ZIP exports (`POST /api/photos/download-zip`).
- **Public Expiring Share Links (`/s/:token`):** Optional expiration, view limits, view-only download toggle, async `scrypt` passcode protection, multi-node proxying, and S3/disk streaming.
- **Key files:** [src/services/albumService.js](src/services/albumService.js), [src/services/mediaAnalysisService.js](src/services/mediaAnalysisService.js), [src/services/shareService.js](src/services/shareService.js), [src/controllers/shareController.js](src/controllers/shareController.js), [src/services/zipStreamService.js](src/services/zipStreamService.js).

---

## 9. Backend Security Hardening & Bulk-Upload-Friendly Rate Limiting

- **Protections ([securityMiddleware.js](src/middleware/securityMiddleware.js)):**
  - Hardened HTTP security headers (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`, `COOP`, `HSTS`; `x-powered-by` disabled).
  - URL length/null-byte/malformed-encoding rejection, prototype-pollution key stripping (`__proto__`, `constructor`, `prototype`), JSON nesting depth/key caps, and strict 2 MB default JSON cap (25 MB only on `/api/proxy/register`).
  - Path-traversal guards on proxy & disk resolution, cross-tenant S3 prefix validation on `/api/upload/confirm`, timing-safe API key comparisons, async `scrypt` share passcodes, and safe error/crash handlers.
- **Layered Bulk-Friendly Rate Limits ([app.js](src/app.js)):**
  - Verified authenticated users get **isolated per-user buckets** (`user:<id>`) so multiple family devices sharing one Wi-Fi IP never block each other, while unauthenticated callers/fake keys stay strictly IP-bucketed and lock out on `401` brute-force (`AUTH_FAIL_MAX_PER_15M=25`, `SHARE_FAIL_MAX_PER_15M=15`).
  - Dedicated **6,000 req/min** authenticated media bucket (`MEDIA_RATE_LIMIT_MAX_PER_MIN`) covers uploads, chunk parts, proxy endpoints, dedup checks, and media/thumbnail fetches, while `RATE_LIMIT_MAX_PER_MIN=1500` covers general API routes and `HEAVY_OP_MAX_PER_MIN=30` + concurrency guards strictly protect ZIP exports, Smart Cleanup, and GPS rescans.

---

## 10. Admin Dashboard, Storage Hygiene & Multi-User Quotas

- **Admin Dashboard (`/admin` & `/api/admin/*`):** Protected by `ADMIN_KEY` or `ADMIN_EMAILS`; shows live node capacity telemetry across Gateway + Storage Nodes, per-user storage usage & quota overrides (`DEFAULT_QUOTA_GB`, `USER_QUOTAS`), proxy coverage (including `legacyHeicProxyCount`), active chunked upload sessions, active shares, background `ProxyQueueService` status, live transcoder capability badges (`sharp`, `ffmpeg`, `NVENC GPU` / `CPU x264`, `HEIC`, `HDR ToneMap`), 1-click **Convert HEIC & Warm Thumbs** (`POST /api/admin/migrate-heic-proxies`), and 1-click **Storage Hygiene** (`POST /api/admin/cleanup-hygiene`).
- **Automated & On-Demand Storage Hygiene ([storageHygieneService.js](src/services/storageHygieneService.js)):** Periodic 6-hour background sweep (and manual Admin trigger) safely reclaims disk space from stale `.tmp`/`.tmp.jpg`/`.tmp.mp4` staging files, expired `.chunked-uploads` directories, and orphan SSD thumbnails in `DATA_DIR/thumb-cache/` whose canonical hash is no longer indexed — without ever touching real photos, videos, or active proxies.
- **Key files:** [src/controllers/adminController.js](src/controllers/adminController.js), [src/services/storageHygieneService.js](src/services/storageHygieneService.js), [src/services/contextService.js](src/services/contextService.js), [src/views/adminDashboard.html](src/views/adminDashboard.html).

---

## 11. Native iOS Share Extension & Large-Media Original Sharing (Free Apple Dev Account Compatible)

- **How it works:**
  - **Embedded iOS Share Extension (`PhotoHubShareExtension`, `com.apple.share-services`):** Uses a `SUBQUERY` `NSExtensionActivationRule` accepting photos, large 4K videos, Live Photos, ProRAW `.DNG`, audiovisual files, and mixed multi-selections (up to 25 items) so `photoHub` always appears directly in Apple Photos' native Share Sheet (not just for single small photos via `CFBundleDocumentTypes`).
  - **Zero-App-Group & < 120 MB RAM safe:** Requires **no** restricted App Groups entitlement (fits within a Free Apple Developer Account's 3-App-ID quota alongside the main app). Never decodes or buffers video bytes into RAM: checks `suggestedName` for `PHOTOHUB_PROXY_<prefix>` first, extracts **true EXIF `DateTimeOriginal` (ImageIO)** and **QuickTime `creationDate` + `duration` + natural dimensions (AVFoundation)** plus embedded `PhotoHubProxy:<hex>` tags (and 256 KB head / 512 KB tail binary scan) without trusting temp staging POSIX dates, streams SHA-256 in 64 KB chunks for files ≤ 80 MB, guards huge exports with a 6-second timeout fallback, and hands off a compact `photohub://share-original?v=2&items=<base64url>` payload via the iOS 18+ non-deprecated `openURL:options:completionHandler:` selector verified against the runtime `UIApplication` responder (with a 1-tap "Open in photoHub" fallback button).
  - **7-Stage Master Resolution & Cold-Launch Node Sync:** Main app syncs the user's current allocated storage node & `refreshedToken` on cold launch before resolving, fixes `PHOTOHUB_PROXY_` substring matching for prefixed filenames, maps both `masterHash` and `proxyHash` (falling back when iOS re-encodes bytes or shifts EXIF timezones), and adds **Step 7 capture-fingerprint matching** (`creationDate ± 5s` + video `duration` + pixel dimensions against `PHAsset` & server catalog) so even UUID-renamed, metadata-stripped exports from Apple Photos match accurately.
  - **Collision-Free Share Sheet, Live Progress & 1-Tap Share Link:** Presents `UIActivityViewController` directly on the topmost `UIViewController` (`NativeActivityPresenter`, eliminating SwiftUI nested-sheet drops on fast cache hits) with rich `OriginalFileActivityItemSource` (`LPLinkMetadata` filename + size), shows a real linear download progress bar (`%` + MB downloaded), automatically falls back from parallel `206 Range` segments to a single HTTP stream on large (`≥ 4 MB`) downloads, and includes a 1-tap **Share Link** button right on `ShareOriginalOverlaySheet` so huge (>50–100 MB) originals can be sent to WhatsApp/WeChat without compression or app size caps.
- **Key files:** [ios/PhotoHubCompressor/PhotoHubShareExtension/ShareViewController.swift](ios/PhotoHubCompressor/PhotoHubShareExtension/ShareViewController.swift), [ios/PhotoHubCompressor/PhotoHubShareExtension/Info.plist](ios/PhotoHubCompressor/PhotoHubShareExtension/Info.plist), [ios/PhotoHubCompressor/project.yml](ios/PhotoHubCompressor/project.yml), [ios/PhotoHubCompressor/PhotoHubCompressor/Views/ContentView.swift](ios/PhotoHubCompressor/PhotoHubCompressor/Views/ContentView.swift), [ios/PhotoHubCompressor/PhotoHubCompressor/Views/CompatibilityViews.swift](ios/PhotoHubCompressor/PhotoHubCompressor/Views/CompatibilityViews.swift), [ios/PhotoHubCompressor/PhotoHubCompressor/Services/ProxyGenerator.swift](ios/PhotoHubCompressor/PhotoHubCompressor/Services/ProxyGenerator.swift), [ios/PhotoHubCompressor/PhotoHubCompressor/Services/PhotoLibraryService.swift](ios/PhotoHubCompressor/PhotoHubCompressor/Services/PhotoLibraryService.swift), [ios/PhotoHubCompressor/PhotoHubCompressor/Services/PhotoHubAPIClient.swift](ios/PhotoHubCompressor/PhotoHubCompressor/Services/PhotoHubAPIClient.swift), [ios/PhotoHubCompressor/PhotoHubCompressor/Services/GoogleAuthService.swift](ios/PhotoHubCompressor/PhotoHubCompressor/Services/GoogleAuthService.swift), [.github/workflows/ios-build.yml](.github/workflows/ios-build.yml).

---

## Changelog

- **2026-11-30:** Implemented **Resumable 5 MB Chunked 4K Uploads** (`uploadMasterChunked` for files ≥ 16 MB with 2 parallel parts, `X-Chunk-Sha256`, `429 Retry-After` backoff, persistent `resumeUploadId`, and `404`/`501` fallback) and **Fast 360px SSD Grid Thumbnails** (`?size=thumb` with WebP `Accept` header, including un-proxied video poster frames, without overwriting full-res Lightbox cache) on **both iOS** (`PhotoHubAPIClient.swift`, `ServerGalleryView.swift`) and **Android** (`PhotoHubApiClient.kt`, `ServerGalleryViewModel.kt`).
- **2026-11-30:** Fixed truncated JSON (`Unterminated string in JSON`) on large gzipped responses (such as `/api/photos/map` and `/api/photos`) proxied through `/api/web-node/*` and `proxyPublicShareToNode`: stopped forwarding upstream compressed `Content-Length` headers after Node `fetch()` auto-decompresses `Content-Encoding: gzip` bodies.
- **2026-11-30:** Upgraded webpage Photo Map to **OpenFreeMap** (`tiles.openfreemap.org`) powered by MapLibre GL JS (free, open-source WebGL vector tiles with zero API keys): added **Liberty**, **Bright**, **Minimal (Positron)**, and **Satellite** styles, dark-mode vector filter (preserving full-color photo thumbnail pins), navigation/pitch/fullscreen controls, 1-click **OpenStreetMap** link, automatic **Leaflet** fallback for non-WebGL browsers, `mapConfig.openFreeMap` metadata, and PWA shell `photohub-shell-v18`.
- **2026-11-29:** Added `GATEWAY_URL` (`AUTH_GATEWAY_URL`) support so a webpage hosted on a storage node (e.g. Windows GPU host) or standalone web host authenticates against your existing PhotoHub user backend and fetches each user's assigned storage node live (`/api/auth/config`, `/api/auth/exchange`, `/api/auth/resolve`, and `/api/web-node/*` with 30s resolution cache + zero-secret webpage host support), preserves saved `users.json` `assignedUrl` in `selectNodeForUser`, trusts `STORAGE_NODES` / `CORS_ALLOWED_ORIGINS` / RFC 8252 loopback OAuth callbacks, auto-checks node changes on tab focus (60s throttle), and bumps PWA shell cache to `photohub-shell-v17`.
- **2026-11-29:** Implemented Backend + Webpage improvements:
  - **Backend:** Added 10-bit HDR / Dolby Vision / HLG → SDR Rec.709 `zscale`+`tonemap=hable` video proxy & poster tone-mapping (`probeVideoHdr` + automatic per-file fallback); added background legacy `.heic` → `.jpg` proxy migration & 360px SSD thumbnail pre-warming (`POST /api/admin/migrate-heic-proxies`, preserving iOS `proxyHashes` for dedup); added automated 6h + on-demand **Storage Hygiene** (`src/services/storageHygieneService.js`, `POST /api/admin/cleanup-hygiene`) cleaning stale `.tmp` files, orphan thumb-cache entries, and expired chunked sessions; upgraded `/admin` dashboard with `NVENC`/`HEIC`/`HDR ToneMap` capability badges, `legacyHeicProxyCount`, and 1-click migration & hygiene buttons.
  - **Webpage (`v16`):** Upgraded gallery search to full-library server-side `GET /api/photos?q=` with debounced instant feedback & infinite-scroll pagination; added draggable right-edge **Timeline Date Scrubber** with floating date pill; added Lightbox **HD Proxy / Original** video quality toggle (preserving playback timestamp), **Slideshow** mode, and power keyboard shortcuts (`Space`, `S`, `Q`, `F`, `Delete`/`Backspace`); added live upload speed (`MB/s`), remaining ETA, and 1-click **Retry Failed (N)** button to the Upload Tray; bumped PWA shell cache to `photohub-shell-v16`.
- **2026-11-29:** Debugged & enhanced iOS native-gallery Share Original pipeline end-to-end: replaced temp-file POSIX dates in `ShareViewController` with true EXIF (`ImageIO`) & QuickTime (`AVFoundation`) capture date/duration/dimensions/marker extraction and runtime `UIApplication` check; fixed `ProxyGenerator.extractMasterHashPrefix` for prefixed filenames; added Step 7 capture-fingerprint matching & timezone fallback in `OriginalMediaResolver`; wired cold-launch storage-node + `refreshedToken` sync; eliminated SwiftUI nested Share Sheet presentation collisions with `NativeActivityPresenter` + `OriginalFileActivityItemSource` (`LPLinkMetadata`); added linear download progress bar and 1-tap **Share Link** button for large originals on `ShareOriginalOverlaySheet`.

- **2026-11-29:** Added zero-App-Group native iOS Share Extension (`PhotoHubShareExtension`) so `photoHub` appears in Apple Photos' native Share Sheet for large 4K videos, ProRAW `.DNG`s, Live Photos, and mixed multi-select batches (works on Free Apple Developer Accounts), expanded `CFBundleDocumentTypes` with in-place opening, added `v=2&items=` multi-item URL handoff + `proxyHash` resolution in `OriginalMediaResolver`, added single-stream fallback for `≥ 4 MB` parallel-Range downloads in `PhotoHubAPIClient`, and added `.appex` validation to `.github/workflows/ios-build.yml`.

- **2026-11-29:** Fixed HEIC/HEIF conversion on Windows GPU Docker (`Dockerfile.gpu` with `libheif-examples`) & Alpine VPS Docker (`Dockerfile` with `libheif-tools`): added native `heif-convert` pipeline for 360px WebP/JPEG grid thumbnails, cached 1920px browser-safe Lightbox previews (`<hash>_preview.jpg`) for existing `.heic`/`.heif`/`.dng`/`.tif` proxies & masters, automatic `.heic` → `.jpg` conversion on `POST /api/proxy/register`, 1-frame `ffmpeg` poster thumbnails for newly uploaded videos, `heicSupported` on `/api/health`, `photohub-thumbs-v2` cache upgrade (auto-purging legacy `v1` and skipping caching of raw `image/heic` blobs), follow-up post-upload gallery refreshes (`2.8s` & `7.5s`), and PWA shell `v15`.
- **2026-11-29:** Fixed live per-user storage-node routing after node switches: `/api/auth/resolve` (`GET` & `POST`) now returns `isLocalNode` + `refreshedToken` and syncs `users.json`; Gateway `/api/web-node/*` resolves the user's current allocated node live (including custom `USER_NODE_MAP` URLs) instead of serving stale VPS local-disk media from an old JWT; webpage syncs allocated node on boot & Refresh, flushes old node caches on switch, adds `img.onerror` tile recovery, adds `ffmpeg` HEIC thumbnail fallback, and bumps PWA shell cache to `v14`.
- **2026-11-29:** Added direct-to-allocated-storage-node fetching in the web gallery with fast CORS probe, `Access-Control-Max-Age: 86400`, `DIRECT_NODE_MEDIA` / `CORS_ALLOWED_ORIGINS` env config, and automatic live failover back to the VPS Gateway `/api/web-node/*` proxy. Created living `FEATURES.md`.
- **2026-11-28:** Added NVIDIA NVENC (`h264_nvenc`) hardware video proxy transcoding with automatic CPU `libx264` fallback, dynamic concurrency, and Windows Docker Desktop (WSL 2) [Dockerfile.gpu](Dockerfile.gpu) + [docker-gpu.yml](docker-gpu.yml).
- **2026-11-28:** Made rate limiting bulk-upload friendly (per-user verified buckets, 6,000 req/min media bucket, unblocked `chunked/init` & queued `proxy/generate`, automatic web uploader `429 Retry-After` pause/retry).
- **2026-11-28:** Implemented dual storage backend (`STORAGE_BACKEND=disk|s3`) with full MEGA S4 / S3 support for originals, image proxies, and video proxies, S3 Multipart Upload, and local SSD 360px thumbnail caching.
- **2026-11-28:** Implemented backend security hardening, fast webpage 360px WebP/JPEG thumbnail pipeline, custom album category text input, interactive multi-format GPS Photo Map, cross-device Protected/Category sync, and Memories removal from webpage.
