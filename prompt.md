You are a Senior Full-Stack Engineer performing a targeted bug-fix and hardening pass on the `photoHub` repository.

Fix **only** the concrete issues listed below. Do not perform unrelated refactors, and preserve 100% API backward compatibility with the existing iOS (`PhotoHubAPIClient.swift`) and Android (`PhotoHubApiClient.kt`) clients.

Before editing, read the relevant sections of:
- `src/views/web/app.js`
- `src/app.js`
- `src/config/env.js`
- `src/middleware/authMiddleware.js`
- `src/controllers/photoController.js`
- `test/server.test.js`

---

### 1. Frontend Bug & Security Fixes (`src/views/web/app.js`)

1. **Fix `ReferenceError` in map pin hover preview:**
   - In `showMapPinHoverCard()`, replace the undefined `fetchThumbnailObjectUrl(p.hash)` call with `fetchThumbUrl(p.hash)` (and verify `img.isConnected` before assigning `img.src`).
2. **Fix `ReferenceError` in Account Security modal:**
   - In the `catch` block of `openAccountSecurityModal()`, remove the undefined `escapeHtml(...)` call and render the error message safely using DOM nodes and `textContent`.
3. **Eliminate XSS-prone `innerHTML` error interpolation:**
   - In `openManageSharesModal()` and `openCleanupModal()`, replace template-string `innerHTML` error banners (`${err.message}`) with a reusable helper (e.g., `renderErrorBanner(container, message)`) that creates a `<div class="error-banner">` and sets `textContent`.
   - Audit `src/views/web/app.js` for any other `innerHTML` assignments that interpolate error messages or server-supplied strings and convert them to `textContent`.
4. **Fix duplicate click handlers on `#navUserChip`:**
   - In `bindEvents()`, `#navUserChip` is bound twice (once to `switchView('gallery')` and once to `openAccountSecurityModal`). Keep a single clear handler so clicking the user chip opens `openAccountSecurityModal()` without also triggering a view switch.
5. **Clean up state initialization & `signOut()` resets:**
   - Add `mapHeatmapEnabled: false` to the initial `state` object and reset it in `signOut()`.
   - Remove the duplicate resets of `protectedPhotos`, `protectedCount`, `protectedLoadedOnce`, `trashPhotos`, and `trashCount` in `signOut()`.
6. **Avoid leaking long-lived JWTs in `<video src>` query strings when possible:**
   - Inspect `src/middleware/authMiddleware.js`, `src/controllers/authController.js`, and `src/services/sessionStoreService.js` to verify whether `SESSION_COOKIE_NAME` (`HttpOnly` cookie) is set on login/exchange.
   - For same-origin `/api/web-node/*` and local `/api/*` media URLs in `mediaUrlWithAuth()`, rely on the session cookie instead of appending `?apiKey=<token>` whenever cookie auth is active, falling back to query auth only when streaming cross-origin directly from a remote storage node (or propose/implement a short-lived signed media token if cross-origin cookie auth isn't feasible).

---

### 2. Backend Gateway & Proxy Fixes (`src/app.js`, `src/config/env.js`)

7. **Make `/api/web-node/proxy/register` actually reachable:**
   - `src/app.js` mounts a `25mb` JSON parser on `/api/web-node/proxy/register`, but `WEB_PROXY_ALLOWED_PATH_RE` only allows `proxy/generate`.
   - Update `WEB_PROXY_ALLOWED_PATH_RE` to allow `proxy/(?:generate|register)` (and cross-check `src/routes/proxyRoutes.js` to ensure no other web-proxied proxy endpoint is blocked).
8. **Make Express `trust proxy` configurable:**
   - In `src/config/env.js` and `.env.example`, add a `TRUST_PROXY` setting (defaulting to `1` for backward compatibility, supporting numeric hop counts like `2` for Cloudflare + Nginx/Caddy, booleans, or Express trust-proxy strings like `loopback`).
   - Update `app.set('trust proxy', config.trustProxy)` in `src/app.js`.

---

### 3. Media Controller & Cache Hygiene Fixes (`src/controllers/photoController.js`)

9. **Purge all resized thumbnail variants on delete:**
   - `streamPreview()` caches resized grid thumbnails as `${masterHash}_${targetPx}.${ext}` when `w !== 360`, but `deleteRecordFiles()` only deletes `${canonicalHash}.webp`, `${canonicalHash}.jpg`, and `${canonicalHash}_preview.jpg`.
   - Reuse `getThumbCacheDir()` inside `deleteRecordFiles()` and scan each candidate thumb cache directory (via `fsp.readdir`, ignoring `ENOENT`) to unlink every file starting with `${canonicalHash}.` or `${canonicalHash}_`.
10. **Use RFC 6266 `Content-Disposition` for downloads:**
    - Add a `formatContentDisposition(dispositionType, filename)` helper in `src/controllers/photoController.js` that emits both a safe ASCII fallback `filename="..."` (stripping quotes, control chars, and path separators) and `filename*=UTF-8''${encodeURIComponent(...)}`.
    - Apply it in `downloadMaster()` (and check `downloadZip()` for consistency).
11. **Standardize `streamVideoProxy()` onto `streamImmutableFileFast()`:**
    - Update `streamVideoProxy()` to stat the local video proxy file and serve it via `streamImmutableFileFast()` (512 KB `highWaterMark`, `TCP_NODELAY`, RFC 7233 `Range` support, `ETag` 304, `HEAD`) instead of `sendImmutableMediaFile()`.
    - Remove `sendImmutableMediaFile()` if it has no remaining callers.

---

### 4. Tests & Verification

- Add focused regression tests in `test/server.test.js` covering:
  1. `DELETE /api/photo/:hash` removing resized thumbnails (e.g., `${hash}_480.webp`, `${hash}_240.jpg`) in addition to the default 360px thumb and `_preview.jpg`.
  2. `GET /api/photo/:hash` returning an RFC 6266 `Content-Disposition` header for non-ASCII filenames (e.g., Chinese/emoji names).
  3. `GET /api/photo/:hash/video-proxy` supporting `HEAD`, `If-None-Match` (304), and `Range` (206 / 416) via `streamImmutableFileFast()`.
  4. `/api/web-node/proxy/register` passing the `WEB_PROXY_ALLOWED_PATH_RE` check instead of returning 404.
  5. `TRUST_PROXY` env parsing in `getConfig()`.
- Run `node --check src/views/web/app.js` and the full backend test suite (`npm test`).
- Summarize every file modified and report the test results.