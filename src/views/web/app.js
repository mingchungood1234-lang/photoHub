(() => {
  'use strict';

  const SESSION_KEY = 'photohub_web_session_v1';
  const PKCE_KEY = 'photohub_web_pkce_v1';
  const THEME_KEY = 'photohub_web_theme_v1';
  const CHUNK_RESUME_KEY = 'photohub_chunked_resume_v1';
  const CHUNKED_THRESHOLD_BYTES = 50 * 1024 * 1024; // Files > 50 MB use resumable chunked uploads through VPS
  const CHUNK_SIZE_BYTES = 12 * 1024 * 1024; // 12 MB parts (within backend 32 MB chunk limit)
  const VIDEO_EXTS = new Set(['mov', 'mp4', 'm4v', '3gp', 'avi']);

  // ==================== STATE ====================
  const state = {
    serverConfig: {
      googleEnabled: false,
      directNodeMedia: true,
      gatewayUrl: null,
      hasExternalGateway: false,
      localNodeId: null,
    },
    session: null, // { token, serverUrl, authMode, user }
    directNodeActive: false,
    directNodeUrl: null,
    whoami: null,
    billing: {
      provider: 'manual',
      currency: 'MYR',
      plans: [],
      payg: {
        freeGb: 20,
        rateSenPerGbMonth: 4.5,
        minTopUpSen: 1000,
        topUpPresetsSen: [1000, 2500, 5000],
      },
      interval: 'monthly',
      status: null,
      orders: [],
      checkoutBusy: false,
    },
    lastNodeResolveMs: 0,
    activeView: 'landing', // 'landing' | 'gallery'
    photos: [],
    protectedPhotos: [],
    protectedCount: 0,
    isLoadingProtected: false,
    protectedLoadedOnce: false,
    protectedLoadSeq: 0,
    favoritePhotos: [],
    favoriteCount: 0,
    isLoadingFavorites: false,
    favoriteLoadedOnce: false,
    favoriteLoadSeq: 0,
    trashPhotos: [],
    trashCount: 0,
    isLoadingTrash: false,
    trashLoadSeq: 0,
    isMutatingProtection: false,
    lastAutoSyncMs: 0,
    lastSyncedAtMs: 0,
    isManualSyncing: false,
    syncResetTimer: null,
    years: [],
    totalPhotos: 0,
    hasMore: false,
    isLoadingPhotos: false,
    isLoadingMore: false,
    photosEtag: null,
    filterMedia: 'all', // 'all' | 'photo' | 'video' | 'favorite' | 'albums' | 'map' | 'protected' | 'trash'
    grouping: 'day', // 'day' | 'month' | 'year'
    sortOrder: 'newest', // 'newest' | 'oldest'
    searchQuery: '',
    serverSearchQuery: '',
    serverSearchResults: [],
    serverSearchTotal: 0,
    serverSearchHasMore: false,
    isSearchingServer: false,
    searchRequestSeq: 0,
    selectedYear: null,
    isSelectionMode: false,
    selectedHashes: new Set(),
    lastSelectedIndex: -1,
    visibleFlatPhotos: [],
    lightboxIndex: -1,
    lightboxBlobUrl: null,
    lightboxZoom: 1,
    lightboxPanX: 0,
    lightboxPanY: 0,
    lightboxVideoOriginal: false,
    slideshowActive: false,
    slideshowTimer: null,
    shareTargetHashes: [],
    shareAlbumId: null,
    activeShares: [],
    albums: [],
    albumCategoryFilter: 'all',
    activeAlbum: null,
    activeAlbumPhotos: [],
    editingAlbumId: null,
    albumPickerHashes: [],
    mapData: null,
    selectedMapClusterId: null,
    selectedMapFilter: null,
    mapProvider: 'openfreemap', // 'openfreemap' | 'leaflet' | 'google'
    mapProviderUserChosen: false,
    mapStyle: 'street', // 'street' (Liberty) | 'bright' | 'positron' | 'satellite' | 'osm'
    mapHeatmapEnabled: false,
    mapHasFittedOnce: false,
    cleanupReport: null,
    cleanupTab: 'similar',
    cleanupSelectedHashes: new Set(),
    confirmCallback: null,
  };

  // Bounded LRU cache for preloaded lightbox full previews (eliminates spinner flash on swipe/next)
  const MAX_LB_CACHE = 24;
  const lbPreviewCache = new Map(); // hash -> objectURL
  const lbPreviewInFlight = new Map(); // hash -> Promise<string|null>

  const MONTH_SEARCH_NAMES = [
    ['january', 'jan'],
    ['february', 'feb'],
    ['march', 'mar'],
    ['april', 'apr'],
    ['may'],
    ['june', 'jun'],
    ['july', 'jul'],
    ['august', 'aug'],
    ['september', 'sept', 'sep'],
    ['october', 'oct'],
    ['november', 'nov'],
    ['december', 'dec'],
  ];

  // Two-tier grid thumbnail cache:
  //   L1: Bounded RAM LRU ObjectURL cache (instant synchronous hits on re-renders)
  //   L2: Persistent Browser Cache Storage API (instant 1-3ms hits across reloads, zero server traffic)
  const MAX_THUMB_CACHE = 800;
  const THUMB_DISK_CACHE_NAME = 'photohub-thumbs-v3';
  const LEGACY_THUMB_DISK_CACHE_NAMES = ['photohub-thumbs-v1', 'photohub-thumbs-v2'];
  const MAX_THUMB_DISK_ENTRIES = 2500;
  const thumbUrlCache = new Map(); // hash -> objectURL
  const thumbInFlight = new Map(); // hash -> Promise<string|null>
  const thumbAbortControllers = new Map(); // hash -> AbortController
  const visibleThumbTiles = new Set(); // currently-intersecting tile elements
  let thumbDiskCachePromise = null;
  let thumbDiskWriteCount = 0;
  let activeThumbFetches = 0;
  const MAX_CONCURRENT_THUMBS = 10;
  const thumbFetchQueue = [];

  // ==================== SUNNY MASCOT SVG GENERATOR ====================
  function createSunnySvg(mood = 'happy') {
    const faceMarkup =
      mood === 'sleeping'
        ? `<path d="M44 63 Q48 67 52 63" fill="none" stroke="#3B2316" stroke-width="2.6" stroke-linecap="round"/>
           <path d="M68 63 Q72 67 76 63" fill="none" stroke="#3B2316" stroke-width="2.6" stroke-linecap="round"/>
           <path d="M56 71 Q60 74 64 71" fill="none" stroke="#3B2316" stroke-width="2.4" stroke-linecap="round"/>`
        : mood === 'celebrate'
          ? `<path d="M44 63 Q48 57 52 63" fill="none" stroke="#3B2316" stroke-width="2.8" stroke-linecap="round"/>
             <path d="M68 63 Q72 57 76 63" fill="none" stroke="#3B2316" stroke-width="2.8" stroke-linecap="round"/>
             <path d="M53 68 Q60 77 67 68" fill="none" stroke="#3B2316" stroke-width="2.8" stroke-linecap="round"/>`
          : `<g class="sunny-eyes">
               <circle cx="48" cy="61" r="4.6" fill="#3B2316"/>
               <circle cx="46.5" cy="59.4" r="1.6" fill="#FFFFFF"/>
               <circle cx="49.7" cy="62.4" r="0.9" fill="#FFFFFF"/>
               <circle cx="72" cy="61" r="4.6" fill="#3B2316"/>
               <circle cx="70.5" cy="59.4" r="1.6" fill="#FFFFFF"/>
               <circle cx="73.7" cy="62.4" r="0.9" fill="#FFFFFF"/>
             </g>
             <path d="M54 68 Q60 74 66 68" fill="none" stroke="#3B2316" stroke-width="2.7" stroke-linecap="round"/>`;

    const haloColor =
      mood === 'celebrate' ? '#34D399' : mood === 'uploading' ? '#FBBF24' : '#F97316';
    const uid = `sg_${Math.random().toString(36).slice(2, 8)}`;

    return `
      <svg class="sunny-svg" viewBox="0 0 120 116" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
        <defs>
          <radialGradient id="${uid}_halo" cx="50%" cy="50%" r="50%">
            <stop offset="10%" stop-color="${haloColor}" stop-opacity="0.34"/>
            <stop offset="100%" stop-color="${haloColor}" stop-opacity="0"/>
          </radialGradient>
          <linearGradient id="${uid}_body" x1="15%" y1="10%" x2="88%" y2="95%">
            <stop offset="0%" stop-color="#FFB25A"/>
            <stop offset="52%" stop-color="#FA781C"/>
            <stop offset="100%" stop-color="#EA530B"/>
          </linearGradient>
        </defs>
        <circle class="sunny-halo" cx="60" cy="58" r="52" fill="url(#${uid}_halo)"/>
        <path class="sunny-sparkle-1" d="M99 17 L101.6 24.4 L109 27 L101.6 29.6 L99 37 L96.4 29.6 L89 27 L96.4 24.4 Z" fill="#FBBF24"/>
        <circle class="sunny-sparkle-2" cx="21" cy="31" r="3.2" fill="#FF865E"/>
        <!-- Fluffy Cloud Cushion -->
        <g opacity="0.96">
          <ellipse cx="60" cy="95" rx="34" ry="10" fill="#EBF3FF"/>
          <circle cx="40" cy="89" r="11" fill="#FFFFFF"/>
          <circle cx="57" cy="86" r="14" fill="#FFFFFF"/>
          <circle cx="75" cy="89" r="11.5" fill="#FFFFFF"/>
          <rect x="33" y="87" width="52" height="12" rx="6" fill="#FFFFFF"/>
        </g>
        <!-- Floating Sunny Camera Body -->
        <g class="sunny-body-group">
          <rect x="19" y="55" width="12" height="20" rx="6" fill="#EA580C" transform="rotate(24 25 65)"/>
          <g class="sunny-paw-right">
            <rect x="89" y="51" width="12" height="20" rx="6" fill="#EA580C" transform="rotate(-24 95 61)"/>
          </g>
          <!-- Shutter + Viewfinder Hump -->
          <rect x="36" y="30" width="13" height="9" rx="4.5" fill="#F59E0B"/>
          <rect x="50" y="25" width="24" height="14" rx="7" fill="#F97316"/>
          <!-- Main Plump Body -->
          <rect x="26" y="35" width="68" height="53" rx="20" fill="url(#${uid}_body)"/>
          <!-- Gloss Highlight -->
          <ellipse cx="47" cy="44" rx="14" ry="4.5" fill="#FFFFFF" opacity="0.28" transform="rotate(-12 47 44)"/>
          <!-- Warm Cream Face Screen -->
          <rect x="36" y="47" width="48" height="33" rx="13" fill="#FFF6EC"/>
          <!-- Cheeks -->
          <ellipse cx="43" cy="68" rx="4.6" ry="2.6" fill="#FF7E6B" opacity="0.72"/>
          <ellipse cx="77" cy="68" rx="4.6" ry="2.6" fill="#FF7E6B" opacity="0.72"/>
          ${faceMarkup}
        </g>
      </svg>`;
  }

  function hydrateSunnyMascots() {
    document.querySelectorAll('.sunny-stage').forEach((el) => {
      const mood = el.getAttribute('data-sunny-mood') || 'happy';
      el.innerHTML = createSunnySvg(mood);
    });
  }

  function setMascotMood(el, mood) {
    if (!el) return;
    el.setAttribute('data-sunny-mood', mood);
    el.innerHTML = createSunnySvg(mood);
  }

  // ==================== HELPERS ====================
  const $ = (id) => document.getElementById(id);

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let val = n;
    let idx = 0;
    while (val >= 1000 && idx < units.length - 1) {
      val /= 1000;
      idx++;
    }
    return `${val >= 100 || idx === 0 ? Math.round(val) : val.toFixed(1)} ${units[idx]}`;
  }

  function isVideoPhoto(photo) {
    const name = String(photo.originalName || photo.savedPath || '');
    const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
    return VIDEO_EXTS.has(ext);
  }

  function parsePhotoDateMs(photo) {
    const candidates = [photo.takenAt, photo.photoDate, photo.uploadedAt];
    for (const raw of candidates) {
      if (!raw) continue;
      const str = String(raw).trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
        const ms = Date.parse(`${str}T12:00:00Z`);
        if (!Number.isNaN(ms)) return ms;
      }
      const ms = Date.parse(str);
      if (!Number.isNaN(ms)) return ms;
    }
    return null;
  }

  function showToast(msg, variant = 'orange') {
    const stack = $('toastStack');
    if (!stack) return;
    const el = document.createElement('div');
    el.className = `toast toast--${variant}`;
    el.textContent = msg;
    stack.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transform = 'translateY(8px)';
      el.style.transition = 'opacity 0.25s ease, transform 0.25s ease';
      setTimeout(() => el.remove(), 260);
    }, 3200);
  }

  function showUndoToast(msg, actionLabel, onAction, variant = 'amber', durationMs = 5200) {
    const stack = $('toastStack');
    if (!stack) return;
    const el = document.createElement('div');
    el.className = `toast toast--${variant} toast--with-action`;
    const span = document.createElement('span');
    span.textContent = msg;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action-btn';
    btn.textContent = actionLabel || 'Undo';
    el.appendChild(span);
    el.appendChild(btn);
    stack.appendChild(el);

    let dismissed = false;
    const dismiss = () => {
      if (dismissed) return;
      dismissed = true;
      el.style.opacity = '0';
      el.style.transform = 'translateY(8px)';
      el.style.transition = 'opacity 0.22s ease, transform 0.22s ease';
      setTimeout(() => el.remove(), 230);
    };

    const timer = setTimeout(dismiss, durationMs);
    btn.addEventListener('click', async () => {
      clearTimeout(timer);
      btn.disabled = true;
      btn.textContent = 'Restoring…';
      try {
        if (typeof onAction === 'function') await onAction();
      } finally {
        dismiss();
      }
    });
  }

  // Pure-JS SHA-256 fallback so PKCE S256 also works if user opens over plain HTTP LAN IP
  function sha256FallbackBytes(ascii) {
    const rightRotate = (v, a) => (v >>> a) | (v << (32 - a));
    const maxWord = 4294967296;
    const words = [];
    const bytes = new TextEncoder().encode(ascii);
    const bitLen = bytes.length * 8;
    let hash = [];
    let k = [];
    let primeCounter = 0;
    const isComposite = {};
    for (let candidate = 2; primeCounter < 64; candidate++) {
      if (!isComposite[candidate]) {
        for (let i = 0; i < 313; i += candidate) isComposite[i] = candidate;
        hash[primeCounter] = (Math.pow(candidate, 0.5) * maxWord) | 0;
        k[primeCounter++] = (Math.pow(candidate, 1 / 3) * maxWord) | 0;
      }
    }
    const padded = new Uint8Array(((bytes.length + 9 + 63) & ~63));
    padded.set(bytes);
    padded[bytes.length] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(padded.length - 8, Math.floor(bitLen / maxWord), false);
    view.setUint32(padded.length - 4, bitLen >>> 0, false);

    for (let i = 0; i < padded.length; i += 4) {
      words.push(view.getUint32(i, false));
    }
    hash = hash.slice(0, 8);
    for (let j = 0; j < words.length; ) {
      const w = words.slice(j, (j += 16));
      const oldHash = hash.slice(0);
      for (let i = 0; i < 64; i++) {
        const w15 = w[i - 15];
        const w2 = w[i - 2];
        const a = hash[0];
        const e = hash[4];
        const t1 =
          hash[7] +
          (rightRotate(e, 6) ^ rightRotate(e, 11) ^ rightRotate(e, 25)) +
          ((e & hash[5]) ^ (~e & hash[6])) +
          k[i] +
          (w[i] =
            i < 16
              ? w[i]
              : (w[i - 16] +
                  (rightRotate(w15, 7) ^ rightRotate(w15, 18) ^ (w15 >>> 3)) +
                  w[i - 7] +
                  (rightRotate(w2, 17) ^ rightRotate(w2, 19) ^ (w2 >>> 10))) |
                0);
        const t2 =
          (rightRotate(a, 2) ^ rightRotate(a, 13) ^ rightRotate(a, 22)) +
          ((a & hash[1]) ^ (a & hash[2]) ^ (hash[1] & hash[2]));
        hash = [(t1 + t2) | 0].concat(hash);
        hash[4] = (hash[4] + t1) | 0;
        hash.pop();
      }
      for (let i = 0; i < 8; i++) hash[i] = (hash[i] + oldHash[i]) | 0;
    }
    const out = new Uint8Array(32);
    const outView = new DataView(out.buffer);
    for (let i = 0; i < 8; i++) outView.setUint32(i * 4, hash[i], false);
    return out;
  }

  function toBase64Url(uint8) {
    let bin = '';
    for (let i = 0; i < uint8.length; i++) bin += String.fromCharCode(uint8[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  async function computePkceChallenge(verifier) {
    if (window.crypto && window.crypto.subtle) {
      const buf = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
      return toBase64Url(new Uint8Array(buf));
    }
    return toBase64Url(sha256FallbackBytes(verifier));
  }

  function randomPkceVerifier() {
    const arr = new Uint8Array(40);
    if (window.crypto && window.crypto.getRandomValues) {
      window.crypto.getRandomValues(arr);
    } else {
      for (let i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 256);
    }
    return toBase64Url(arr);
  }

  // ==================== THEME ====================
  function initTheme() {
    const saved = localStorage.getItem(THEME_KEY);
    const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    const theme = saved || (prefersDark ? 'dark' : 'light');
    document.documentElement.setAttribute('data-theme', theme);
  }

  function toggleTheme() {
    const cur = document.documentElement.getAttribute('data-theme') || 'light';
    const next = cur === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem(THEME_KEY, next);
    if (typeof syncMapTheme === 'function') syncMapTheme();
  }

  // ==================== SESSION & API ====================
  function loadStoredSession() {
    try {
      const raw = localStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && parsed.token && parsed.authMode === 'google') return parsed;
    } catch {
      // ignore
    }
    return null;
  }

  function saveSession(session) {
    state.session = session;
    if (session) {
      localStorage.setItem(SESSION_KEY, JSON.stringify(session));
    } else {
      localStorage.removeItem(SESSION_KEY);
    }
  }

  function isRemoteAssignedSession(session = state.session) {
    return Boolean(
      session &&
        (session.useGatewayProxy === true ||
          session.isLocalNode === false ||
          (session.useGatewayProxy === undefined &&
            session.nodeId &&
            session.nodeId !== 'primary'))
    );
  }

  function canUseDirectNodeUrl(rawUrl) {
    if (!rawUrl || state.serverConfig.directNodeMedia === false) return null;
    try {
      const parsed = new URL(String(rawUrl));
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      if (parsed.origin === window.location.origin) return null;
      // Prevent browser Mixed Content blocks when webpage is served over HTTPS and storage node is HTTP-only
      if (window.location.protocol === 'https:' && parsed.protocol !== 'https:') {
        return null;
      }
      return parsed.origin;
    } catch {
      return null;
    }
  }

  async function probeDirectStorageNode() {
    state.directNodeActive = false;
    state.directNodeUrl = null;
    if (!state.session || !state.session.token || !isRemoteAssignedSession(state.session)) {
      return null;
    }
    const candidateOrigin = canUseDirectNodeUrl(state.session.serverUrl);
    if (!candidateOrigin) return null;

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 2000) : null;
    try {
      const res = await fetch(`${candidateOrigin}/api/whoami`, {
        method: 'GET',
        mode: 'cors',
        headers: authHeaders(),
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (timer) clearTimeout(timer);
      if (res.status === 401) {
        return { ok: false, unauthorized: true };
      }
      if (!res.ok) return null;
      const data = await res.json().catch(() => null);
      if (!data || !data.success) return null;
      state.directNodeActive = true;
      state.directNodeUrl = candidateOrigin;
      return { ok: true, unauthorized: false, whoami: data };
    } catch {
      if (timer) clearTimeout(timer);
      state.directNodeActive = false;
      state.directNodeUrl = null;
      return null;
    }
  }

  function apiUrlFor(path, { forceGateway = false } = {}) {
    // Prefer direct 1-hop fetching to the allocated HTTPS storage node when verified reachable via CORS.
    // Automatically falls back to the VPS Gateway's `/api/web-node/*` proxy for HTTP-only / private / unreachable nodes.
    const needsRemoteRouting = isRemoteAssignedSession(state.session);
    if (
      !forceGateway &&
      needsRemoteRouting &&
      state.directNodeActive &&
      state.directNodeUrl &&
      path.startsWith('/api/')
    ) {
      return `${state.directNodeUrl}${path}`;
    }
    const resolvedPath =
      needsRemoteRouting && path.startsWith('/api/')
        ? `/api/web-node/${path.slice(5)}`
        : path;
    return `${window.location.origin}${resolvedPath}`;
  }

  function authHeaders(extra = {}) {
    const h = { ...extra };
    const token = state.session && state.session.token;
    if (token) {
      h['Authorization'] = `Bearer ${token}`;
    }
    return h;
  }

  const TRANSIENT_RETRY_STATUSES = new Set([502, 503, 504]);
  const DEFAULT_READ_RETRY_DELAYS_MS = [300, 800, 1500];

  function isIdempotentReadMethod(method) {
    const m = String(method || 'GET').toUpperCase();
    return m === 'GET' || m === 'HEAD';
  }

  function sleepMs(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        reject(signal.reason || new DOMException('Aborted', 'AbortError'));
        return;
      }
      const timer = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      function onAbort() {
        clearTimeout(timer);
        reject(signal.reason || new DOMException('Aborted', 'AbortError'));
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function fetchWithRetry(url, options = {}, { delays = DEFAULT_READ_RETRY_DELAYS_MS } = {}) {
    const canRetry = isIdempotentReadMethod(options && options.method);
    const maxAttempts = canRetry ? delays.length + 1 : 1;
    let lastError = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const res = await fetch(url, options);
        if (canRetry && TRANSIENT_RETRY_STATUSES.has(res.status) && attempt < delays.length) {
          await sleepMs(delays[attempt], options && options.signal);
          continue;
        }
        return res;
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        if (options && options.signal && options.signal.aborted) throw err;
        lastError = err;
        const isNetworkError = err instanceof TypeError || /failed to fetch|networkerror|load failed/i.test(String(err && err.message));
        if (!canRetry || !isNetworkError || attempt >= delays.length) {
          throw err;
        }
        await sleepMs(delays[attempt], options && options.signal);
      }
    }
    throw lastError || new TypeError('Failed to fetch');
  }

  async function apiFetch(path, options = {}) {
    const usedDirect = Boolean(
      state.directNodeActive && state.directNodeUrl && isRemoteAssignedSession(state.session) && path.startsWith('/api/')
    );
    const url = apiUrlFor(path);
    const fetchOpts = {
      ...options,
      headers: authHeaders(options.headers || {}),
    };
    let res;
    try {
      res = await fetchWithRetry(url, fetchOpts);
    } catch (err) {
      // Live runtime failover: if direct storage-node connection drops or hits CORS, fall back to VPS Gateway seamlessly
      if (usedDirect && (!err || err.name !== 'AbortError')) {
        state.directNodeActive = false;
        state.directNodeUrl = null;
        res = await fetchWithRetry(apiUrlFor(path, { forceGateway: true }), fetchOpts);
      } else {
        throw err;
      }
    }
    if (res.status === 401 && state.session) {
      signOut(false);
      showToast('Session expired — please sign in again.', 'rose');
      openLoginModal();
      const err = new Error('Unauthorized');
      err.isUnauthorized = true;
      throw err;
    }
    return res;
  }

  function renderErrorBanner(container, message, className = 'error-banner') {
    if (!container) return;
    container.textContent = '';
    const el = document.createElement('div');
    el.className = className;
    el.textContent = String(message || 'An unexpected error occurred.');
    container.appendChild(el);
  }

  function mediaUrlWithAuth(path) {
    const base = apiUrlFor(path);
    const session = state.session;
    const token = session && session.token;
    if (!token) return base;
    // Same-origin /api/* and /api/web-node/* requests automatically carry the HttpOnly
    // `photohub_session` cookie set on login/exchange — avoid leaking long-lived JWTs in
    // <video src> query strings unless streaming cross-origin directly from a storage node
    // or using a legacy pre-cookie session.
    const isSameOrigin = base.startsWith(`${window.location.origin}/`) || base.startsWith('/');
    if (isSameOrigin && session.cookieAuth === true) {
      return base;
    }
    const sep = base.includes('?') ? '&' : '?';
    return `${base}${sep}apiKey=${encodeURIComponent(token)}`;
  }

  // ==================== NAVIGATION & VIEWS ====================
  function switchView(view) {
    if (view === 'gallery' && !state.session) {
      openLoginModal();
      return;
    }
    state.activeView = view;
    const isGallery = view === 'gallery';
    document.body.classList.toggle('is-gallery-view', isGallery);
    $('landingView').classList.toggle('hidden', isGallery);
    $('galleryView').classList.toggle('hidden', !isGallery);
    if ($('navSearchWrap')) $('navSearchWrap').classList.toggle('hidden', !isGallery);
    if ($('webUploadBtn')) $('webUploadBtn').classList.toggle('hidden', !isGallery);
    $('tabGuideBtn').classList.toggle('is-active', !isGallery);
    $('tabGalleryBtn').classList.toggle('is-active', isGallery);

    const targetPath = isGallery ? '/gallery' : '/';
    if (
      window.location.pathname === '/' ||
      window.location.pathname === '/gallery' ||
      window.location.pathname === '/about' ||
      window.location.pathname === '/pricing' ||
      window.location.pathname === '/auth/callback'
    ) {
      if (window.location.pathname !== targetPath || window.location.search) {
        window.history.replaceState({}, document.title, targetPath);
      }
    }

    if (isGallery && state.photos.length === 0 && !state.isLoadingPhotos) {
      loadGallery(false);
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function syncAdminMenuEntry() {
    const existing = $('popoverAdminLink');
    const existingStorageBtn = $('popoverServerStorageBtn');
    const isAdmin = Boolean(state.session && state.whoami && state.whoami.isAdmin === true);
    if (!isAdmin) {
      if (existing) existing.remove();
      if (existingStorageBtn) existingStorageBtn.remove();
      return;
    }
    const anchor = $('popoverAccountBtn');
    if (anchor && anchor.parentNode) {
      if (!existingStorageBtn) {
        const storageBtn = document.createElement('button');
        storageBtn.type = 'button';
        storageBtn.id = 'popoverServerStorageBtn';
        storageBtn.className = 'popover-item';
        storageBtn.setAttribute('role', 'menuitem');
        const iconSpan = document.createElement('span');
        iconSpan.className = 'popover-icon';
        iconSpan.setAttribute('aria-hidden', 'true');
        iconSpan.innerHTML =
          '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/></svg>';
        const labelSpan = document.createElement('span');
        labelSpan.className = 'popover-label';
        labelSpan.textContent = 'Server Storage Health';
        storageBtn.appendChild(iconSpan);
        storageBtn.appendChild(labelSpan);
        storageBtn.addEventListener('click', () => {
          closeUserPopover();
          openAccountSecurityModal().then(() => {
            const card = $('adminServerStorageCard');
            if (card && !card.classList.contains('hidden')) {
              card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            }
          });
        });
        anchor.insertAdjacentElement('afterend', storageBtn);
      }
      if (!existing) {
        const link = document.createElement('a');
        link.id = 'popoverAdminLink';
        link.className = 'popover-item';
        link.href = '/admin';
        link.setAttribute('role', 'menuitem');
        const iconSpan = document.createElement('span');
        iconSpan.className = 'popover-icon';
        iconSpan.setAttribute('aria-hidden', 'true');
        iconSpan.innerHTML =
          '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>';
        const labelSpan = document.createElement('span');
        labelSpan.className = 'popover-label';
        labelSpan.textContent = 'Admin Dashboard';
        link.appendChild(iconSpan);
        link.appendChild(labelSpan);
        const refNode = $('popoverServerStorageBtn') || anchor;
        refNode.insertAdjacentElement('afterend', link);
      }
    }
  }

  function updateAuthUI() {
    const signedIn = Boolean(state.session);
    $('navSignInBtn').classList.toggle('hidden', signedIn);
    $('navUserMenu').classList.toggle('hidden', !signedIn);
    $('heroSignInLabel').textContent = signedIn ? 'Open My Photos' : 'Sign In to My Photos';
    syncAdminMenuEntry();

    if (signedIn) {
      const displayName =
        (state.whoami && (state.whoami.name || state.whoami.email)) ||
        (state.session.user && (state.session.user.name || state.session.user.email)) ||
        'PhotoHub User';
      $('navUserName').textContent = displayName;
      $('navUserInitial').textContent = String(displayName).trim().charAt(0).toUpperCase() || 'P';
      const greeting =
        state.whoami && state.whoami.name ? `Hi, ${state.whoami.name.split(' ')[0]}` : 'Your Cloud Photos';
      if ($('galleryGreeting')) $('galleryGreeting').textContent = greeting;
      if ($('popoverUserName')) $('popoverUserName').textContent = displayName;
      updateStorageBanner(state.whoami && state.whoami.storage);
    }
  }

  function formatPlanLabel(planId) {
    const id = String(planId || 'free').toLowerCase();
    const map = { free: 'Free', plus: 'Plus', pro: 'Pro', ultra: 'Ultra', payg: 'PAYG', custom: 'Custom' };
    return map[id] || id.charAt(0).toUpperCase() + id.slice(1);
  }

  function updateStorageBanner(storage) {
    const fillBar = $('storageFillBar');
    const planBadge = $('storagePlanBadge');
    const upgradeBtn = $('storageUpgradeBtn');
    const accountPlanSummary = $('accountPlanSummary');

    if (!storage) {
      $('storageUsedLabel').textContent = `${state.totalPhotos} items`;
      $('storageQuotaLabel').textContent = 'Connected';
      fillBar.style.width = '12%';
      fillBar.classList.remove('is-warn', 'is-danger');
      $('storageSplitLabel').textContent = 'Full quality & small copies synced';
      return;
    }
    const used = Number(storage.usedBytes) || 0;
    const quota = Number(storage.quotaBytes) || 0;
    const masters = Number(storage.mastersBytes) || 0;
    const proxies = Number(storage.proxiesBytes) || 0;
    const planId = String(storage.plan || 'free').toLowerCase();
    const planName = formatPlanLabel(planId);
    const isUnlimited = quota <= 0;
    const pctRaw = !isUnlimited ? (used / quota) * 100 : 0;
    const pct = !isUnlimited ? Math.min(100, Math.max(2, Math.round(pctRaw))) : (used > 0 ? 24 : 4);
    const isOver = Boolean(storage.isOverQuota) || (!isUnlimited && used >= quota);

    $('storageUsedLabel').textContent = `Cloud Space Used: ${formatBytes(used)}`;
    if (!isUnlimited) {
      $('storageQuotaLabel').textContent = `${formatBytes(quota)} (${Math.min(100, Math.round(pctRaw))}%)`;
    } else {
      $('storageQuotaLabel').textContent = 'Unlimited';
    }
    fillBar.style.width = `${pct}%`;
    fillBar.classList.toggle('is-danger', !isUnlimited && (isOver || pctRaw >= 95));
    fillBar.classList.toggle('is-warn', !isUnlimited && !isOver && pctRaw >= 80 && pctRaw < 95);

    const walletSen = Math.max(0, Number(storage.walletBalanceSen) || 0);
    const quotaShort = isUnlimited ? 'Unlimited' : formatBytes(quota);
    const pillText =
      planId === 'payg'
        ? `PAYG · ${formatPlanPrice(walletSen, state.billing.currency, { allowZero: true })} credit`
        : `${planName} · ${quotaShort}`;
    if (planBadge) {
      planBadge.textContent = isOver ? `${pillText} · Full` : pillText;
      planBadge.classList.toggle('plan-pill--paid', planId !== 'free' && !isOver);
      planBadge.classList.toggle('plan-pill--danger', isOver);
    }
    if (upgradeBtn) {
      upgradeBtn.textContent = planId === 'payg' ? 'Top Up' : planId === 'free' || isOver ? 'Upgrade / Top Up' : 'Manage Plan';
    }
    if (accountPlanSummary) {
      accountPlanSummary.textContent = `${pillText} · ${formatBytes(used)} used`;
    }

    const folderSuffix = (() => {
      const folder = state.whoami && state.whoami.userFolder ? String(state.whoami.userFolder).trim() : '';
      const node = state.whoami && state.whoami.nodeId ? String(state.whoami.nodeId).trim() : '';
      const parts = [];
      if (folder) parts.push(`Folder: ${folder}`);
      if (node) parts.push(`Node: ${node}`);
      return parts.length > 0 ? ` · ${parts.join(' · ')}` : '';
    })();
    if (folderSuffix && $('navUserChip')) {
      $('navUserChip').title = `Account & Devices · ${folderSuffix.slice(3)}`;
    }
    $('storageSplitLabel').textContent = `Full Quality ${formatBytes(masters)} · Small Copies ${formatBytes(proxies)}`;
    $('storageSplitLabel').title = folderSuffix ? folderSuffix.slice(3) : '';

    // Show slim inline storage alert banner ONLY when >= 85% full or 100% full
    const alertBanner = $('storageAlertBanner');
    const alertText = $('storageAlertText');
    if (alertBanner && alertText) {
      if (!isUnlimited && (isOver || pctRaw >= 85)) {
        alertBanner.classList.remove('hidden');
        alertBanner.classList.toggle('is-danger', isOver || pctRaw >= 100);
        alertText.textContent = isOver || pctRaw >= 100
          ? `Storage full (${formatBytes(used)} / ${formatBytes(quota)}) — upgrade or top up to keep backing up.`
          : `Storage ${Math.round(pctRaw)}% full (${formatBytes(used)} / ${formatBytes(quota)}).`;
      } else {
        alertBanner.classList.add('hidden');
      }
    }
  }

  // ==================== PLANS, PRICING & SUBSCRIPTION BILLING ====================
  const PENDING_PLAN_STORAGE_KEY = 'photohub_pending_plan';

  function safeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatPlanPrice(cents, currency, { allowZero = false } = {}) {
    const cur = String(currency || state.billing.currency || 'MYR').toUpperCase();
    const rawNum = Number(cents) || 0;
    const sign = rawNum < 0 ? '-' : '';
    const amount = Math.abs(rawNum) / 100;
    if (amount === 0 && !allowZero) return 'Free';
    if (cur === 'MYR') {
      return `${sign}RM ${amount.toFixed(amount % 1 === 0 && !allowZero ? 0 : 2)}`;
    }
    try {
      return (
        sign +
        new Intl.NumberFormat(undefined, {
          style: 'currency',
          currency: cur,
          minimumFractionDigits: amount % 1 === 0 && !allowZero ? 0 : 2,
          maximumFractionDigits: 2,
        }).format(amount)
      );
    } catch {
      return `${sign}${cur} ${amount.toFixed(2)}`;
    }
  }

  function updatePaygEstimator(gbValue) {
    const payg = state.billing.payg || { freeGb: 20, rateSenPerGbMonth: 4.5 };
    const gb = Math.max(20, Math.round(Number(gbValue) || 150));
    const billableGb = Math.max(0, gb - (Number(payg.freeGb) || 20));
    const monthlySen = Math.round(billableGb * (Number(payg.rateSenPerGbMonth) || 4.5));
    const cur = state.billing.currency || 'MYR';

    if ($('paygEstimatorGbLabel')) {
      $('paygEstimatorGbLabel').textContent = gb >= 1000 ? `${(gb / 1000).toFixed(gb % 1000 === 0 ? 0 : 2)} TB (${gb} GB)` : `${gb} GB`;
    }
    if ($('paygEstimatorBillableLabel')) {
      $('paygEstimatorBillableLabel').textContent =
        billableGb > 0
          ? `${billableGb} GB billable (first ${payg.freeGb} GB free)`
          : `Covered 100% by your free ${payg.freeGb} GB tier!`;
    }
    if ($('paygEstimatorCost')) {
      $('paygEstimatorCost').innerHTML = `${safeHtml(formatPlanPrice(monthlySen, cur, { allowZero: true }))}<span>/mo</span>`;
    }
    if ($('paygEstimatorCompare')) {
      let icloudLabel = 'iCloud+ 50 GB (RM 4.90/mo)';
      if (gb > 200) icloudLabel = 'iCloud+ 2 TB (RM 44.90/mo)';
      else if (gb > 50) icloudLabel = 'iCloud+ 200 GB (RM 14.90/mo)';
      $('paygEstimatorCompare').textContent = `vs. ${icloudLabel}`;
    }
  }

  function setBillingInterval(interval) {
    state.billing.interval = interval === 'yearly' ? 'yearly' : 'monthly';
    for (const toggleId of ['landingBillingToggle', 'modalBillingToggle']) {
      const wrap = $(toggleId);
      if (!wrap) continue;
      wrap.querySelectorAll('[data-billing-interval]').forEach((btn) => {
        const active = btn.dataset.billingInterval === state.billing.interval;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
      });
    }
    renderAllPricingGrids();
  }

  async function loadBillingPlans() {
    try {
      const res = await fetchWithRetry('/api/billing/plans', { headers: { Accept: 'application/json' } });
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      if (!data || !data.success || !Array.isArray(data.plans)) return;
      state.billing.provider = data.provider || 'manual';
      state.billing.currency = data.currency || 'MYR';
      state.billing.plans = data.plans;
      if (data.payg) state.billing.payg = data.payg;
      renderAllPricingGrids();
      if ($('paygEstimatorSlider')) {
        updatePaygEstimator($('paygEstimatorSlider').value);
      }
    } catch {
      // Non-fatal: landing page remains usable even if offline
    }
  }

  async function loadBillingStatus() {
    if (!state.session) return null;
    try {
      const res = await apiFetch('/api/billing/status');
      if (!res.ok) return null;
      const data = await res.json().catch(() => null);
      if (!data || !data.success) return null;
      state.billing.provider = data.provider || state.billing.provider;
      state.billing.currency = data.currency || state.billing.currency;
      if (Array.isArray(data.plans) && data.plans.length > 0) {
        state.billing.plans = data.plans;
      }
      state.billing.status = data;
      state.billing.orders = Array.isArray(data.orders) ? data.orders : [];
      if (data.storage && state.whoami) {
        state.whoami.storage = { ...(state.whoami.storage || {}), ...data.storage };
        updateStorageBanner(state.whoami.storage);
      }
      renderBillingModalSummary();
      renderAllPricingGrids();
      return data;
    } catch {
      return null;
    }
  }

  function renderPricingGridInto(containerId, { isModal = false } = {}) {
    const grid = $(containerId);
    if (!grid) return;
    const plans = state.billing.plans || [];
    if (plans.length === 0) {
      grid.innerHTML = '<div class="muted-text" style="grid-column:1/-1;text-align:center;padding:18px;">Loading storage plans…</div>';
      return;
    }

    const interval = state.billing.interval;
    const currentPlanId =
      (state.billing.status && state.billing.status.plan) ||
      (state.whoami && state.whoami.storage && state.whoami.storage.plan) ||
      'free';
    const currentQuota =
      (state.whoami && state.whoami.storage && Number(state.whoami.storage.quotaBytes)) || 0;

    grid.innerHTML = plans
      .map((plan) => {
        const isCurrent = Boolean(state.session) && String(currentPlanId).toLowerCase() === String(plan.id).toLowerCase();
        const isPopular = Boolean(plan.popular);
        const cents = interval === 'yearly' ? plan.yearlyPriceCents : plan.monthlyPriceCents;
        const priceStr = formatPlanPrice(cents, state.billing.currency);
        const periodStr = cents > 0 ? (interval === 'yearly' ? '/ year' : '/ month') : 'forever';
        const quotaLabel = plan.quotaGb >= 1000 ? `${(plan.quotaGb / 1000).toFixed(plan.quotaGb % 1000 === 0 ? 0 : 1)} TB` : `${plan.quotaGb} GB`;

        let badgeHtml = '';
        if (isCurrent) {
          badgeHtml = '<span class="plan-badge plan-badge--current">Current Plan</span>';
        } else if (isPopular) {
          badgeHtml = '<span class="plan-badge">Most Popular</span>';
        }

        let ctaLabel = plan.id === 'free' ? 'Start Free' : `Upgrade to ${plan.name}`;
        let ctaDisabled = false;
        if (isCurrent) {
          ctaLabel = 'Current Plan';
          ctaDisabled = true;
        } else if (state.session && plan.id === 'free') {
          ctaLabel = currentQuota > 0 && currentPlanId !== 'free' ? 'Included Free Tier' : 'Current Plan';
          ctaDisabled = true;
        } else if (state.billing.checkoutBusy) {
          ctaDisabled = true;
        }

        const features = Array.isArray(plan.features) ? plan.features : [];
        const cardClass = [
          'plan-card',
          isPopular && !isCurrent ? 'plan-card--popular' : '',
          isCurrent ? 'plan-card--current' : '',
        ]
          .filter(Boolean)
          .join(' ');

        return `
          <article class="${cardClass}">
            ${badgeHtml}
            <div class="plan-name">${safeHtml(plan.name)}</div>
            <div class="plan-quota">${safeHtml(quotaLabel)} Cloud Storage</div>
            <div class="plan-price-row">
              <span class="plan-price">${safeHtml(priceStr)}</span>
              <span class="plan-period">${safeHtml(periodStr)}</span>
            </div>
            <p class="plan-desc">${safeHtml(plan.description || '')}</p>
            <ul class="plan-features">
              ${features.map((f) => `<li><span class="chk">✓</span><span>${safeHtml(f)}</span></li>`).join('')}
            </ul>
            <button
              type="button"
              class="${isPopular && !isCurrent ? 'btn-primary' : 'btn-soft'} btn-sm btn-full"
              data-choose-plan="${safeHtml(plan.id)}"
              data-plan-context="${isModal ? 'modal' : 'landing'}"
              ${ctaDisabled ? 'disabled' : ''}
            >
              ${safeHtml(ctaLabel)}
            </button>
          </article>
        `;
      })
      .join('');
  }

  function renderAllPricingGrids() {
    renderPricingGridInto('landingPlansGrid', { isModal: false });
    renderPricingGridInto('billingPlansGrid', { isModal: true });
  }

  function renderBillingModalSummary() {
    const status = state.billing.status;
    const storage = (status && status.storage) || (state.whoami && state.whoami.storage) || null;
    const planId = String((status && status.plan) || (storage && storage.plan) || 'free').toLowerCase();
    const subStatus = String((status && status.subscriptionStatus) || (storage && storage.subscriptionStatus) || 'none').toLowerCase();
    const expiresAt = (status && status.subscriptionExpiresAt) || (storage && storage.subscriptionExpiresAt) || null;
    const used = Number(storage && storage.usedBytes) || 0;
    const quota = Number(storage && storage.quotaBytes) || 0;
    const isUnlimited = quota <= 0;

    const badge = $('billingCurrentPlanBadge');
    if (badge) {
      badge.textContent = `${formatPlanLabel(planId)} · ${isUnlimited ? 'Unlimited' : formatBytes(quota)}`;
      badge.classList.toggle('plan-pill--paid', planId !== 'free');
      badge.classList.toggle('plan-pill--danger', Boolean(storage && storage.isOverQuota));
    }

    const statusEl = $('billingStatusText');
    if (statusEl) {
      const expStr = expiresAt ? new Date(expiresAt).toLocaleDateString() : '';
      if (subStatus === 'active') {
        statusEl.textContent = expStr ? `Active · Renews / valid until ${expStr}` : 'Active subscription';
      } else if (subStatus === 'canceling') {
        statusEl.textContent = expStr ? `Cancels on ${expStr} (access continues until then)` : 'Canceling at period end';
      } else if (subStatus === 'expired') {
        statusEl.textContent = 'Subscription expired · Reverted to 20 GB Free tier';
      } else {
        statusEl.textContent = planId === 'free' ? 'Free 20 GB tier' : 'Active plan';
      }
    }

    const cancelBtn = $('billingCancelRenewalBtn');
    if (cancelBtn) {
      cancelBtn.classList.toggle('hidden', !(planId !== 'free' && subStatus === 'active'));
    }

    const usageFill = $('billingUsageFill');
    const usageText = $('billingUsageText');
    if (usageFill && usageText) {
      if (isUnlimited) {
        usageFill.style.width = used > 0 ? '20%' : '4%';
        usageFill.classList.remove('is-warn', 'is-danger');
        usageText.textContent = `${formatBytes(used)} used · Unlimited quota`;
      } else {
        const pctRaw = (used / quota) * 100;
        usageFill.style.width = `${Math.min(100, Math.max(2, Math.round(pctRaw)))}%`;
        usageFill.classList.toggle('is-danger', pctRaw >= 95);
        usageFill.classList.toggle('is-warn', pctRaw >= 80 && pctRaw < 95);
        usageText.textContent = `${formatBytes(used)} of ${formatBytes(quota)} used (${Math.min(100, Math.round(pctRaw))}%)`;
      }
    }

    const walletSen = Math.max(
      0,
      Number((status && status.walletBalanceSen) ?? (storage && storage.walletBalanceSen)) || 0
    );
    const estBurnSen = Math.max(0, Number(status && status.estimatedMonthlyBurnSen) || 0);
    const estDays = status ? status.estimatedDaysRemaining : null;
    if ($('billingWalletBalance')) {
      $('billingWalletBalance').textContent = formatPlanPrice(walletSen, state.billing.currency, { allowZero: true });
    }
    if ($('billingWalletRunway')) {
      if (walletSen <= 0) {
        $('billingWalletRunway').textContent = 'First 20 GB free · Top up RM 10+ to unlock dynamic PAYG storage up to 5 TB';
      } else if (estBurnSen <= 0) {
        $('billingWalletRunway').textContent = 'Currently within your 20 GB free allowance (RM 0.00/mo burn)';
      } else {
        const burnStr = formatPlanPrice(estBurnSen, state.billing.currency, { allowZero: true });
        const daysStr = estDays !== null && estDays !== undefined ? ` · ~${estDays} days remaining` : '';
        $('billingWalletRunway').textContent = `Est. burn ${burnStr}/mo at current usage${daysStr}`;
      }
    }

    const ordersSec = $('billingOrdersSection');
    const ordersList = $('billingOrdersList');
    const orders = state.billing.orders || [];
    if (ordersSec && ordersList) {
      if (orders.length === 0) {
        ordersSec.classList.add('hidden');
      } else {
        ordersSec.classList.remove('hidden');
        ordersList.innerHTML = orders
          .slice(0, 8)
          .map((o) => {
            const dt = o.createdAt ? new Date(o.createdAt).toLocaleDateString() : '';
            const sen = o.amountSen !== undefined ? o.amountSen : o.amountCents;
            const price = formatPlanPrice(sen, o.currency, { allowZero: true });
            const kindLabel =
              o.kind === 'payg_daily_deduction'
                ? 'Daily PAYG Usage'
                : o.kind === 'payg_topup'
                  ? 'PAYG Wallet Top-Up'
                  : o.kind === 'admin_adjustment'
                    ? 'Admin Wallet Adjustment'
                    : `${o.planName || o.planId} (${o.interval || 'monthly'})`;
            return `
              <div class="manage-item">
                <div>
                  <strong>${safeHtml(kindLabel)}</strong>
                  <div class="muted-text" style="font-size:12px;">${safeHtml(o.note || o.orderId)} · ${safeHtml(price)} · ${safeHtml(dt)}</div>
                </div>
                <span class="plan-pill ${o.status === 'paid' ? 'plan-pill--paid' : o.status === 'rejected' ? 'plan-pill--danger' : ''}">${safeHtml(o.status)}</span>
              </div>
            `;
          })
          .join('');
      }
    }
  }

  async function openBillingModal(noticeHtml = '', noticeWarn = false) {
    if (!state.session) {
      openLoginModal();
      return;
    }
    const modal = $('billingModal');
    if (!modal) return;
    const notice = $('billingOrderNotice');
    if (notice) {
      if (noticeHtml) {
        notice.innerHTML = noticeHtml;
        notice.classList.toggle('billing-notice--warn', Boolean(noticeWarn));
        notice.classList.remove('hidden');
      } else {
        notice.classList.add('hidden');
      }
    }
    modal.classList.remove('hidden');
    renderBillingModalSummary();
    renderAllPricingGrids();
    if (state.billing.plans.length === 0) {
      await loadBillingPlans();
    }
    await loadBillingStatus();
  }

  function closeBillingModal() {
    if ($('billingModal')) $('billingModal').classList.add('hidden');
  }

  async function startPlanCheckout(planId) {
    if (!planId || planId === 'free') {
      if (!state.session) openLoginModal();
      return;
    }
    if (!state.session) {
      try {
        sessionStorage.setItem(
          PENDING_PLAN_STORAGE_KEY,
          JSON.stringify({ planId, interval: state.billing.interval })
        );
      } catch {}
      openLoginModal();
      return;
    }

    state.billing.checkoutBusy = true;
    renderAllPricingGrids();
    try {
      const res = await apiFetch('/api/billing/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          planId,
          interval: state.billing.interval,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Could not start plan checkout.');
      }

      if (data.checkoutUrl) {
        showToast('Redirecting to secure checkout…', 'mint');
        window.location.assign(data.checkoutUrl);
        return;
      }

      // Manual / admin-approved checkout fallback
      const refId = safeHtml(data.orderId || '');
      const instructions = safeHtml(
        data.instructions || 'Your upgrade request has been recorded and is awaiting admin approval.'
      );
      await loadBillingStatus();
      openBillingModal(
        `<strong>Upgrade Request Recorded</strong> · Reference: <code>${refId}</code><br/>${instructions}`,
        false
      );
      showToast('Upgrade request submitted!', 'mint');
    } catch (err) {
      showToast(err.message || 'Could not start checkout.', 'rose');
    } finally {
      state.billing.checkoutBusy = false;
      renderAllPricingGrids();
    }
  }

  async function startPaygTopUp(topUpAmountSen) {
    const cleanSen = Math.round(Number(topUpAmountSen) || 0);
    if (!Number.isFinite(cleanSen) || cleanSen < 1000) {
      showToast('Minimum PAYG wallet top-up is RM 10.', 'amber');
      return;
    }
    if (!state.session) {
      try {
        sessionStorage.setItem(
          PENDING_PLAN_STORAGE_KEY,
          JSON.stringify({ planId: 'payg', topUpAmountSen: cleanSen })
        );
      } catch {}
      openLoginModal();
      return;
    }

    state.billing.checkoutBusy = true;
    renderAllPricingGrids();
    try {
      const res = await apiFetch('/api/billing/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          planId: 'payg',
          topUpAmountSen: cleanSen,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Could not start PAYG top-up checkout.');
      }
      if (data.checkoutUrl) {
        showToast('Redirecting to secure Stripe checkout…', 'mint');
        window.location.assign(data.checkoutUrl);
        return;
      }
      const refId = safeHtml(data.orderId || '');
      const amt = safeHtml(formatPlanPrice(cleanSen, state.billing.currency, { allowZero: true }));
      await loadBillingStatus();
      openBillingModal(
        `<strong>PAYG Top-Up Request Recorded (${amt})</strong> · Reference: <code>${refId}</code><br/>Your top-up request has been submitted and is awaiting approval.`,
        false
      );
      showToast('PAYG top-up request submitted!', 'mint');
    } catch (err) {
      showToast(err.message || 'Could not start PAYG top-up.', 'rose');
    } finally {
      state.billing.checkoutBusy = false;
      renderAllPricingGrids();
    }
  }

  async function cancelBillingSubscription() {
    const btn = $('billingCancelRenewalBtn');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Canceling…';
    }
    try {
      const res = await apiFetch('/api/billing/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Could not cancel subscription renewal.');
      }
      showToast(data.message || 'Renewal cancelled. Your quota stays active until period end.', 'amber');
      await loadBillingStatus();
    } catch (err) {
      showToast(err.message || 'Could not cancel renewal.', 'rose');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Cancel Renewal';
      }
    }
  }

  function scrollToPricingSection() {
    if (state.session && state.activeView === 'gallery') {
      openBillingModal();
      return;
    }
    if (state.activeView !== 'landing') {
      switchView('landing');
    }
    const sec = $('pricingSection');
    if (sec) {
      sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  // ==================== LOGIN FLOW (GOOGLE OAUTH PKCE) ====================
  function openLoginModal(errorMsg = '') {
    const googleReady = Boolean(state.serverConfig.googleEnabled);
    const googleBtn = $('googleSignInBtn');
    googleBtn.disabled = !googleReady;

    const errEl = $('loginErrorBanner');
    const displayErr =
      errorMsg ||
      (!googleReady
        ? 'Google Login is not configured on this server yet. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env.'
        : '');
    if (displayErr) {
      errEl.textContent = displayErr;
      errEl.classList.remove('hidden');
    } else {
      errEl.classList.add('hidden');
    }
    $('loginModal').classList.remove('hidden');
  }

  function closeLoginModal() {
    $('loginModal').classList.add('hidden');
  }

  function storePkceVerifier(verifier) {
    const payload = JSON.stringify({ v: verifier, exp: Date.now() + 10 * 60 * 1000 });
    try {
      sessionStorage.setItem(PKCE_KEY, payload);
    } catch {
      // ignore storage quota/privacy restrictions
    }
    try {
      localStorage.setItem(PKCE_KEY, payload);
    } catch {
      // ignore storage quota/privacy restrictions
    }
  }

  function consumePkceVerifier() {
    let raw = null;
    try {
      raw = sessionStorage.getItem(PKCE_KEY);
      sessionStorage.removeItem(PKCE_KEY);
    } catch {
      // ignore
    }
    let fallbackRaw = null;
    try {
      fallbackRaw = localStorage.getItem(PKCE_KEY);
      localStorage.removeItem(PKCE_KEY);
    } catch {
      // ignore
    }
    const candidate = raw || fallbackRaw;
    if (!candidate) return null;
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed.v === 'string') {
        if (parsed.exp && Date.now() > parsed.exp) return null;
        return parsed.v;
      }
    } catch {
      // Support legacy raw string value
      return candidate;
    }
    return null;
  }

  async function startGoogleLogin() {
    if (!state.serverConfig.googleEnabled) {
      openLoginModal(
        state.serverConfig.hasExternalGateway
          ? 'Could not reach Google Login on your configured GATEWAY_URL backend.'
          : 'Google Login is not configured on this server yet.'
      );
      return;
    }
    try {
      const verifier = randomPkceVerifier();
      const challenge = await computePkceChallenge(verifier);
      storePkceVerifier(verifier);
      const redirectUri = `${window.location.origin}/auth/callback`;
      const authBase = state.serverConfig.gatewayUrl || window.location.origin;
      const startUrl = new URL('/api/auth/google/start', authBase);
      startUrl.searchParams.set('code_challenge', challenge);
      startUrl.searchParams.set('redirect_uri', redirectUri);
      window.location.href = startUrl.toString();
    } catch (err) {
      openLoginModal(err.message || 'Could not start Google sign-in.');
    }
  }

  async function handleOAuthCallbackIfPresent() {
    const params = new URLSearchParams(window.location.search);
    const oauthErr = params.get('error');
    const code = params.get('code');
    if (!oauthErr && !code) return false;

    // Clean callback params from URL immediately
    window.history.replaceState({}, document.title, '/');

    if (oauthErr) {
      openLoginModal(oauthErr);
      return false;
    }

    const verifier = consumePkceVerifier();
    if (!verifier) {
      openLoginModal('Sign-in session expired. Please try Google Sign-In again.');
      return false;
    }

    $('splashStatusText').textContent = 'Completing Google sign-in…';
    try {
      const res = await fetch('/api/auth/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, codeVerifier: verifier }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success || !data.token) {
        openLoginModal(data.error || 'Could not exchange login code.');
        return false;
      }

      saveSession({
        token: data.token,
        serverUrl: data.serverUrl || window.location.origin,
        nodeId: data.nodeId || 'primary',
        isLocalNode: data.isLocalNode !== false,
        useGatewayProxy: data.isLocalNode === false,
        cookieAuth: true,
        authMode: 'google',
        user: data.user || null,
      });
      showToast('Signed in with Google!', 'mint');
      return true;
    } catch (err) {
      openLoginModal(err.message || 'Network error while completing Google sign-in.');
      return false;
    }
  }

  function clearLbPreviewCache() {
    for (const url of lbPreviewCache.values()) {
      URL.revokeObjectURL(url);
    }
    lbPreviewCache.clear();
    lbPreviewInFlight.clear();
  }

  function fetchLightboxPreviewCached(hash) {
    if (!hash) return Promise.resolve(null);
    if (lbPreviewCache.has(hash)) {
      const url = lbPreviewCache.get(hash);
      lbPreviewCache.delete(hash);
      lbPreviewCache.set(hash, url);
      return Promise.resolve(url);
    }
    if (lbPreviewInFlight.has(hash)) {
      return lbPreviewInFlight.get(hash);
    }
    const p = apiFetch(`/api/photo/${encodeURIComponent(hash)}/preview`)
      .then((res) => (res.ok ? res.blob() : null))
      .then((blob) => {
        if (!blob || blob.size === 0) return null;
        const objUrl = URL.createObjectURL(blob);
        lbPreviewCache.set(hash, objUrl);
        if (lbPreviewCache.size > MAX_LB_CACHE) {
          const oldest = lbPreviewCache.keys().next().value;
          const oldUrl = lbPreviewCache.get(oldest);
          lbPreviewCache.delete(oldest);
          if (oldUrl) URL.revokeObjectURL(oldUrl);
        }
        return objUrl;
      })
      .catch(() => null)
      .finally(() => {
        lbPreviewInFlight.delete(hash);
      });
    lbPreviewInFlight.set(hash, p);
    return p;
  }

  function preloadAdjacentLightboxItems(index) {
    for (const delta of [1, -1, 2, -2]) {
      const neighbor = state.visibleFlatPhotos[index + delta];
      if (neighbor && !isVideoPhoto(neighbor)) {
        fetchLightboxPreviewCached(neighbor.hash);
      }
    }
  }

  // ==================== SHARED STORAGE POOL (ACCOUNT & DEVICES) ====================
  const POOL_BYTES_PER_GB = 1000 * 1000 * 1000;
  const sharedPoolState = {
    pool: null,
    inviteOpen: false,
    inviteMode: 'unlimited',
    inviteCapGb: '',
    lastInviteUrl: '',
    editingMemberId: null,
  };

  function createPoolSvg(kind) {
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('class', 'pool-svg-icon');
    svg.setAttribute('width', '18');
    svg.setAttribute('height', '18');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.75');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const paths = {
      'user-plus': [
        '<path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path>',
        '<circle cx="8.5" cy="7" r="4"></circle>',
        '<line x1="20" y1="8" x2="20" y2="14"></line>',
        '<line x1="23" y1="11" x2="17" y2="11"></line>',
      ],
      copy: [
        '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>',
        '<path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>',
      ],
      'log-out': [
        '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"></path>',
        '<polyline points="16 17 21 12 16 7"></polyline>',
        '<line x1="21" y1="12" x2="9" y2="12"></line>',
      ],
      link: [
        '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path>',
        '<path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path>',
      ],
    };
    svg.innerHTML = (paths[kind] || []).join('');
    return svg;
  }

  function extractPoolInviteToken(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return '';
    try {
      if (/^https?:\/\//i.test(trimmed)) {
        const parsed = new URL(trimmed);
        const tokenParam = parsed.searchParams.get('token');
        if (tokenParam) return tokenParam.trim();
      }
    } catch (_) {
      // Fall through to query regex
    }
    const match = trimmed.match(/[?&]token=([^&#\s]+)/i);
    if (match && match[1]) {
      try {
        return decodeURIComponent(match[1]).trim();
      } catch (_) {
        return match[1].trim();
      }
    }
    return trimmed;
  }

  async function syncProfileStorageAfterPoolChange() {
    try {
      const res = await apiFetch('/api/storage');
      if (!res.ok) return;
      const data = await res.json().catch(() => ({}));
      const storage = data.storage || data;
      if (storage && typeof storage === 'object') {
        updateStorageBanner(storage);
      }
    } catch (_) {
      // Non-blocking sync
    }
  }

  async function loadSharedStoragePool() {
    const bodyEl = $('poolDynamicBody');
    if (!$('accountSharedStorageCard') || !bodyEl) return;
    try {
      const res = await apiFetch('/api/storage-pool');
      const data = await res.json().catch(() => ({}));
      let pool = res.ok && data && data.pool ? data.pool : null;

      if (!pool) {
        const meRes = await apiFetch('/api/me');
        const meData = await meRes.json().catch(() => ({}));
        if (meRes.ok && meData) {
          const totalQuotaBytes = Math.max(0, Number(meData.quotaBytes) || 0);
          const selfUsedBytes = Math.max(0, Number(meData.usedBytes) || 0);
          const poolFreeBytes = Math.max(0, totalQuotaBytes - selfUsedBytes);
          pool = {
            role: 'owner',
            totalQuotaBytes,
            selfUsedBytes,
            othersUsedBytes: 0,
            poolUsedBytes: selfUsedBytes,
            poolFreeBytes,
            friendCount: 0,
            maxFriends: 5,
            remainingFriendSlots: 5,
            members: [],
          };
        }
      }

      if (!pool) {
        bodyEl.textContent = '';
        const err = document.createElement('div');
        err.className = 'muted-text';
        err.style.fontSize = '12.5px';
        err.textContent = 'Shared storage details are unavailable right now.';
        bodyEl.appendChild(err);
        return;
      }

      sharedPoolState.pool = pool;
      renderSharedStoragePool(pool);
    } catch (err) {
      bodyEl.textContent = '';
      const msg = document.createElement('div');
      msg.className = 'pool-inline-error';
      msg.textContent = (err && err.message) || 'Could not load shared storage pool.';
      bodyEl.appendChild(msg);
    }
  }

  function renderSharedStoragePool(pool) {
    const usageSummaryEl = $('poolUsageSummary');
    const slotsPillEl = $('poolSlotsPill');
    const barSelfEl = $('poolBarSelf');
    const barOthersEl = $('poolBarOthers');
    const barFreeEl = $('poolBarFree');
    const legendEl = $('poolLegend');
    const bodyEl = $('poolDynamicBody');
    if (!bodyEl) return;

    const total = Math.max(0, Number(pool.totalQuotaBytes) || 0);
    const selfUsed = Math.max(0, Number(pool.selfUsedBytes ?? pool.yourUsedBytes) || 0);
    const othersUsed = Math.max(0, Number(pool.othersUsedBytes ?? pool.otherMembersUsedBytes) || 0);
    const poolUsed = Math.max(0, Number(pool.poolUsedBytes ?? (selfUsed + othersUsed)) || 0);
    const poolFree = Math.max(0, Number(pool.poolFreeBytes ?? Math.max(0, total - poolUsed)) || 0);
    const members = Array.isArray(pool.members) ? pool.members : [];
    const friendCount = Number.isFinite(Number(pool.friendCount)) ? Number(pool.friendCount) : members.length;
    const maxFriends = Math.max(1, Number(pool.maxFriends) || 5);
    const remainingSlots = Number.isFinite(Number(pool.remainingFriendSlots))
      ? Math.max(0, Number(pool.remainingFriendSlots))
      : Math.max(0, maxFriends - friendCount);
    const isMember = pool.role === 'member';

    if (usageSummaryEl) {
      usageSummaryEl.textContent = `${formatBytes(poolUsed)} / ${total > 0 ? formatBytes(total) : 'Unlimited'}`;
    }

    if (slotsPillEl) {
      if (isMember) {
        slotsPillEl.textContent = 'Shared pool member';
        slotsPillEl.classList.remove('hidden');
      } else {
        slotsPillEl.textContent = `${friendCount} of ${maxFriends} friends`;
        slotsPillEl.classList.remove('hidden');
      }
    }

    const denom = total > 0 ? total : Math.max(1, selfUsed + othersUsed + poolFree);
    const selfPct = Math.min(100, (selfUsed / denom) * 100);
    const othersPct = Math.min(100 - selfPct, (othersUsed / denom) * 100);
    const freePct = Math.max(0, 100 - selfPct - othersPct);

    if (barSelfEl) {
      barSelfEl.style.width = `${selfPct}%`;
      barSelfEl.classList.toggle('is-nonzero', selfUsed > 0);
    }
    if (barOthersEl) {
      barOthersEl.style.width = `${othersPct}%`;
      barOthersEl.classList.toggle('is-nonzero', othersUsed > 0);
    }
    if (barFreeEl) {
      barFreeEl.style.width = `${freePct}%`;
      barFreeEl.classList.toggle('is-nonzero', poolFree > 0);
    }

    if (legendEl) {
      legendEl.textContent = '';
      const legendItems = [
        { cls: 'pool-dot--self', label: `You · ${formatBytes(selfUsed)}` },
        { cls: 'pool-dot--others', label: `Other members · ${formatBytes(othersUsed)}` },
        { cls: 'pool-dot--free', label: `Free · ${formatBytes(poolFree)}` },
      ];
      for (const item of legendItems) {
        const span = document.createElement('span');
        span.className = 'pool-legend-item';
        const dot = document.createElement('span');
        dot.className = `pool-dot ${item.cls}`;
        const txt = document.createElement('span');
        txt.textContent = item.label;
        span.appendChild(dot);
        span.appendChild(txt);
        legendEl.appendChild(span);
      }
    }

    bodyEl.textContent = '';

    // ---- MEMBER VIEW (strict privacy: zero other members' names/emails) ----
    if (isMember) {
      const footer = document.createElement('div');
      footer.className = 'pool-member-view-footer';

      const capWrap = document.createElement('div');
      capWrap.style.display = 'flex';
      capWrap.style.alignItems = 'center';
      capWrap.style.gap = '6px';
      capWrap.style.flexWrap = 'wrap';

      const capVal = Number(pool.personalCapBytes) || 0;
      const capBadge = document.createElement('span');
      capBadge.className = 'pool-cap-badge';
      capBadge.textContent = capVal > 0 ? `Your personal cap: ${formatBytes(capVal)}` : 'Shared pool · No personal cap';
      capWrap.appendChild(capBadge);

      const leaveBtn = document.createElement('button');
      leaveBtn.type = 'button';
      leaveBtn.className = 'btn-danger btn-xs';
      leaveBtn.style.display = 'inline-flex';
      leaveBtn.style.alignItems = 'center';
      leaveBtn.style.gap = '6px';
      leaveBtn.appendChild(createPoolSvg('log-out'));
      const leaveLbl = document.createElement('span');
      leaveLbl.textContent = 'Leave Pool';
      leaveBtn.appendChild(leaveLbl);
      leaveBtn.addEventListener('click', () => {
        openConfirmModal(
          'Leave Shared Storage Pool?',
          'You will return to your own storage plan. Your photos and videos will NOT be deleted.',
          async () => {
            try {
              const res = await apiFetch('/api/storage-pool/leave', { method: 'POST' });
              const data = await res.json().catch(() => ({}));
              if (!res.ok) throw new Error(data.error || 'Could not leave storage pool');
              showToast('Left the shared storage pool.', 'mint');
              await loadSharedStoragePool();
              await syncProfileStorageAfterPoolChange();
            } catch (err) {
              showToast(err.message || 'Could not leave storage pool', 'rose');
            }
          },
          'Leave Pool',
          { danger: true }
        );
      });

      footer.appendChild(capWrap);
      footer.appendChild(leaveBtn);
      bodyEl.appendChild(footer);
      return;
    }

    // ---- OWNER VIEW (or not yet in a pool) ----
    const copyTextWithFallback = async (text) => {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        try {
          await navigator.clipboard.writeText(text);
          return true;
        } catch (_) {
          // fall through to execCommand fallback
        }
      }
      const hiddenInput = document.createElement('input');
      hiddenInput.type = 'text';
      hiddenInput.value = text;
      hiddenInput.setAttribute('readonly', '');
      hiddenInput.style.position = 'fixed';
      hiddenInput.style.left = '-9999px';
      document.body.appendChild(hiddenInput);
      hiddenInput.select();
      hiddenInput.setSelectionRange(0, text.length);
      let ok = false;
      try {
        ok = document.execCommand('copy');
      } catch (_) {
        ok = false;
      }
      document.body.removeChild(hiddenInput);
      return ok;
    };

    const existingStaticUrl =
      (pool && pool.shareUrl) ||
      (pool && pool.invite && pool.invite.shareUrl) ||
      sharedPoolState.lastInviteUrl ||
      '';
    if (existingStaticUrl) {
      sharedPoolState.lastInviteUrl = existingStaticUrl;
    } else if (!sharedPoolState._fetchingStaticInvite && remainingSlots > 0) {
      sharedPoolState._fetchingStaticInvite = true;
      apiFetch('/api/storage-pool/invite')
        .then((r) => r.json().catch(() => ({})))
        .then((d) => {
          const fetchedUrl = (d && (d.shareUrl || (d.invite && d.invite.shareUrl))) || '';
          if (fetchedUrl) {
            sharedPoolState.lastInviteUrl = fetchedUrl;
            renderSharedStoragePool(pool);
          }
        })
        .catch(() => {})
        .finally(() => {
          sharedPoolState._fetchingStaticInvite = false;
        });
    }

    // Persistent Invite Link Card (reusable until explicitly replaced)
    if (sharedPoolState.lastInviteUrl) {
      const resBox = document.createElement('div');
      resBox.className = 'pool-invite-result';

      const resLabel = document.createElement('div');
      resLabel.className = 'pool-hint';
      resLabel.style.fontWeight = '700';
      resLabel.style.color = 'var(--ink)';
      resLabel.textContent = 'Invite Link · Same link works anytime until you replace it';

      const linkRow = document.createElement('div');
      linkRow.className = 'pool-invite-link-row';

      const linkInput = document.createElement('input');
      linkInput.type = 'text';
      linkInput.readOnly = true;
      linkInput.className = 'pool-text-input';
      linkInput.value = sharedPoolState.lastInviteUrl;
      linkInput.addEventListener('focus', () => linkInput.select());

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn-primary btn-xs';
      copyBtn.style.display = 'inline-flex';
      copyBtn.style.alignItems = 'center';
      copyBtn.style.gap = '6px';
      copyBtn.appendChild(createPoolSvg('copy'));
      const copyLbl = document.createElement('span');
      copyLbl.textContent = 'Copy Link';
      copyBtn.appendChild(copyLbl);
      copyBtn.addEventListener('click', async () => {
        const copied = await copyTextWithFallback(sharedPoolState.lastInviteUrl);
        if (copied) {
          copyLbl.textContent = 'Link copied';
          showToast('Link copied', 'mint');
          setTimeout(() => {
            copyLbl.textContent = 'Copy Link';
          }, 2000);
        } else {
          linkInput.select();
          showToast('Link selected — press Ctrl+C to copy.', 'mint');
        }
      });

      const resetBtn = document.createElement('button');
      resetBtn.type = 'button';
      resetBtn.className = 'btn-soft btn-xs';
      resetBtn.textContent = 'Replace Link';
      resetBtn.title = 'Makes a new link and turns off the old one';
      resetBtn.addEventListener('click', async () => {
        if (!window.confirm('Replace invite link? Makes a new link and turns off the old one for anyone who has not joined yet.')) {
          return;
        }
        resetBtn.disabled = true;
        try {
          const r = await apiFetch('/api/storage-pool/invite/rotate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          });
          const d = await r.json().catch(() => ({}));
          if (!r.ok || !d.shareUrl) {
            const friendly = formatFriendlyHttpError(r.status, d, 'Could not replace invite link');
            throw new Error(friendly.title);
          }
          sharedPoolState.lastInviteUrl = d.shareUrl;
          showToast('Invite link replaced. Old link turned off.', 'mint');
          renderSharedStoragePool(d.pool || pool);
        } catch (err) {
          showToast((err && err.message) || 'Could not replace invite link', 'rose');
          resetBtn.disabled = false;
        }
      });

      linkRow.appendChild(linkInput);
      linkRow.appendChild(copyBtn);
      linkRow.appendChild(resetBtn);
      resBox.appendChild(resLabel);
      resBox.appendChild(linkRow);
      bodyEl.appendChild(resBox);
    }

    const actionBar = document.createElement('div');
    actionBar.className = 'pool-action-bar';

    const inviteToggleBtn = document.createElement('button');
    inviteToggleBtn.type = 'button';
    inviteToggleBtn.className = 'btn-soft btn-xs';
    inviteToggleBtn.id = 'poolInviteFriendBtn';
    inviteToggleBtn.appendChild(createPoolSvg('user-plus'));
    const inviteBtnLabel = document.createElement('span');
    inviteBtnLabel.textContent = sharedPoolState.inviteOpen ? 'Close Cap Options' : 'Custom Cap Invite';
    inviteToggleBtn.appendChild(inviteBtnLabel);

    if (remainingSlots <= 0) {
      inviteToggleBtn.disabled = true;
      inviteToggleBtn.title = `All ${maxFriends} friend slots are full. Remove a member to invite someone new.`;
      sharedPoolState.inviteOpen = false;
    } else {
      inviteToggleBtn.addEventListener('click', () => {
        sharedPoolState.inviteOpen = !sharedPoolState.inviteOpen;
        renderSharedStoragePool(pool);
      });
    }
    actionBar.appendChild(inviteToggleBtn);

    if (remainingSlots <= 0) {
      const fullHint = document.createElement('span');
      fullHint.className = 'pool-hint';
      fullHint.textContent = `All ${maxFriends} friend slots are full.`;
      actionBar.appendChild(fullHint);
    }
    bodyEl.appendChild(actionBar);

    // Optional Custom Cap Invite Form
    if (sharedPoolState.inviteOpen && remainingSlots > 0) {
      const form = document.createElement('div');
      form.className = 'pool-invite-form';

      const toggleRow = document.createElement('div');
      toggleRow.className = 'pool-cap-toggle';

      const btnUnlim = document.createElement('button');
      btnUnlim.type = 'button';
      btnUnlim.className = `pool-cap-opt${sharedPoolState.inviteMode === 'unlimited' ? ' is-active' : ''}`;
      btnUnlim.textContent = 'Unlimited (Shared Pool)';
      btnUnlim.addEventListener('click', () => {
        sharedPoolState.inviteMode = 'unlimited';
        renderSharedStoragePool(pool);
      });

      const btnCustom = document.createElement('button');
      btnCustom.type = 'button';
      btnCustom.className = `pool-cap-opt${sharedPoolState.inviteMode === 'custom' ? ' is-active' : ''}`;
      btnCustom.textContent = 'Custom Cap (GB)';
      btnCustom.addEventListener('click', () => {
        sharedPoolState.inviteMode = 'custom';
        renderSharedStoragePool(pool);
      });

      toggleRow.appendChild(btnUnlim);
      toggleRow.appendChild(btnCustom);
      form.appendChild(toggleRow);

      const maxGbStr = (poolFree / POOL_BYTES_PER_GB).toFixed(1);
      const hint = document.createElement('div');
      hint.className = 'pool-hint';
      hint.textContent = `Available to share: up to ${maxGbStr} GB (${formatBytes(poolFree)})`;
      form.appendChild(hint);

      const errorEl = document.createElement('div');
      errorEl.className = 'pool-inline-error hidden';

      let capInput = null;
      if (sharedPoolState.inviteMode === 'custom') {
        const inputRow = document.createElement('div');
        inputRow.className = 'pool-cap-input-row';
        capInput = document.createElement('input');
        capInput.type = 'number';
        capInput.className = 'pool-text-input';
        capInput.min = '0.1';
        capInput.step = '0.1';
        capInput.placeholder = `Cap in GB (max ${maxGbStr})`;
        capInput.value = sharedPoolState.inviteCapGb;
        inputRow.appendChild(capInput);
        form.appendChild(inputRow);
      }

      const submitBtn = document.createElement('button');
      submitBtn.type = 'button';
      submitBtn.className = 'btn-primary btn-xs';
      submitBtn.textContent = 'Get Static Link';
      submitBtn.style.alignSelf = 'flex-start';

      const validateInviteCap = () => {
        if (sharedPoolState.inviteMode !== 'custom') {
          errorEl.classList.add('hidden');
          errorEl.textContent = '';
          submitBtn.disabled = false;
          return true;
        }
        const raw = capInput ? capInput.value.trim() : '';
        sharedPoolState.inviteCapGb = raw;
        const gb = Number(raw);
        if (poolFree <= 0) {
          errorEl.textContent = 'No free storage available to allocate a custom cap.';
          errorEl.classList.remove('hidden');
          submitBtn.disabled = true;
          return false;
        }
        if (!raw || !Number.isFinite(gb) || gb <= 0) {
          errorEl.textContent = 'Enter a cap greater than 0 GB.';
          errorEl.classList.remove('hidden');
          submitBtn.disabled = true;
          return false;
        }
        const capBytes = Math.round(gb * POOL_BYTES_PER_GB);
        if (capBytes > poolFree) {
          errorEl.textContent = `Cap exceeds available free space (max ${maxGbStr} GB).`;
          errorEl.classList.remove('hidden');
          submitBtn.disabled = true;
          return false;
        }
        errorEl.classList.add('hidden');
        errorEl.textContent = '';
        submitBtn.disabled = false;
        return true;
      };

      if (capInput) {
        capInput.addEventListener('input', validateInviteCap);
      }
      validateInviteCap();

      submitBtn.addEventListener('click', async () => {
        if (!validateInviteCap()) return;
        submitBtn.disabled = true;
        try {
          const payload = {
            personalCapBytes:
              sharedPoolState.inviteMode === 'custom'
                ? Math.round(Number(sharedPoolState.inviteCapGb) * POOL_BYTES_PER_GB)
                : null,
          };
          const res = await apiFetch('/api/storage-pool/invites', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data.invite || !data.invite.shareUrl) {
            throw new Error(data.message || data.error || 'Could not load invite link');
          }
          sharedPoolState.lastInviteUrl = data.invite.shareUrl;
          showToast('Static invite link ready!', 'mint');
          renderSharedStoragePool(pool);
        } catch (err) {
          errorEl.textContent = (err && err.message) || 'Could not load invite link.';
          errorEl.classList.remove('hidden');
          submitBtn.disabled = false;
        }
      });

      form.appendChild(errorEl);
      form.appendChild(submitBtn);
      bodyEl.appendChild(form);
    }

    // Members List (Owner only)
    if (members.length > 0) {
      const listWrap = document.createElement('div');
      listWrap.className = 'pool-members-list';

      for (const m of members) {
        const card = document.createElement('div');
        card.className = 'pool-member-card';

        const row = document.createElement('div');
        row.className = 'pool-member-row';

        const displayName = String(m.displayName || m.name || m.email || 'Member').trim();
        const emailText = String(m.email || '').trim();
        const initial = (displayName[0] || 'M').toUpperCase();

        const avatar = document.createElement('div');
        avatar.className = 'pool-avatar';
        avatar.textContent = initial;

        const info = document.createElement('div');
        info.className = 'pool-member-info';

        const nameEl = document.createElement('div');
        nameEl.className = 'pool-member-name';
        nameEl.textContent = displayName;
        info.appendChild(nameEl);

        if (emailText) {
          const emailEl = document.createElement('div');
          emailEl.className = 'pool-member-email';
          emailEl.textContent = emailText;
          emailEl.title = emailText;
          info.appendChild(emailEl);
        }

        const usageRow = document.createElement('div');
        usageRow.className = 'pool-member-usage';
        const usedSpan = document.createElement('span');
        usedSpan.textContent = `${formatBytes(m.usedBytes)} used`;
        usageRow.appendChild(usedSpan);

        const capBadge = document.createElement('span');
        capBadge.className = 'pool-cap-badge';
        const mCap = Number(m.personalCapBytes) || 0;
        capBadge.textContent = mCap > 0 ? `Cap: ${formatBytes(mCap)}` : 'Unlimited';
        usageRow.appendChild(capBadge);
        info.appendChild(usageRow);

        const actions = document.createElement('div');
        actions.className = 'pool-member-actions';

        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'btn-soft btn-xs';
        editBtn.textContent = sharedPoolState.editingMemberId === m.userId ? 'Cancel' : 'Edit Cap';
        editBtn.addEventListener('click', () => {
          sharedPoolState.editingMemberId = sharedPoolState.editingMemberId === m.userId ? null : m.userId;
          renderSharedStoragePool(pool);
        });

        const removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'btn-danger btn-xs';
        removeBtn.textContent = 'Remove';
        removeBtn.addEventListener('click', () => {
          openConfirmModal(
            'Remove Member from Pool?',
            `Remove ${displayName} from your Shared Storage Pool? Their photos and videos will NOT be deleted — they will simply return to their own storage plan.`,
            async () => {
              try {
                const res = await apiFetch(`/api/storage-pool/members/${encodeURIComponent(m.userId)}`, {
                  method: 'DELETE',
                });
                const data = await res.json().catch(() => ({}));
                if (!res.ok) throw new Error(data.error || 'Could not remove member');
                showToast(`${displayName} removed from pool.`, 'mint');
                await loadSharedStoragePool();
              } catch (err) {
                showToast(err.message || 'Could not remove member', 'rose');
              }
            },
            'Remove',
            { danger: true }
          );
        });

        actions.appendChild(editBtn);
        actions.appendChild(removeBtn);

        row.appendChild(avatar);
        row.appendChild(info);
        row.appendChild(actions);
        card.appendChild(row);

        // Inline Edit Cap Panel
        if (sharedPoolState.editingMemberId === m.userId) {
          const editBox = document.createElement('div');
          editBox.className = 'pool-edit-cap-box';

          let editMode = mCap > 0 ? 'custom' : 'unlimited';
          const maxAllowedBytes = poolFree + Math.max(0, Number(m.usedBytes) || 0);
          const maxAllowedGb = (maxAllowedBytes / POOL_BYTES_PER_GB).toFixed(1);

          const editToggle = document.createElement('div');
          editToggle.className = 'pool-cap-toggle';
          const optUnlim = document.createElement('button');
          optUnlim.type = 'button';
          optUnlim.className = `pool-cap-opt${editMode === 'unlimited' ? ' is-active' : ''}`;
          optUnlim.textContent = 'Unlimited';
          const optCustom = document.createElement('button');
          optCustom.type = 'button';
          optCustom.className = `pool-cap-opt${editMode === 'custom' ? ' is-active' : ''}`;
          optCustom.textContent = 'Custom Cap (GB)';
          editToggle.appendChild(optUnlim);
          editToggle.appendChild(optCustom);
          editBox.appendChild(editToggle);

          const editHint = document.createElement('div');
          editHint.className = 'pool-hint';
          editHint.textContent = `Available cap limit for ${displayName}: up to ${maxAllowedGb} GB`;
          editBox.appendChild(editHint);

          const editInputRow = document.createElement('div');
          editInputRow.className = 'pool-cap-input-row';
          const editInput = document.createElement('input');
          editInput.type = 'number';
          editInput.className = 'pool-text-input';
          editInput.min = '0.1';
          editInput.step = '0.1';
          editInput.placeholder = `Cap in GB (max ${maxAllowedGb})`;
          editInput.value = mCap > 0 ? (mCap / POOL_BYTES_PER_GB).toFixed(1) : '';
          editInputRow.appendChild(editInput);
          editInputRow.classList.toggle('hidden', editMode !== 'custom');
          editBox.appendChild(editInputRow);

          const editErr = document.createElement('div');
          editErr.className = 'pool-inline-error hidden';
          editBox.appendChild(editErr);

          const saveCapBtn = document.createElement('button');
          saveCapBtn.type = 'button';
          saveCapBtn.className = 'btn-primary btn-xs';
          saveCapBtn.textContent = 'Save Cap';
          saveCapBtn.style.alignSelf = 'flex-start';

          const validateEdit = () => {
            if (editMode !== 'custom') {
              editErr.classList.add('hidden');
              saveCapBtn.disabled = false;
              return true;
            }
            const gb = Number(editInput.value.trim());
            if (!Number.isFinite(gb) || gb <= 0) {
              editErr.textContent = 'Enter a cap greater than 0 GB.';
              editErr.classList.remove('hidden');
              saveCapBtn.disabled = true;
              return false;
            }
            const capBytes = Math.round(gb * POOL_BYTES_PER_GB);
            if (capBytes > maxAllowedBytes) {
              editErr.textContent = `Cap exceeds available space (max ${maxAllowedGb} GB).`;
              editErr.classList.remove('hidden');
              saveCapBtn.disabled = true;
              return false;
            }
            editErr.classList.add('hidden');
            saveCapBtn.disabled = false;
            return true;
          };

          optUnlim.addEventListener('click', () => {
            editMode = 'unlimited';
            optUnlim.classList.add('is-active');
            optCustom.classList.remove('is-active');
            editInputRow.classList.add('hidden');
            validateEdit();
          });
          optCustom.addEventListener('click', () => {
            editMode = 'custom';
            optCustom.classList.add('is-active');
            optUnlim.classList.remove('is-active');
            editInputRow.classList.remove('hidden');
            validateEdit();
          });
          editInput.addEventListener('input', validateEdit);
          validateEdit();

          saveCapBtn.addEventListener('click', async () => {
            if (!validateEdit()) return;
            saveCapBtn.disabled = true;
            try {
              const payload = {
                personalCapBytes:
                  editMode === 'custom' ? Math.round(Number(editInput.value.trim()) * POOL_BYTES_PER_GB) : null,
              };
              const res = await apiFetch(`/api/storage-pool/members/${encodeURIComponent(m.userId)}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
              });
              const data = await res.json().catch(() => ({}));
              if (!res.ok) throw new Error(data.error || 'Could not update cap');
              sharedPoolState.editingMemberId = null;
              showToast('Member storage cap updated.', 'mint');
              await loadSharedStoragePool();
            } catch (err) {
              editErr.textContent = (err && err.message) || 'Could not update cap.';
              editErr.classList.remove('hidden');
              saveCapBtn.disabled = false;
            }
          });

          editBox.appendChild(saveCapBtn);
          card.appendChild(editBox);
        }

        listWrap.appendChild(card);
      }
      bodyEl.appendChild(listWrap);
    }

    // Manual Join with Invite Link (shown when user is not yet sharing with anyone)
    if (friendCount === 0) {
      const joinBox = document.createElement('div');
      joinBox.className = 'pool-join-box';

      const joinLabel = document.createElement('div');
      joinLabel.className = 'pool-hint';
      joinLabel.textContent = 'Have an invite link from a friend? Join their Shared Storage Pool:';
      joinBox.appendChild(joinLabel);

      const joinRow = document.createElement('div');
      joinRow.className = 'pool-join-row';

      const joinInput = document.createElement('input');
      joinInput.type = 'text';
      joinInput.className = 'pool-text-input';
      joinInput.id = 'poolJoinInviteInput';
      joinInput.placeholder = 'Paste invite link or token…';
      joinInput.autocomplete = 'off';

      const joinBtn = document.createElement('button');
      joinBtn.type = 'button';
      joinBtn.className = 'btn-soft btn-xs';
      joinBtn.id = 'poolJoinInviteBtn';
      joinBtn.style.display = 'inline-flex';
      joinBtn.style.alignItems = 'center';
      joinBtn.style.gap = '6px';
      joinBtn.appendChild(createPoolSvg('link'));
      const joinBtnLbl = document.createElement('span');
      joinBtnLbl.textContent = 'Join Pool';
      joinBtn.appendChild(joinBtnLbl);

      const joinErr = document.createElement('div');
      joinErr.className = 'pool-inline-error hidden';

      joinBtn.addEventListener('click', async () => {
        const token = extractPoolInviteToken(joinInput.value);
        if (!token) {
          joinErr.textContent = 'Paste a valid invite link or token first.';
          joinErr.classList.remove('hidden');
          return;
        }
        joinErr.classList.add('hidden');
        joinBtn.disabled = true;
        try {
          const res = await apiFetch('/api/storage-pool/join', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.message || data.error || 'Could not join storage pool');
          joinInput.value = '';
          sharedPoolState.inviteOpen = false;
          sharedPoolState.lastInviteUrl = '';
          showToast(`Joined ${data.ownerName || 'shared'} storage pool!`, 'mint');
          await loadSharedStoragePool();
          await syncProfileStorageAfterPoolChange();
        } catch (err) {
          joinErr.textContent = (err && err.message) || 'Invalid or expired invite link.';
          joinErr.classList.remove('hidden');
          joinBtn.disabled = false;
        }
      });

      joinRow.appendChild(joinInput);
      joinRow.appendChild(joinBtn);
      joinBox.appendChild(joinRow);
      joinBox.appendChild(joinErr);
      bodyEl.appendChild(joinBox);
    }
  }

  // ==================== COLLAPSIBLE TECHNICAL DETAILS & FRIENDLY ERRORS ====================

  async function copyPlainTextWithFallback(text) {
    const clean = String(text || '');
    if (!clean) return false;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(clean);
        return true;
      } catch (_) {
        // fall through to execCommand fallback
      }
    }
    const ta = document.createElement('textarea');
    ta.value = clean;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch (_) {
      ok = false;
    }
    document.body.removeChild(ta);
    return ok;
  }

  function createTechnicalDetailsEl(detailsText, summaryLabel = 'Technical Details') {
    const clean = String(detailsText || '').trim();
    if (!clean) return null;

    const details = document.createElement('details');
    details.className = 'technical-details';

    const summary = document.createElement('summary');
    summary.textContent = summaryLabel;
    details.appendChild(summary);

    const body = document.createElement('div');
    body.className = 'technical-details-body';

    const pre = document.createElement('pre');
    pre.className = 'technical-details-pre';
    const code = document.createElement('code');
    code.textContent = clean;
    pre.appendChild(code);
    body.appendChild(pre);

    const actions = document.createElement('div');
    actions.className = 'technical-details-actions';
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'btn-soft btn-xs';
    copyBtn.textContent = 'Copy Details';
    copyBtn.addEventListener('click', async () => {
      const ok = await copyPlainTextWithFallback(clean);
      if (ok) {
        copyBtn.textContent = 'Details copied';
        showToast('Details copied', 'mint');
        setTimeout(() => {
          copyBtn.textContent = 'Copy Details';
        }, 2000);
      }
    });
    actions.appendChild(copyBtn);
    body.appendChild(actions);

    details.appendChild(body);
    return details;
  }

  function formatFriendlyHttpError(status, data, fallbackMsg = '') {
    const code = String((data && data.code) || '').toUpperCase();
    const rawMsg = String((data && (data.error || data.message)) || fallbackMsg || '').trim();
    const rawSummary = [status ? `HTTP ${status}` : '', code, rawMsg].filter(Boolean).join(' · ');

    if (status === 503 || code === 'HOME_NODE_OFFLINE') {
      return {
        title: 'Home storage is offline.',
        helper: "Uploads are paused to keep your photos safe and will retry when it's back online.",
        technicalDetails: rawSummary || 'HTTP 503 · HOME_NODE_OFFLINE',
      };
    }
    if (status === 507 || code === 'STAGING_BUFFER_FULL') {
      return {
        title: 'Upload queue is busy right now.',
        helper: 'Wait a few minutes and try again.',
        technicalDetails: rawSummary || 'HTTP 507 · STAGING_BUFFER_FULL',
      };
    }
    if (status === 413) {
      return {
        title: 'This file is too large for this connection.',
        helper: 'Connect via your direct home/Tailscale route or split into smaller parts.',
        technicalDetails: rawSummary || 'HTTP 413',
      };
    }
    if (status === 403 && code === 'ADMIN_REQUIRED') {
      return {
        title: 'Admin access is required.',
        helper: 'Ask the server admin if you need to check system storage health.',
        technicalDetails: rawSummary || 'HTTP 403 · ADMIN_REQUIRED',
      };
    }
    if (status === 401) {
      return {
        title: 'Your session expired.',
        helper: 'Sign in again to continue.',
        technicalDetails: rawSummary || 'HTTP 401',
      };
    }
    if (!status) {
      return {
        title: "Couldn't reach the server.",
        helper: 'Check your connection and try Refresh Status.',
        technicalDetails: rawSummary || 'Network request failed',
      };
    }
    return {
      title: rawMsg || 'Something went wrong.',
      helper: 'Please try again.',
      technicalDetails: rawSummary || null,
    };
  }

  // ==================== REGULAR-USER SYNC STATUS PILL ====================

  function renderUserSyncStatusPill(statusData) {
    const pill = $('userSyncStatusPill');
    const textEl = $('userSyncStatusText');
    if (!pill || !textEl) return;
    if (!state.session || !statusData) {
      pill.classList.add('hidden');
      return;
    }

    const pending = Number(statusData.pendingCount) || 0;
    const syncing = Number(statusData.syncingCount) || 0;
    const failed = Number(statusData.failedCount) || 0;
    const accepting = statusData.acceptingUploads !== false;

    pill.classList.remove(
      'hidden',
      'user-sync-pill--ok',
      'user-sync-pill--pending',
      'user-sync-pill--warn',
      'user-sync-pill--danger'
    );

    if (!accepting) {
      pill.classList.add('user-sync-pill--warn');
      textEl.textContent = 'Upload queue is busy right now.';
      pill.title = 'Wait a few minutes before starting new uploads.';
    } else if (failed > 0) {
      pill.classList.add('user-sync-pill--danger');
      textEl.textContent = `${failed} needs retry`;
      pill.title = 'Wait for retry or contact admin if this stays stuck.';
    } else if (pending + syncing > 0) {
      pill.classList.add('user-sync-pill--pending');
      textEl.textContent = `${pending + syncing} finishing backup`;
      pill.title = 'Keep your phone copy until backup finishes.';
    } else {
      pill.classList.add('user-sync-pill--ok');
      textEl.textContent = 'All backed up';
      pill.title = 'Your backed-up photos and videos are safely stored in Cloud.';
    }
  }

  async function refreshUserSyncStatus() {
    if (!state.session) {
      renderUserSyncStatusPill(null);
      return;
    }
    try {
      const res = await apiFetch('/api/storage/my-sync-status');
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      if (data && data.success) {
        renderUserSyncStatusPill(data);
      }
    } catch (_) {
      // Non-blocking sync pill update
    }
  }

  // ==================== ADMIN-ONLY SERVER STORAGE HEALTH PANEL ====================

  const adminStorageHealthState = {
    pollTimer: null,
    loading: false,
    lastStagingFiles: 0,
  };

  function isCurrentUserAdmin() {
    return Boolean(state.session && state.whoami && state.whoami.isAdmin === true);
  }

  function stopAdminStoragePolling() {
    if (adminStorageHealthState.pollTimer) {
      clearInterval(adminStorageHealthState.pollTimer);
      adminStorageHealthState.pollTimer = null;
    }
  }

  function scheduleAdminStoragePollingIfNeeded() {
    stopAdminStoragePolling();
    const modal = $('accountSecurityModal');
    const card = $('adminServerStorageCard');
    if (
      !isCurrentUserAdmin() ||
      !modal ||
      modal.classList.contains('hidden') ||
      !card ||
      card.classList.contains('hidden') ||
      document.visibilityState !== 'visible' ||
      adminStorageHealthState.lastStagingFiles <= 0
    ) {
      return;
    }
    adminStorageHealthState.pollTimer = setInterval(() => {
      if (
        !isCurrentUserAdmin() ||
        document.visibilityState !== 'visible' ||
        !$('accountSecurityModal') ||
        $('accountSecurityModal').classList.contains('hidden')
      ) {
        stopAdminStoragePolling();
        return;
      }
      loadAdminStorageHealth({ silent: true });
    }, 20000);
  }

  function createAdminMetricCard({ title, valueText, helperText, pct, barClass }) {
    const card = document.createElement('div');
    card.className = 'admin-metric-card';

    const top = document.createElement('div');
    top.className = 'admin-metric-top';
    const titleEl = document.createElement('span');
    titleEl.className = 'admin-metric-title';
    titleEl.textContent = title;
    const valEl = document.createElement('span');
    valEl.className = 'admin-metric-val';
    valEl.textContent = valueText;
    top.appendChild(titleEl);
    top.appendChild(valEl);
    card.appendChild(top);

    if (typeof pct === 'number' && Number.isFinite(pct)) {
      const track = document.createElement('div');
      track.className = 'admin-bar-track';
      const fill = document.createElement('div');
      fill.className = `admin-bar-fill ${barClass || 'admin-bar-fill--blue'}`;
      fill.style.width = `${Math.max(2, Math.min(100, Math.round(pct)))}%`;
      track.appendChild(fill);
      card.appendChild(track);
    }

    if (helperText) {
      const sub = document.createElement('div');
      sub.className = 'admin-metric-sub';
      sub.textContent = helperText;
      card.appendChild(sub);
    }
    return card;
  }

  function renderAdminStorageHealth(data) {
    const body = $('adminServerStorageBody');
    if (!body) return;
    body.textContent = '';

    if (!data || data.enabled === false) {
      const calm = document.createElement('div');
      calm.className = 'admin-metric-sub';
      calm.textContent = 'Server fast buffer is turned off. Uploads go directly to permanent storage.';
      body.appendChild(calm);
      adminStorageHealthState.lastStagingFiles = 0;
      stopAdminStoragePolling();
      return;
    }

    const stagingBytes = Math.max(0, Number(data.stagingBytes) || 0);
    const stagingMax = Math.max(1, Number(data.stagingMaxBytes) || 1);
    const stagingFiles = Math.max(0, Number(data.stagingFiles) || 0);
    const syncingCount = Math.max(0, Number(data.syncingCount) || 0);
    const failedCount = Math.max(0, Number(data.failedCount) || 0);
    const waitingCount = Math.max(0, stagingFiles - syncingCount);
    const stagingPct = (stagingBytes / stagingMax) * 100;
    adminStorageHealthState.lastStagingFiles = stagingFiles;

    const cacheBytes = Math.max(0, Number(data.cacheBytes) || 0);
    const cacheMax = Math.max(1, Number(data.cacheMaxBytes) || 1);
    const pinnedBytes = Math.max(0, Number(data.pinnedProxyBytes) || 0);
    const evictableBytes = Math.max(0, cacheBytes - pinnedBytes);
    const cachePct = (cacheBytes / cacheMax) * 100;

    const freeDiskBytes = data.freeDiskBytes === null || data.freeDiskBytes === undefined ? null : Math.max(0, Number(data.freeDiskBytes) || 0);
    const minFreeBytes = Math.max(0, Number(data.minFreeBytes) || 0);
    const activeWorkers = Math.max(0, Number(data.drainActiveWorkers) || 0);

    const grid = document.createElement('div');
    grid.className = 'admin-storage-grid';

    // 1. Server Upload Queue
    const queueBarClass =
      failedCount > 0 || stagingPct >= 90
        ? 'admin-bar-fill--red'
        : stagingPct >= 80
          ? 'admin-bar-fill--amber'
          : 'admin-bar-fill--neutral';
    const queueCard = createAdminMetricCard({
      title: 'Server Upload Queue',
      valueText: `${formatBytes(stagingBytes)} of ${formatBytes(stagingMax)}`,
      helperText: `${waitingCount} waiting • ${syncingCount} saving${failedCount > 0 ? ` • ${failedCount} needs retry` : ''} (pending files moving to permanent storage)`,
      pct: stagingPct,
      barClass: queueBarClass,
    });
    if (failedCount > 0) {
      const retryWrap = document.createElement('div');
      retryWrap.style.marginTop = '6px';
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'btn-primary btn-xs';
      retryBtn.textContent = 'Retry Failed Uploads';
      retryBtn.title = 'Requeues stuck files safely';
      retryBtn.addEventListener('click', async () => {
        retryBtn.disabled = true;
        try {
          const r = await apiFetch('/api/storage/drain/retry-failed', { method: 'POST' });
          const d = await r.json().catch(() => ({}));
          if (!r.ok) {
            const f = formatFriendlyHttpError(r.status, d);
            showToast(f.title, 'rose');
          } else {
            const n = Number(d.requeued) || 0;
            showToast(n > 0 ? `Requeued ${n} failed upload${n === 1 ? '' : 's'}.` : 'No failed uploads to retry.', 'mint');
            await loadAdminStorageHealth({ silent: true });
          }
        } catch (_) {
          showToast("Couldn't reach the server.", 'rose');
        } finally {
          retryBtn.disabled = false;
        }
      });
      retryWrap.appendChild(retryBtn);
      queueCard.appendChild(retryWrap);
    }
    grid.appendChild(queueCard);

    // 2. Server Fast Cache (ALWAYS neutral blue/gray — near 100% full is normal)
    const cacheCard = createAdminMetricCard({
      title: 'Server Fast Cache',
      valueText: `${formatBytes(cacheBytes)} of ${formatBytes(cacheMax)}`,
      helperText: 'Near 100% full is normal for faster loading.',
      pct: cachePct,
      barClass: 'admin-bar-fill--blue',
    });
    const breakdown = document.createElement('div');
    breakdown.className = 'admin-sub-breakdown';

    const pinRow = document.createElement('div');
    pinRow.className = 'admin-sub-row';
    const pinLbl = document.createElement('span');
    pinLbl.textContent = 'Pinned Small Copies';
    pinLbl.title = 'Kept on fast storage for quick browsing (not evicted automatically)';
    const pinVal = document.createElement('strong');
    pinVal.textContent = formatBytes(pinnedBytes);
    pinRow.appendChild(pinLbl);
    pinRow.appendChild(pinVal);

    const evictRow = document.createElement('div');
    evictRow.className = 'admin-sub-row';
    const evictLbl = document.createElement('span');
    evictLbl.textContent = 'Evictable Previews & Originals';
    const evictVal = document.createElement('strong');
    evictVal.textContent = formatBytes(evictableBytes);
    evictRow.appendChild(evictLbl);
    evictRow.appendChild(evictVal);

    breakdown.appendChild(pinRow);
    breakdown.appendChild(evictRow);
    cacheCard.appendChild(breakdown);
    grid.appendChild(cacheCard);

    // 3. Server Free Space
    let freeBarClass = 'admin-bar-fill--neutral';
    let freePct = 100;
    if (freeDiskBytes !== null && minFreeBytes > 0) {
      if (freeDiskBytes <= minFreeBytes) {
        freeBarClass = 'admin-bar-fill--red';
        freePct = 100;
      } else if (freeDiskBytes <= minFreeBytes * 1.25) {
        freeBarClass = 'admin-bar-fill--amber';
        freePct = 85;
      } else {
        freeBarClass = 'admin-bar-fill--neutral';
        freePct = Math.min(100, Math.round((minFreeBytes / freeDiskBytes) * 100));
      }
    }
    const freeCard = createAdminMetricCard({
      title: 'Server Free Space',
      valueText: freeDiskBytes === null ? 'Unavailable' : `${formatBytes(freeDiskBytes)} free`,
      helperText: `Reserved space to keep the server healthy (${formatBytes(minFreeBytes)} minimum)`,
      pct: freeDiskBytes === null ? null : freePct,
      barClass: freeBarClass,
    });
    grid.appendChild(freeCard);

    // 4. Background Sync Worker
    const hasDrainErr = Boolean(data.lastDrainError && String(data.lastDrainError).trim());
    const workerCard = createAdminMetricCard({
      title: 'Background Sync Worker',
      valueText: `${activeWorkers} active`,
      helperText: hasDrainErr
        ? 'A recent transfer encountered an error and will retry.'
        : activeWorkers > 0
          ? 'Moving waiting files to permanent storage.'
          : 'Idle — all queued transfers are up to date.',
      pct: null,
    });
    if (hasDrainErr) {
      const diagEl = createTechnicalDetailsEl(String(data.lastDrainError));
      if (diagEl) workerCard.appendChild(diagEl);
    }
    grid.appendChild(workerCard);

    body.appendChild(grid);

    // Optional per-user cache breakdown (collapsed <details>)
    if (Array.isArray(data.perUserCache) && data.perUserCache.length > 0) {
      const perUserDetails = document.createElement('details');
      perUserDetails.className = 'technical-details';
      const sum = document.createElement('summary');
      sum.textContent = `Fast Cache by User (${data.perUserCache.length})`;
      perUserDetails.appendChild(sum);

      const tblWrap = document.createElement('div');
      tblWrap.className = 'technical-details-body';
      const tbl = document.createElement('table');
      tbl.className = 'admin-user-cache-table';
      const thead = document.createElement('thead');
      const headRow = document.createElement('tr');
      for (const col of ['User Folder', 'Files', 'Total', 'Pinned Small Copies']) {
        const th = document.createElement('th');
        th.textContent = col;
        headRow.appendChild(th);
      }
      thead.appendChild(headRow);
      tbl.appendChild(thead);

      const tbody = document.createElement('tbody');
      for (const row of data.perUserCache) {
        const tr = document.createElement('tr');
        for (const val of [
          String(row.userFolder || '_root'),
          String(Number(row.files) || 0),
          formatBytes(Number(row.totalBytes) || 0),
          formatBytes(Number(row.pinnedBytes) || 0),
        ]) {
          const td = document.createElement('td');
          td.textContent = val;
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }
      tbl.appendChild(tbody);
      tblWrap.appendChild(tbl);
      perUserDetails.appendChild(tblWrap);
      body.appendChild(perUserDetails);
    }

    // Raw JSON Technical Details drawer for admins
    const rawDiag = createTechnicalDetailsEl(
      JSON.stringify(
        {
          enabled: data.enabled,
          stagingFiles,
          stagingBytes,
          stagingMaxBytes: data.stagingMaxBytes,
          cacheFiles: data.cacheFiles,
          cacheBytes,
          cacheMaxBytes: data.cacheMaxBytes,
          pinnedProxyBytes: pinnedBytes,
          freeDiskBytes: data.freeDiskBytes,
          minFreeBytes: data.minFreeBytes,
          syncingCount,
          failedCount,
          drainActiveWorkers: activeWorkers,
          lastDrainError: data.lastDrainError || null,
        },
        null,
        2
      )
    );
    if (rawDiag) body.appendChild(rawDiag);

    scheduleAdminStoragePollingIfNeeded();
  }

  async function loadAdminStorageHealth({ silent = false } = {}) {
    const card = $('adminServerStorageCard');
    const body = $('adminServerStorageBody');
    if (!card || !body) return;
    if (!isCurrentUserAdmin()) {
      card.classList.add('hidden');
      stopAdminStoragePolling();
      return;
    }
    card.classList.remove('hidden');
    if (adminStorageHealthState.loading) return;
    adminStorageHealthState.loading = true;
    if (!silent) {
      body.textContent = '';
      const loadingEl = document.createElement('div');
      loadingEl.className = 'admin-metric-sub';
      loadingEl.textContent = 'Checking server storage health…';
      body.appendChild(loadingEl);
    }
    try {
      const res = await apiFetch('/api/storage/buffer-status');
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const f = formatFriendlyHttpError(res.status, data);
        body.textContent = '';
        const errTitle = document.createElement('div');
        errTitle.className = 'admin-metric-title';
        errTitle.textContent = f.title;
        const errSub = document.createElement('div');
        errSub.className = 'admin-metric-sub';
        errSub.textContent = f.helper || '';
        body.appendChild(errTitle);
        if (f.helper) body.appendChild(errSub);
        const tech = createTechnicalDetailsEl(f.technicalDetails);
        if (tech) body.appendChild(tech);
        stopAdminStoragePolling();
        return;
      }
      renderAdminStorageHealth(data);
    } catch (err) {
      const f = formatFriendlyHttpError(0, null, err && err.message);
      body.textContent = '';
      const errTitle = document.createElement('div');
      errTitle.className = 'admin-metric-title';
      errTitle.textContent = f.title;
      const errSub = document.createElement('div');
      errSub.className = 'admin-metric-sub';
      errSub.textContent = f.helper || '';
      body.appendChild(errTitle);
      if (f.helper) body.appendChild(errSub);
      const tech = createTechnicalDetailsEl(f.technicalDetails);
      if (tech) body.appendChild(tech);
      stopAdminStoragePolling();
    } finally {
      adminStorageHealthState.loading = false;
    }
  }

  function closeAccountSecurityModal() {
    const modal = $('accountSecurityModal');
    if (modal) modal.classList.add('hidden');
    stopAdminStoragePolling();
  }

  async function openAccountSecurityModal() {
    const modal = $('accountSecurityModal');
    const list = $('accountSessionsList');
    const sub = $('accountSecuritySub');
    if (!modal || !list) return;
    if ($('deleteAccountConfirmInput')) $('deleteAccountConfirmInput').value = '';
    if (sub && state.whoami) {
      const parts = [state.whoami.email, state.whoami.userFolder ? `Folder: ${state.whoami.userFolder}` : '', state.whoami.nodeId ? `Node: ${state.whoami.nodeId}` : ''].filter(Boolean);
      sub.textContent = parts.length ? parts.join(' · ') : 'Manage active device sessions or permanently delete your cloud data.';
    }
    list.innerHTML = '<div class="muted-text" style="padding:8px 0;">Loading active devices…</div>';
    modal.classList.remove('hidden');
    loadSharedStoragePool();
    if (isCurrentUserAdmin()) {
      loadAdminStorageHealth();
    } else if ($('adminServerStorageCard')) {
      $('adminServerStorageCard').classList.add('hidden');
      stopAdminStoragePolling();
    }
    try {
      const res = await apiFetch('/api/auth/sessions');
      const data = await res.json().catch(() => ({}));
      const sessions = Array.isArray(data.sessions) ? data.sessions : [];
      if (sessions.length === 0) {
        list.innerHTML = '<div class="muted-text" style="padding:8px 0;">No tracked sessions yet (older session token).</div>';
        return;
      }
      list.innerHTML = '';
      for (const s of sessions) {
        const row = document.createElement('div');
        row.className = 'manage-item';
        const info = document.createElement('div');
        const title = document.createElement('strong');
        title.textContent = `${s.deviceName || 'PhotoHub Client'}${s.current ? ' (This device)' : ''}`;
        const meta = document.createElement('div');
        meta.className = 'muted-text';
        meta.style.fontSize = '0.78rem';
        meta.textContent = `Last seen ${s.lastSeenAt ? new Date(s.lastSeenAt).toLocaleString() : '—'}${s.ip ? ` · ${s.ip}` : ''}`;
        info.appendChild(title);
        info.appendChild(meta);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn-soft btn-xs';
        btn.textContent = 'Sign Out';
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          try {
            await apiFetch('/api/auth/sessions/revoke', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ sid: s.sid }),
            });
            if (s.current) {
              modal.classList.add('hidden');
              signOut(true);
            } else {
              row.remove();
              showToast('Device signed out.', 'mint');
            }
          } catch (err) {
            btn.disabled = false;
            showToast(err.message || 'Could not sign out that device', 'rose');
          }
        });
        row.appendChild(info);
        row.appendChild(btn);
        list.appendChild(row);
      }
    } catch (err) {
      list.textContent = '';
      const errEl = document.createElement('div');
      errEl.className = 'muted-text';
      errEl.style.padding = '8px 0';
      errEl.textContent = (err && err.message) || 'Could not load sessions';
      list.appendChild(errEl);
    }
  }

  function signOut(notify = true) {
    stopAdminStoragePolling();
    renderUserSyncStatusPill(null);
    const prevToken = state.session && state.session.token;
    if (prevToken) {
      fetch('/api/auth/logout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${prevToken}` },
      }).catch(() => {});
    }
    saveSession(null);
    state.directNodeActive = false;
    state.directNodeUrl = null;
    state.whoami = null;
    state.photos = [];
    state.protectedPhotos = [];
    state.protectedCount = 0;
    state.protectedLoadedOnce = false;
    state.favoritePhotos = [];
    state.favoriteCount = 0;
    state.favoriteLoadedOnce = false;
    state.trashPhotos = [];
    state.trashCount = 0;
    state.years = [];
    state.albums = [];
    state.activeAlbum = null;
    state.activeAlbumPhotos = [];
    state.mapData = null;
    state.selectedMapClusterId = null;
    state.selectedMapFilter = null;
    state.mapHeatmapEnabled = false;
    state.mapHasFittedOnce = false;
    clearActiveMapMarkers();
    state.activeShares = [];
    state.cleanupReport = null;
    state.photosEtag = null;
    state.isMutatingProtection = false;
    state.selectedHashes.clear();
    state.lastSelectedIndex = -1;
    state.isSelectionMode = false;
    state.searchQuery = '';
    if ($('gallerySearchInput')) $('gallerySearchInput').value = '';
    clearServerSearchState();
    stopSlideshow();
    clearThumbCache({ clearDisk: true });
    clearLbPreviewCache();
    updateSelectionBar();
    updateAuthUI();
    switchView('landing');
    if (notify) showToast('Signed out.');
  }

  async function refreshAssignedStorageNode() {
    if (!state.session || !state.session.token) return { ok: false, unauthorized: false };
    try {
      // Always ask the Gateway for the user's CURRENT allocated storage node (honors updated USER_NODE_MAP / STORAGE_NODES)
      const res = await fetchWithRetry(`${window.location.origin}/api/auth/resolve`, {
        method: 'GET',
        headers: authHeaders(),
      });
      if (res.status === 401) {
        return { ok: false, unauthorized: true };
      }
      if (!res.ok) {
        return { ok: false, unauthorized: false };
      }
      const data = await res.json().catch(() => null);
      if (!data || !data.success) {
        return { ok: false, unauthorized: false };
      }
      state.lastNodeResolveMs = Date.now();

      const prevNodeId = state.session.nodeId || 'primary';
      const prevServerUrl = String(state.session.serverUrl || '').replace(/\/+$/, '');
      const prevIsLocal = state.session.isLocalNode !== false;

      const nextNodeId = data.nodeId || prevNodeId;
      const nextServerUrl = String(data.serverUrl || prevServerUrl || window.location.origin).replace(/\/+$/, '');
      const nextIsLocal =
        typeof data.isLocalNode === 'boolean'
          ? data.isLocalNode
          : nextServerUrl === window.location.origin;

      const nodeChanged =
        prevNodeId !== nextNodeId ||
        prevServerUrl !== nextServerUrl ||
        prevIsLocal !== nextIsLocal;

      saveSession({
        ...state.session,
        token: data.refreshedToken || state.session.token,
        nodeId: nextNodeId,
        serverUrl: nextServerUrl,
        isLocalNode: nextIsLocal,
        useGatewayProxy: !nextIsLocal,
      });

      if (nodeChanged) {
        // Flush cached media/ETags from the previous node so the gallery immediately loads the newly allocated node
        state.directNodeActive = false;
        state.directNodeUrl = null;
        state.photosEtag = null;
        state.photos = [];
        state.protectedPhotos = [];
        state.favoritePhotos = [];
        state.trashPhotos = [];
        clearThumbCache({ clearDisk: true });
        clearLbPreviewCache();
      }
      return { ok: true, unauthorized: false, nodeChanged };
    } catch {
      return { ok: false, unauthorized: false };
    }
  }

  function updateServerNodeIndicator() {
    const labelEl = $('navServerLabel');
    const pillEl = $('navServerPill');
    if (!labelEl || !pillEl || !state.session) return;
    const nodeId = state.session.nodeId || 'primary';
    const gwSuffix = state.serverConfig.gatewayUrl
      ? ` · User backend: ${state.serverConfig.gatewayUrl}`
      : '';
    if (isRemoteAssignedSession(state.session)) {
      labelEl.textContent = 'Connected';
      pillEl.title = state.directNodeActive
        ? `Connected directly to ${nodeId} (${state.directNodeUrl})${gwSuffix}`
        : `Connected to ${nodeId} via gateway${gwSuffix}`;
    } else if (state.serverConfig.hasExternalGateway && nodeId !== 'primary') {
      labelEl.textContent = 'Connected';
      pillEl.title = `Connected locally to ${nodeId}${gwSuffix}`;
    } else {
      labelEl.textContent = 'Connected';
      pillEl.title = `Connected to ${nodeId}${gwSuffix}`;
    }
  }

  async function verifySession() {
    if (!state.session) return { ok: false, unauthorized: false };
    try {
      // 1. Always resolve the user's CURRENT allocated storage node from the Gateway first
      //    (prevents stale localStorage sessions from reading old VPS local disk after a node switch!)
      const nodeSync = await refreshAssignedStorageNode();
      if (nodeSync && nodeSync.unauthorized) {
        return { ok: false, unauthorized: true, error: 'Session expired' };
      }

      // 2. If assigned to a remote storage node, test direct 1-hop HTTPS/CORS connectivity first
      //    so thumbnails, proxies, videos & uploads stream straight from the allocated node.
      const directProbe = await probeDirectStorageNode();
      if (directProbe && directProbe.unauthorized) {
        return { ok: false, unauthorized: true, error: 'Session expired' };
      }
      if (directProbe && directProbe.ok && directProbe.whoami) {
        state.whoami = directProbe.whoami;
        updateAuthUI();
        updateServerNodeIndicator();
        return { ok: true, unauthorized: false };
      }

      const res = await apiFetch('/api/whoami');
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        return {
          ok: false,
          unauthorized: res.status === 401,
          error: body.error || `Server returned HTTP ${res.status}`,
        };
      }
      const data = await res.json();
      state.whoami = data;
      updateAuthUI();
      updateServerNodeIndicator();
      return { ok: true, unauthorized: false };
    } catch (err) {
      return {
        ok: false,
        unauthorized: Boolean(err && err.isUnauthorized),
        error: (err && err.message) || 'Connection error',
      };
    }
  }

  function formatRelativeSyncTime(tsMs) {
    if (!tsMs || tsMs <= 0) return 'Check cloud for new files';
    const elapsedSec = Math.max(0, Math.floor((Date.now() - tsMs) / 1000));
    if (elapsedSec < 45) return 'Last synced just now';
    const elapsedMin = Math.floor(elapsedSec / 60);
    if (elapsedMin < 60) return `Last synced ${elapsedMin}m ago`;
    const elapsedHr = Math.floor(elapsedMin / 60);
    if (elapsedHr < 24) return `Last synced ${elapsedHr}h ago`;
    const elapsedDay = Math.floor(elapsedHr / 24);
    return `Last synced ${elapsedDay}d ago`;
  }

  function refreshSyncNowSubLabel() {
    const btn = $('refreshGalleryBtn');
    const sub = $('syncNowSub');
    if (!btn || !sub || state.isManualSyncing || btn.classList.contains('is-synced')) return;
    sub.textContent = formatRelativeSyncTime(state.lastSyncedAtMs);
  }

  function setSyncNowButtonState(mode, errorSub) {
    const btn = $('refreshGalleryBtn');
    const title = $('syncNowTitle');
    const sub = $('syncNowSub');
    const refreshIcon = btn?.querySelector('.sync-svg-refresh');
    const checkIcon = btn?.querySelector('.sync-svg-check');
    if (!btn) return;

    if (state.syncResetTimer) {
      clearTimeout(state.syncResetTimer);
      state.syncResetTimer = null;
    }

    if (mode === 'syncing') {
      btn.disabled = true;
      btn.setAttribute('aria-busy', 'true');
      btn.setAttribute('aria-label', 'Syncing cloud library');
      btn.classList.add('is-syncing');
      btn.classList.remove('is-synced');
      if (refreshIcon) {
        refreshIcon.classList.remove('hidden');
        refreshIcon.classList.add('is-spinning');
      }
      if (checkIcon) checkIcon.classList.add('hidden');
      if (title) title.textContent = 'Syncing…';
      if (sub) sub.textContent = 'Checking cloud for new files…';
    } else if (mode === 'synced') {
      btn.disabled = false;
      btn.setAttribute('aria-busy', 'false');
      btn.setAttribute('aria-label', 'Library synced');
      btn.classList.remove('is-syncing');
      btn.classList.add('is-synced');
      if (refreshIcon) {
        refreshIcon.classList.remove('is-spinning');
        refreshIcon.classList.add('hidden');
      }
      if (checkIcon) checkIcon.classList.remove('hidden');
      if (title) title.textContent = 'Synced';
      if (sub) sub.textContent = 'Last synced just now';
      state.syncResetTimer = setTimeout(() => {
        state.syncResetTimer = null;
        setSyncNowButtonState('idle');
      }, 1800);
    } else if (mode === 'error') {
      btn.disabled = false;
      btn.setAttribute('aria-busy', 'false');
      btn.setAttribute('aria-label', 'Sync Now — retry syncing cloud library');
      btn.classList.remove('is-syncing', 'is-synced');
      if (refreshIcon) {
        refreshIcon.classList.remove('is-spinning', 'hidden');
      }
      if (checkIcon) checkIcon.classList.add('hidden');
      if (title) title.textContent = 'Sync Now';
      if (sub) sub.textContent = errorSub || 'Sync failed — tap to retry';
    } else {
      btn.disabled = false;
      btn.setAttribute('aria-busy', 'false');
      btn.setAttribute('aria-label', 'Sync Now — check cloud for new files');
      btn.classList.remove('is-syncing', 'is-synced');
      if (refreshIcon) {
        refreshIcon.classList.remove('is-spinning', 'hidden');
      }
      if (checkIcon) checkIcon.classList.add('hidden');
      if (title) title.textContent = 'Sync Now';
      if (sub) sub.textContent = formatRelativeSyncTime(state.lastSyncedAtMs);
    }
  }

  // ==================== GALLERY DATA & TIMELINE ====================
  async function loadGallery(forceSync = false, { silent = false, throwOnError = false } = {}) {
    if (!state.session || state.isLoadingPhotos) return false;
    if (forceSync) {
      await refreshAssignedStorageNode();
      await probeDirectStorageNode();
      updateServerNodeIndicator();
    }
    state.isLoadingPhotos = true;
    const refreshSvg = $('refreshGalleryBtn')?.querySelector('.refresh-svg');
    if (!silent && refreshSvg) refreshSvg.classList.add('is-spinning');
    if (state.photos.length === 0) {
      $('gallerySkeleton').classList.remove('hidden');
      $('galleryEmptyState').classList.add('hidden');
    }

    try {
      const headers = {};
      if (!forceSync && state.photosEtag && state.photos.length > 0 && !state.hasMore) {
        headers['If-None-Match'] = state.photosEtag;
      }
      const query = new URLSearchParams({ limit: '240', offset: '0' });
      if (forceSync) query.set('sync', '1');
      if (state.selectedYear) query.set('year', String(state.selectedYear));

      const res = await apiFetch(`/api/photos?${query.toString()}`, { headers });
      const syncNowMs = Date.now();
      state.lastAutoSyncMs = syncNowMs;
      state.lastSyncedAtMs = syncNowMs;
      if (res.status === 304) {
        if (!silent) renderGallery();
        refreshSyncNowSubLabel();
        return false;
      }
      if (!res.ok) throw new Error(`Server returned HTTP ${res.status}`);
      const etag = res.headers.get('ETag');
      if (etag && !state.selectedYear) state.photosEtag = etag;

      const data = await res.json();
      state.photos = Array.isArray(data.photos) ? data.photos : [];
      state.totalPhotos = Number(data.total) || state.photos.length;
      state.trashCount = Number(data.trashCount) || 0;
      state.protectedCount =
        typeof data.protectedCount === 'number'
          ? data.protectedCount
          : state.photos.filter((p) => Boolean(p.keepOriginalOnDevice)).length;
      state.favoriteCount =
        typeof data.favoriteCount === 'number'
          ? data.favoriteCount
          : state.photos.filter((p) => Boolean(p.isFavorite)).length;
      state.hasMore = Boolean(data.hasMore);
      updateTrashBadge();
      updateProtectedBadge();
      updateFavoriteBadge();
      if (Array.isArray(data.years)) {
        state.years = data.years;
        renderYearPills();
      }

      // Server index changed (e.g. from phone client): refresh whichever category view is open!
      if (state.filterMedia === 'protected' && !state.isMutatingProtection) {
        loadProtectedPhotos({ silent: true });
      } else if (state.filterMedia === 'favorite') {
        loadFavoritePhotos({ silent: true });
      } else if (state.filterMedia === 'trash') {
        loadTrash({ silent: true });
      } else if (state.filterMedia === 'albums') {
        loadAlbums();
        if (state.activeAlbum) openAlbumDetail(state.activeAlbum.id);
      } else if (state.filterMedia === 'map') {
        loadPhotoMap();
      } else {
        // Mark category caches dirty so switching to them fetches fresh server data
        state.protectedLoadedOnce = false;
        state.favoriteLoadedOnce = false;
      }

      renderGallery();
      if (!silent) {
        verifySession();
      }
      refreshSyncNowSubLabel();
      refreshUserSyncStatus();
      return true;
    } catch (err) {
      if (throwOnError) throw err;
      if (silent) return false;
      if (state.photos.length === 0) {
        $('galleryEmptyState').classList.remove('hidden');
        setMascotMood($('emptyStateMascot'), 'alert');
        $('emptyStateTitle').textContent = 'Could Not Load Photos';
        $('emptyStateText').textContent = err.message || 'Check your connection and retry.';
      } else {
        showToast(err.message || 'Refresh failed', 'rose');
      }
      return false;
    } finally {
      state.isLoadingPhotos = false;
      $('gallerySkeleton').classList.add('hidden');
      if (refreshSvg && !state.isManualSyncing) refreshSvg.classList.remove('is-spinning');
    }
  }

  async function syncGalleryFromServerIfChanged({ force = false } = {}) {
    if (!state.session || state.activeView !== 'gallery') return;
    if (state.isLoadingPhotos || state.isMutatingProtection || uploadState.isRunning) return;
    const now = Date.now();
    if (!force && now - state.lastAutoSyncMs < 5000) return;
    // Periodically re-check the user's assigned storage node from the backend (at most every 60s)
    // so moving a user to a different storage node takes effect cleanly without reloading the tab.
    if (force || now - state.lastNodeResolveMs >= 60_000) {
      const syncRes = await refreshAssignedStorageNode();
      if (syncRes && syncRes.unauthorized) {
        signOut(false);
        showToast('Session expired — please sign in again.', 'rose');
        openLoginModal();
        return;
      }
      if (syncRes && syncRes.nodeChanged) {
        await probeDirectStorageNode();
        updateServerNodeIndicator();
        await loadGallery(false, { silent: false });
        return;
      }
    }
    await loadGallery(false, { silent: true });
  }

  function isServerSearchMode() {
    return (
      Boolean(String(state.searchQuery || '').trim()) &&
      (state.filterMedia === 'all' || state.filterMedia === 'photo' || state.filterMedia === 'video')
    );
  }

  function clearServerSearchState() {
    state.searchRequestSeq += 1;
    state.serverSearchQuery = '';
    state.serverSearchResults = [];
    state.serverSearchTotal = 0;
    state.serverSearchHasMore = false;
    state.isSearchingServer = false;
  }

  async function runServerSearch({ append = false } = {}) {
    const q = String(state.searchQuery || '').trim();
    if (!state.session || !q || !isServerSearchMode()) {
      clearServerSearchState();
      return;
    }
    if (append && (!state.serverSearchHasMore || state.isSearchingServer)) return;

    const mySeq = ++state.searchRequestSeq;
    state.isSearchingServer = true;
    if (append) {
      $('loadMoreWrap').classList.remove('hidden');
    } else {
      renderGallery();
    }

    try {
      const offset = append && state.serverSearchQuery === q ? state.serverSearchResults.length : 0;
      const query = new URLSearchParams({
        q,
        limit: '240',
        offset: String(offset),
      });
      if (state.filterMedia === 'photo') query.set('mediaType', 'photo');
      else if (state.filterMedia === 'video') query.set('mediaType', 'video');
      if (state.selectedYear) query.set('year', String(state.selectedYear));

      const res = await apiFetch(`/api/photos?${query.toString()}`);
      if (mySeq !== state.searchRequestSeq) return;
      if (!res.ok) throw new Error(`Search failed (HTTP ${res.status})`);
      const data = await res.json();
      if (mySeq !== state.searchRequestSeq) return;

      const incoming = Array.isArray(data.photos) ? data.photos : [];
      if (append && state.serverSearchQuery === q) {
        const seen = new Set(state.serverSearchResults.map((p) => String(p.hash || '').toLowerCase()));
        for (const p of incoming) {
          const k = String(p.hash || '').toLowerCase();
          if (k && !seen.has(k)) {
            seen.add(k);
            state.serverSearchResults.push(p);
          }
        }
      } else {
        state.serverSearchResults = incoming;
      }
      state.serverSearchQuery = q;
      state.serverSearchTotal = Number(data.total) || state.serverSearchResults.length;
      state.serverSearchHasMore = Boolean(data.hasMore) && incoming.length > 0;
      renderGallery();
    } catch {
      // Keep client-side matches gracefully if transient network error occurs
    } finally {
      if (mySeq === state.searchRequestSeq) {
        state.isSearchingServer = false;
        renderGallery();
      }
    }
  }

  async function loadMorePhotos() {
    if (isServerSearchMode()) {
      await runServerSearch({ append: true });
      return;
    }
    if (!state.session || !state.hasMore || state.isLoadingMore || state.isLoadingPhotos) return;
    state.isLoadingMore = true;
    $('loadMoreWrap').classList.remove('hidden');
    try {
      const query = new URLSearchParams({
        limit: '240',
        offset: String(state.photos.length),
      });
      if (state.selectedYear) query.set('year', String(state.selectedYear));
      const res = await apiFetch(`/api/photos?${query.toString()}`);
      if (!res.ok) return;
      const data = await res.json();
      const incoming = Array.isArray(data.photos) ? data.photos : [];
      const seen = new Set(state.photos.map((p) => p.hash.toLowerCase()));
      for (const p of incoming) {
        if (!seen.has(p.hash.toLowerCase())) {
          seen.add(p.hash.toLowerCase());
          state.photos.push(p);
        }
      }
      state.hasMore = Boolean(data.hasMore) && incoming.length > 0;
      renderGallery();
    } finally {
      state.isLoadingMore = false;
      if (!state.hasMore) $('loadMoreWrap').classList.add('hidden');
    }
  }

  function renderYearPills() {
    const bar = $('yearJumpBar');
    if (!state.years || state.years.length <= 1) {
      bar.classList.add('hidden');
      return;
    }
    bar.classList.remove('hidden');
    bar.innerHTML = '';

    const allBtn = document.createElement('button');
    allBtn.type = 'button';
    allBtn.className = `year-pill${state.selectedYear === null ? ' is-active' : ''}`;
    allBtn.textContent = `All (${state.years.reduce((s, y) => s + y.count, 0)})`;
    allBtn.addEventListener('click', () => {
      state.selectedYear = null;
      state.photosEtag = null;
      renderYearPills();
      if (isServerSearchMode()) {
        runServerSearch({ append: false });
      }
      loadGallery(false);
    });
    bar.appendChild(allBtn);

    for (const yr of state.years) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `year-pill${state.selectedYear === yr.year ? ' is-active' : ''}`;
      btn.textContent = `${yr.year} · ${yr.count}`;
      btn.addEventListener('click', () => {
        state.selectedYear = yr.year;
        state.photosEtag = null;
        renderYearPills();
        if (isServerSearchMode()) {
          runServerSearch({ append: false });
        }
        loadGallery(false);
      });
      bar.appendChild(btn);
    }
  }

  function updateTrashBadge() {
    const badge = $('trashCountBadge');
    if (!badge) return;
    if (state.trashCount > 0) {
      badge.textContent = String(state.trashCount);
      badge.classList.remove('hidden');
    } else {
      badge.classList.add('hidden');
    }
  }

  function updateProtectedBadge() {
    const badge = $('protectedCountBadge');
    if (!badge) return;
    if (state.protectedCount > 0) {
      badge.textContent = String(state.protectedCount);
      badge.classList.remove('hidden');
    } else {
      badge.classList.add('hidden');
    }
  }

  function updateFavoriteBadge() {
    const badge = $('favoriteCountBadge');
    if (!badge) return;
    if (state.favoriteCount > 0) {
      badge.textContent = String(state.favoriteCount);
      badge.classList.remove('hidden');
    } else {
      badge.classList.add('hidden');
    }
  }

  function applyServerCategoryCounts(data) {
    if (!data || typeof data !== 'object') return;
    if (typeof data.protectedCount === 'number') {
      state.protectedCount = Math.max(0, data.protectedCount);
      updateProtectedBadge();
    }
    if (typeof data.favoriteCount === 'number') {
      state.favoriteCount = Math.max(0, data.favoriteCount);
      updateFavoriteBadge();
    }
    if (typeof data.trashCount === 'number') {
      state.trashCount = Math.max(0, data.trashCount);
      updateTrashBadge();
    }
  }

  function updateProtectedBannerUI(progressMessage = null) {
    const list = state.protectedLoadedOnce
      ? state.protectedPhotos
      : state.photos.filter((p) => Boolean(p.keepOriginalOnDevice));
    const totalBytes = list.reduce((sum, p) => sum + (Number(p.size) || 0), 0);
    const sub = $('protectedBannerSub');
    if (sub) {
      if (progressMessage) {
        sub.textContent = progressMessage;
      } else {
        sub.textContent =
          list.length > 0
            ? `${list.length} protected original(s) (${formatBytes(totalBytes)}) · Won't be auto-compressed into proxies on your phone.`
            : 'No protected originals yet. Restored or protected photos appear here so they stay full-resolution on your phone.';
      }
    }
    const busy = Boolean(state.isMutatingProtection);
    const selAllBtn = $('selectAllProtectedBtn');
    const unlockAllBtn = $('allowReproxyAllProtectedBtn');
    if (selAllBtn) selAllBtn.disabled = busy || list.length === 0;
    if (unlockAllBtn) {
      unlockAllBtn.disabled = busy || list.length === 0;
      if (!busy) unlockAllBtn.textContent = 'Allow Space Saving for All';
    }
  }

  async function loadProtectedPhotos({ silent = false } = {}) {
    if (!state.session) return;
    const mySeq = ++state.protectedLoadSeq;
    state.isLoadingProtected = true;
    const sub = $('protectedBannerSub');
    if (!silent && sub && !state.protectedLoadedOnce) {
      sub.textContent = 'Loading all protected originals from server…';
    }
    try {
      const collected = [];
      const seen = new Set();
      let offset = 0;
      const limit = 1000;
      let serverMeta = null;
      while (true) {
        const res = await apiFetch(`/api/photos?protected=1&limit=${limit}&offset=${offset}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (mySeq !== state.protectedLoadSeq) return;
        serverMeta = data;
        const page = Array.isArray(data.photos) ? data.photos : [];
        for (const p of page) {
          if (!p || !p.keepOriginalOnDevice) continue;
          const k = String(p.hash || '').toLowerCase();
          if (k && !seen.has(k)) {
            seen.add(k);
            collected.push(p);
          }
        }
        offset += page.length;
        if (!data.hasMore || page.length === 0) break;
      }
      if (mySeq !== state.protectedLoadSeq) return;
      state.protectedPhotos = collected;
      state.protectedLoadedOnce = true;
      // Reconcile keepOriginalOnDevice across already-loaded main/favorite/album arrays too
      const protectedSet = seen;
      for (const list of [state.photos, state.favoritePhotos, state.activeAlbumPhotos]) {
        for (const p of list) {
          const k = String(p.hash || '').toLowerCase();
          p.keepOriginalOnDevice = protectedSet.has(k);
        }
      }
      state.protectedCount =
        serverMeta && typeof serverMeta.protectedCount === 'number'
          ? serverMeta.protectedCount
          : collected.length;
      if (serverMeta) applyServerCategoryCounts(serverMeta);
      updateProtectedBadge();
      updateProtectedBannerUI();
      renderGallery();
    } catch (err) {
      if (!silent && mySeq === state.protectedLoadSeq) {
        showToast(err.message || 'Could not load Protected photos', 'rose');
      }
    } finally {
      if (mySeq === state.protectedLoadSeq) {
        state.isLoadingProtected = false;
        if (state.filterMedia === 'protected') renderGallery();
      }
    }
  }

  async function loadFavoritePhotos({ silent = false } = {}) {
    if (!state.session) return;
    const mySeq = ++state.favoriteLoadSeq;
    state.isLoadingFavorites = true;
    try {
      const collected = [];
      const seen = new Set();
      let offset = 0;
      const limit = 1000;
      let serverMeta = null;
      while (true) {
        const res = await apiFetch(`/api/photos?favorite=1&limit=${limit}&offset=${offset}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (mySeq !== state.favoriteLoadSeq) return;
        serverMeta = data;
        const page = Array.isArray(data.photos) ? data.photos : [];
        for (const p of page) {
          if (!p || !p.isFavorite) continue;
          const k = String(p.hash || '').toLowerCase();
          if (k && !seen.has(k)) {
            seen.add(k);
            collected.push(p);
          }
        }
        offset += page.length;
        if (!data.hasMore || page.length === 0) break;
      }
      if (mySeq !== state.favoriteLoadSeq) return;
      state.favoritePhotos = collected;
      state.favoriteLoadedOnce = true;
      for (const list of [state.photos, state.protectedPhotos, state.activeAlbumPhotos]) {
        for (const p of list) {
          const k = String(p.hash || '').toLowerCase();
          p.isFavorite = seen.has(k);
        }
      }
      state.favoriteCount =
        serverMeta && typeof serverMeta.favoriteCount === 'number'
          ? serverMeta.favoriteCount
          : collected.length;
      if (serverMeta) applyServerCategoryCounts(serverMeta);
      updateFavoriteBadge();
      renderGallery();
    } catch (err) {
      if (!silent && mySeq === state.favoriteLoadSeq) {
        showToast(err.message || 'Could not load Favorites', 'rose');
      }
    } finally {
      if (mySeq === state.favoriteLoadSeq) {
        state.isLoadingFavorites = false;
        if (state.filterMedia === 'favorite') renderGallery();
      }
    }
  }

  async function loadTrash({ silent = false } = {}) {
    if (!state.session) return;
    const mySeq = ++state.trashLoadSeq;
    state.isLoadingTrash = true;
    try {
      const res = await apiFetch('/api/photos/trash');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (mySeq !== state.trashLoadSeq) return;
      state.trashPhotos = Array.isArray(data.photos) ? data.photos : [];
      state.trashCount = Number(data.total) || state.trashPhotos.length;
      updateTrashBadge();
      $('trashBannerSub').textContent =
        state.trashPhotos.length > 0
          ? `${state.trashPhotos.length} item(s) (${formatBytes(data.trashBytes || 0)}) · Auto-deleted after ${data.retentionDays || 30} days.`
          : 'Trash is empty. Deleted items stay here for 30 days before permanent removal.';
      $('emptyTrashBtn').disabled = state.trashPhotos.length === 0;
      renderGallery();
    } catch (err) {
      if (!silent && mySeq === state.trashLoadSeq) {
        showToast(err.message || 'Could not load Trash', 'rose');
      }
    } finally {
      if (mySeq === state.trashLoadSeq) {
        state.isLoadingTrash = false;
      }
    }
  }

  function matchesSmartSearch(p, rawQuery) {
    const q = String(rawQuery || '').trim().toLowerCase();
    if (!q) return true;
    const tokens = q.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return true;
    const isVid = isVideoPhoto(p);
    const dateStr = String(p.photoDate || (p.takenAt || '').slice(0, 10) || (p.uploadedAt || '').slice(0, 10));
    const mo = /^\d{4}-(\d{2})/.test(dateStr) ? Number(dateStr.slice(5, 7)) : 0;
    const moNames = mo >= 1 && mo <= 12 ? MONTH_SEARCH_NAMES[mo - 1] : [];
    const hay = [
      p.originalName || '',
      p.photoDate || '',
      p.takenAt || '',
      p.savedPath || '',
      p.cameraModel || '',
      p.locationLabel || '',
      typeof p.gpsLat === 'number' && typeof p.gpsLng === 'number'
        ? `${p.gpsLat.toFixed(2)},${p.gpsLng.toFixed(2)} gps map location`
        : '',
      ...moNames,
      isVid ? 'video videos movie clip' : 'photo photos image picture',
      p.isFavorite ? 'favorite favorites fav starred heart' : '',
      p.keepOriginalOnDevice ? 'protected restored original' : '',
    ]
      .join(' ')
      .toLowerCase();
    return tokens.every((tok) => hay.includes(tok));
  }

  function filteredPhotos() {
    if (state.filterMedia === 'albums') {
      if (!state.activeAlbum) return [];
      return state.activeAlbumPhotos.filter(
        (p) => !state.searchQuery || matchesSmartSearch(p, state.searchQuery)
      );
    }
    if (state.filterMedia === 'map') {
      let list = (state.mapData && Array.isArray(state.mapData.photos) ? state.mapData.photos : []).slice();
      if (state.selectedMapFilter && state.selectedMapFilter.hashes && state.selectedMapFilter.hashes.size > 0) {
        const allowed = state.selectedMapFilter.hashes;
        list = list.filter((p) => allowed.has(String(p.hash).toLowerCase()));
      } else if (state.selectedMapClusterId && state.mapData && Array.isArray(state.mapData.clusters)) {
        const cl = state.mapData.clusters.find((c) => c.id === state.selectedMapClusterId);
        if (cl) {
          const allowed = new Set(cl.hashes.map((h) => String(h).toLowerCase()));
          list = list.filter((p) => allowed.has(String(p.hash).toLowerCase()));
        }
      }
      return list.filter((p) => !state.searchQuery || matchesSmartSearch(p, state.searchQuery));
    }
    if (state.filterMedia === 'protected') {
      const base = state.protectedLoadedOnce
        ? state.protectedPhotos
        : state.photos.filter((p) => Boolean(p.keepOriginalOnDevice));
      return base.filter((p) => {
        if (!p.keepOriginalOnDevice) return false;
        if (state.selectedYear) {
          const rawDate = String(p.photoDate || p.takenAt || p.uploadedAt || '');
          const match = /^(\d{4})/.exec(rawDate);
          const itemYear = match ? Number(match[1]) : null;
          if (itemYear !== Number(state.selectedYear)) return false;
        }
        if (state.searchQuery && !matchesSmartSearch(p, state.searchQuery)) return false;
        return true;
      });
    }
    if (state.filterMedia === 'favorite') {
      const base = state.favoriteLoadedOnce
        ? state.favoritePhotos
        : state.photos.filter((p) => Boolean(p.isFavorite));
      return base.filter((p) => {
        if (!p.isFavorite) return false;
        if (state.selectedYear) {
          const rawDate = String(p.photoDate || p.takenAt || p.uploadedAt || '');
          const match = /^(\d{4})/.exec(rawDate);
          const itemYear = match ? Number(match[1]) : null;
          if (itemYear !== Number(state.selectedYear)) return false;
        }
        if (state.searchQuery && !matchesSmartSearch(p, state.searchQuery)) return false;
        return true;
      });
    }
    const isTrash = state.filterMedia === 'trash';
    const trimmedQ = String(state.searchQuery || '').trim();
    if (!isTrash && trimmedQ && state.serverSearchQuery === trimmedQ) {
      return state.serverSearchResults.filter((p) => {
        const isVid = isVideoPhoto(p);
        if (state.filterMedia === 'photo' && isVid) return false;
        if (state.filterMedia === 'video' && !isVid) return false;
        return true;
      });
    }
    const source = isTrash ? state.trashPhotos : state.photos;
    return source.filter((p) => {
      const isVid = isVideoPhoto(p);
      if (state.filterMedia === 'photo' && isVid) return false;
      if (state.filterMedia === 'video' && !isVid) return false;
      if (state.searchQuery && !matchesSmartSearch(p, state.searchQuery)) return false;
      return true;
    });
  }

  function formatLocalYmd(date) {
    const y = String(date.getFullYear()).padStart(4, '0');
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function resolvePhotoLocalYmd(photo) {
    if (photo && typeof photo.photoDate === 'string') {
      const trimmed = photo.photoDate.trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
    }
    const fallback = (photo && (photo.takenAt || photo.uploadedAt)) || null;
    if (fallback) {
      const ms = Date.parse(String(fallback));
      if (!Number.isNaN(ms)) return formatLocalYmd(new Date(ms));
    }
    return null;
  }

  function parseLocalYmdToDate(ymd) {
    const y = Number(ymd.slice(0, 4));
    const m = Number(ymd.slice(5, 7));
    const d = Number(ymd.slice(8, 10));
    return new Date(y, m - 1, d);
  }

  function photoIntraDaySortMs(photo) {
    if (photo && photo.takenAt) {
      const ms = Date.parse(String(photo.takenAt));
      if (!Number.isNaN(ms)) return ms;
    }
    if (photo && photo.uploadedAt) {
      const ms = Date.parse(String(photo.uploadedAt));
      if (!Number.isNaN(ms)) return ms;
    }
    return 0;
  }

  function groupPhotosIntoSections(items) {
    const now = new Date();
    const todayKey = formatLocalYmd(now);
    const yestDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    const yestKey = formatLocalYmd(yestDate);
    const map = new Map();

    const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
    const monthFmt = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' });

    for (const p of items) {
      const ymd = resolvePhotoLocalYmd(p);
      let key = 'undated';
      let label = 'Undated';
      if (ymd) {
        const localDate = parseLocalYmdToDate(ymd);
        if (state.grouping === 'year') {
          key = ymd.slice(0, 4);
          label = key;
        } else if (state.grouping === 'month') {
          key = ymd.slice(0, 7);
          label = monthFmt.format(localDate);
        } else {
          key = ymd;
          if (ymd === todayKey) label = 'Today';
          else if (ymd === yestKey) label = 'Yesterday';
          else label = dayFmt.format(localDate);
        }
      }
      if (!map.has(key)) map.set(key, { key, label, photos: [] });
      map.get(key).photos.push(p);
    }

    const sections = Array.from(map.values());
    const oldestFirst = state.sortOrder === 'oldest';
    sections.sort((a, b) => {
      if (a.key === 'undated' && b.key === 'undated') return 0;
      if (a.key === 'undated') return 1;
      if (b.key === 'undated') return -1;
      return oldestFirst ? a.key.localeCompare(b.key) : b.key.localeCompare(a.key);
    });
    for (const sec of sections) {
      sec.photos.sort((a, b) => {
        const d = oldestFirst
          ? photoIntraDaySortMs(a) - photoIntraDaySortMs(b)
          : photoIntraDaySortMs(b) - photoIntraDaySortMs(a);
        if (d !== 0) return d;
        return oldestFirst
          ? String(a.originalName || '').localeCompare(String(b.originalName || ''))
          : String(b.originalName || '').localeCompare(String(a.originalName || ''));
      });
    }
    return sections;
  }

  // ==================== TWO-TIER THUMBNAIL CACHE & VIEWPORT-FIRST QUEUE ====================
  function getThumbSessionScope() {
    const email = (state.whoami && state.whoami.email) || (state.session && state.session.user && state.session.user.email) || '';
    const node = (state.session && state.session.nodeId) || 'primary';
    const raw = `${email || 'user'}_${node}`.toLowerCase().replace(/[^a-z0-9_-]/g, '_');
    return raw || 'default';
  }

  function getThumbDiskCacheRequest(hash) {
    return `${window.location.origin}/__photohub_thumb__/${getThumbSessionScope()}/${encodeURIComponent(hash)}?size=thumb`;
  }

  function isNonBrowserImageContentType(contentType) {
    return /image\/(heic|heif|x-adobe-dng|tiff)/i.test(String(contentType || ''));
  }

  function openThumbDiskCache() {
    if (typeof window === 'undefined' || !('caches' in window)) {
      return Promise.resolve(null);
    }
    if (!thumbDiskCachePromise) {
      // Flush legacy v1/v2 caches once so any previously cached unreadable HEIC or green DNG blobs are cleared
      for (const legacyName of LEGACY_THUMB_DISK_CACHE_NAMES) {
        window.caches.delete(legacyName).catch(() => {});
      }
      thumbDiskCachePromise = window.caches
        .open(THUMB_DISK_CACHE_NAME)
        .catch(() => null);
    }
    return thumbDiskCachePromise;
  }

  async function readThumbFromDiskCache(hash) {
    try {
      const cache = await openThumbDiskCache();
      if (!cache) return null;
      const reqUrl = getThumbDiskCacheRequest(hash);
      const res = await cache.match(reqUrl);
      if (!res || !res.ok) return null;
      if (isNonBrowserImageContentType(res.headers.get('content-type'))) {
        cache.delete(reqUrl).catch(() => {});
        return null;
      }
      const blob = await res.blob();
      if (!blob || blob.size === 0) return null;
      const objUrl = URL.createObjectURL(blob);
      rememberThumbUrl(hash, objUrl);
      return objUrl;
    } catch {
      return null;
    }
  }

  function writeThumbToDiskCache(hash, responseClone) {
    if (!responseClone) return;
    openThumbDiskCache()
      .then(async (cache) => {
        if (!cache) return;
        await cache.put(getThumbDiskCacheRequest(hash), responseClone);
        thumbDiskWriteCount += 1;
        if (thumbDiskWriteCount % 120 === 0) {
          const keys = await cache.keys();
          if (keys.length > MAX_THUMB_DISK_ENTRIES) {
            const toDelete = keys.slice(0, keys.length - MAX_THUMB_DISK_ENTRIES);
            await Promise.all(toDelete.map((k) => cache.delete(k).catch(() => {})));
          }
        }
      })
      .catch(() => {});
  }

  // Lazy Thumbnail IntersectionObserver (tracks viewport visibility for LIFO visible-first priority)
  const thumbObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const tile = entry.target;
        if (entry.isIntersecting) {
          visibleThumbTiles.add(tile);
          if (tile.dataset.thumbLoaded === '1') {
            thumbObserver.unobserve(tile);
            visibleThumbTiles.delete(tile);
            continue;
          }
          const hash = tile.dataset.hash;
          const isVid = tile.dataset.video === '1';
          const needsProxy = tile.dataset.needsProxy === '1';
          if (hash) {
            queueThumbnailLoad(tile, hash, isVid, needsProxy);
          }
        } else {
          visibleThumbTiles.delete(tile);
        }
      }
    },
    { rootMargin: '420px 0px' }
  );

  function cancelStaleThumbFetches() {
    // Drop queued tiles that were detached from DOM during view/filter switches
    for (let i = thumbFetchQueue.length - 1; i >= 0; i--) {
      if (!thumbFetchQueue[i] || !thumbFetchQueue[i].tile || !thumbFetchQueue[i].tile.isConnected) {
        thumbFetchQueue.splice(i, 1);
      }
    }
    for (const tile of Array.from(visibleThumbTiles)) {
      if (!tile.isConnected) visibleThumbTiles.delete(tile);
    }
    // Abort in-flight grid fetches whose hashes are no longer mounted in the current view
    for (const [hash, ctrl] of Array.from(thumbAbortControllers.entries())) {
      const stillMounted = Boolean(
        document.querySelector(`.photo-tile[data-hash="${CSS.escape(hash)}"]`)
      );
      if (!stillMounted) {
        try {
          ctrl.abort();
        } catch {
          // ignore
        }
        thumbAbortControllers.delete(hash);
      }
    }
  }

  function clearThumbCache({ clearDisk = false } = {}) {
    for (const ctrl of thumbAbortControllers.values()) {
      try {
        ctrl.abort();
      } catch {
        // ignore
      }
    }
    thumbAbortControllers.clear();
    for (const url of thumbUrlCache.values()) {
      URL.revokeObjectURL(url);
    }
    thumbUrlCache.clear();
    thumbInFlight.clear();
    visibleThumbTiles.clear();
    thumbFetchQueue.length = 0;
    if (clearDisk && typeof window !== 'undefined' && 'caches' in window) {
      thumbDiskCachePromise = null;
      window.caches.delete(THUMB_DISK_CACHE_NAME).catch(() => {});
    }
  }

  function rememberThumbUrl(hash, objectUrl) {
    if (thumbUrlCache.has(hash)) {
      const prev = thumbUrlCache.get(hash);
      thumbUrlCache.delete(hash);
      if (prev && prev !== objectUrl) {
        URL.revokeObjectURL(prev);
      }
    }
    thumbUrlCache.set(hash, objectUrl);
    if (thumbUrlCache.size > MAX_THUMB_CACHE) {
      const oldestKey = thumbUrlCache.keys().next().value;
      const oldUrl = thumbUrlCache.get(oldestKey);
      thumbUrlCache.delete(oldestKey);
      if (oldUrl) URL.revokeObjectURL(oldUrl);
    }
  }

  function applyThumbToTile(tile, url) {
    if (!tile || !url) return;
    tile.dataset.thumbLoaded = '1';
    visibleThumbTiles.delete(tile);
    thumbObserver.unobserve(tile);
    const img = tile.querySelector('img');
    const shimmer = tile.querySelector('.photo-tile-shimmer');
    if (img) {
      if (img.src !== url) img.src = url;
      if (img.complete && img.naturalWidth > 0) {
        img.classList.add('is-loaded');
        if (shimmer) shimmer.remove();
      } else {
        img.onload = () => {
          img.classList.add('is-loaded');
          if (shimmer) shimmer.remove();
        };
        img.onerror = () => {
          const hash = tile.dataset.hash;
          if (hash) {
            if (thumbUrlCache.get(hash) === url) {
              thumbUrlCache.delete(hash);
              URL.revokeObjectURL(url);
            }
            openThumbDiskCache()
              .then((c) => c && c.delete(getThumbDiskCacheRequest(hash)))
              .catch(() => {});
          }
          showTileFallback(tile, tile.dataset.video === '1');
        };
      }
    }
  }

  function showTileFallback(tile, isVid) {
    if (!tile) return;
    tile.dataset.thumbLoaded = '1';
    visibleThumbTiles.delete(tile);
    thumbObserver.unobserve(tile);
    const shimmer = tile.querySelector('.photo-tile-shimmer');
    if (shimmer) shimmer.remove();
    if (tile.querySelector('.tile-placeholder')) return;
    const ph = document.createElement('div');
    ph.className = 'tile-placeholder';
    ph.innerHTML = isVid
      ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="24" height="24"><polygon points="5 3 19 12 5 21 5 3"/></svg><span>Video</span>`
      : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="24" height="24"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg><span>Photo</span>`;
    tile.appendChild(ph);
  }

  /**
   * Shared deduplicated micro-thumbnail loader (L1 RAM -> L2 Browser Cache Storage -> Server `?size=thumb` WebP/JPEG).
   */
  function fetchThumbUrl(hash, { abortable = false } = {}) {
    if (!hash) return Promise.resolve(null);
    if (thumbUrlCache.has(hash)) {
      // Refresh LRU recency
      const hit = thumbUrlCache.get(hash);
      thumbUrlCache.delete(hash);
      thumbUrlCache.set(hash, hit);
      return Promise.resolve(hit);
    }
    if (thumbInFlight.has(hash)) {
      return thumbInFlight.get(hash);
    }

    const p = (async () => {
      // Check L2 persistent browser Cache Storage first (0 network latency on reload!)
      const diskHit = await readThumbFromDiskCache(hash);
      if (diskHit) return diskHit;

      const controller = abortable && typeof AbortController !== 'undefined' ? new AbortController() : null;
      if (controller) thumbAbortControllers.set(hash, controller);
      try {
        const res = await apiFetch(`/api/photo/${encodeURIComponent(hash)}/preview?size=thumb`, {
          headers: { Accept: 'image/webp,image/*,*/*;q=0.8' },
          ...(controller ? { signal: controller.signal } : {}),
        });
        if (!res.ok) return null;
        const contentType = res.headers.get('content-type') || '';
        const isRawNonBrowser = isNonBrowserImageContentType(contentType);
        const cloneForDisk = isRawNonBrowser ? null : res.clone();
        const blob = await res.blob();
        if (!blob || blob.size === 0) return null;
        if (cloneForDisk) {
          writeThumbToDiskCache(hash, cloneForDisk);
        }
        const objUrl = URL.createObjectURL(blob);
        rememberThumbUrl(hash, objUrl);
        return objUrl;
      } catch {
        return null;
      } finally {
        if (controller && thumbAbortControllers.get(hash) === controller) {
          thumbAbortControllers.delete(hash);
        }
      }
    })().finally(() => {
      thumbInFlight.delete(hash);
    });

    thumbInFlight.set(hash, p);
    return p;
  }

  function queueThumbnailLoad(tile, hash, isVid) {
    if (thumbUrlCache.has(hash)) {
      applyThumbToTile(tile, thumbUrlCache.get(hash));
      return;
    }
    if (thumbInFlight.has(hash)) {
      thumbInFlight.get(hash).then((url) => {
        if (!tile.isConnected) return;
        if (url) applyThumbToTile(tile, url);
        else showTileFallback(tile, isVid);
      });
      return;
    }
    // Check L2 persistent Cache Storage without consuming a network concurrency slot
    if (typeof window !== 'undefined' && 'caches' in window) {
      readThumbFromDiskCache(hash).then((diskHit) => {
        if (!tile.isConnected) return;
        if (diskHit) {
          applyThumbToTile(tile, diskHit);
          return;
        }
        if (tile.dataset.thumbLoaded === '1') return;
        thumbFetchQueue.push({ tile, hash, isVid });
        drainThumbQueue();
      });
      return;
    }
    thumbFetchQueue.push({ tile, hash, isVid });
    drainThumbQueue();
  }

  function pickNextPriorityThumbJob() {
    // Prefer the most recently entered currently-visible tile (LIFO visible-first),
    // discarding detached tiles so fast scrolling loads what's on-screen NOW!
    for (let i = thumbFetchQueue.length - 1; i >= 0; i--) {
      const job = thumbFetchQueue[i];
      if (!job || !job.tile || !job.tile.isConnected || job.tile.dataset.thumbLoaded === '1') {
        thumbFetchQueue.splice(i, 1);
        continue;
      }
      if (visibleThumbTiles.has(job.tile)) {
        thumbFetchQueue.splice(i, 1);
        return job;
      }
    }
    while (thumbFetchQueue.length > 0) {
      const job = thumbFetchQueue.pop();
      if (job && job.tile && job.tile.isConnected && job.tile.dataset.thumbLoaded !== '1') {
        return job;
      }
    }
    return null;
  }

  function drainThumbQueue() {
    while (activeThumbFetches < MAX_CONCURRENT_THUMBS && thumbFetchQueue.length > 0) {
      const job = pickNextPriorityThumbJob();
      if (!job) break;
      if (thumbUrlCache.has(job.hash)) {
        applyThumbToTile(job.tile, thumbUrlCache.get(job.hash));
        continue;
      }
      if (thumbInFlight.has(job.hash)) {
        thumbInFlight.get(job.hash).then((url) => {
          if (!job.tile.isConnected) return;
          if (url) applyThumbToTile(job.tile, url);
          else showTileFallback(job.tile, job.isVid);
        });
        continue;
      }

      activeThumbFetches++;
      fetchThumbUrl(job.hash, { abortable: true })
        .then((objUrl) => {
          if (objUrl) {
            document
              .querySelectorAll(`.photo-tile[data-hash="${CSS.escape(job.hash)}"]`)
              .forEach((t) => applyThumbToTile(t, objUrl));
          } else if (job.tile.isConnected) {
            showTileFallback(job.tile, job.isVid);
          }
        })
        .catch(() => {
          if (job.tile.isConnected) showTileFallback(job.tile, job.isVid);
        })
        .finally(() => {
          activeThumbFetches--;
          drainThumbQueue();
        });
    }
  }

  function renderGallery() {
    const isTrashView = state.filterMedia === 'trash';
    const isProtectedView = state.filterMedia === 'protected';
    const isFavoriteView = state.filterMedia === 'favorite';
    const isAlbumsView = state.filterMedia === 'albums';
    const isMapView = state.filterMedia === 'map';

    $('trashBanner').classList.toggle('hidden', !isTrashView);
    $('protectedBanner').classList.toggle('hidden', !isProtectedView);
    $('albumsViewSection').classList.toggle('hidden', !isAlbumsView);
    $('mapViewSection').classList.toggle('hidden', !isMapView);
    if (isProtectedView && !state.isMutatingProtection) {
      updateProtectedBannerUI();
    }

    if (isAlbumsView) {
      $('albumsOverviewPane').classList.toggle('hidden', Boolean(state.activeAlbum));
      $('activeAlbumBanner').classList.toggle('hidden', !state.activeAlbum);
      if (!state.activeAlbum) {
        $('galleryTimeline').innerHTML = '';
        $('galleryEmptyState').classList.add('hidden');
        $('loadMoreWrap').classList.add('hidden');
        renderTimelineScrubber([]);
        renderAlbumsGrid();
        return;
      }
    }

    const items = filteredPhotos();
    state.visibleFlatPhotos = items;

    const searchActive = isServerSearchMode();
    const vidCount = state.photos.filter(isVideoPhoto).length;
    const photoCount = state.photos.length - vidCount;
    const plural = (n, singular, pluralWord) => `${n} ${n === 1 ? singular : pluralWord}`;
    $('galleryCountsText').textContent = isTrashView
      ? `${plural(state.trashPhotos.length, 'item', 'items')} in Trash`
      : isProtectedView
        ? `${plural(items.length, 'protected original', 'protected originals')}`
        : isFavoriteView
          ? `${plural(items.length, 'favorite', 'favorites')}`
          : isAlbumsView && state.activeAlbum
            ? `${state.activeAlbum.name} · ${plural(items.length, 'item', 'items')}`
            : isMapView
              ? `${plural(items.length, 'mapped photo', 'mapped photos')}`
              : searchActive
                ? state.isSearchingServer && state.serverSearchQuery !== state.searchQuery.trim()
                  ? `Searching full library for "${state.searchQuery.trim()}"…`
                  : `${plural(state.serverSearchQuery === state.searchQuery.trim() ? state.serverSearchTotal : items.length, 'match', 'matches')} for "${state.searchQuery.trim()}"`
                : `${state.totalPhotos} total · ${plural(photoCount, 'photo', 'photos')} · ${plural(vidCount, 'video', 'videos')}${state.protectedCount > 0 ? ` · ${state.protectedCount} protected` : ''}`;

    const container = $('galleryTimeline');
    container.innerHTML = '';

    if (items.length === 0) {
      $('galleryEmptyState').classList.remove('hidden');
      setMascotMood($('emptyStateMascot'), 'sleeping');
      if (isTrashView) {
        $('emptyStateTitle').textContent = 'Trash is Empty';
        $('emptyStateText').textContent = 'Deleted photos appear here for 30 days before permanent removal.';
      } else if (isProtectedView) {
        $('emptyStateTitle').textContent = state.isLoadingProtected ? 'Loading Protected Originals…' : 'No Protected Originals';
        $('emptyStateText').textContent = state.isLoadingProtected
          ? 'Fetching all protected items across your cloud library…'
          : 'Restored or protected originals appear here so they stay full-resolution on your phone.';
      } else if (isFavoriteView) {
        $('emptyStateTitle').textContent = state.isLoadingFavorites ? 'Loading Favorites…' : 'No Favorites Yet';
        $('emptyStateText').textContent = state.isLoadingFavorites
          ? 'Fetching your favorited photos across your cloud library…'
          : 'Tap the ♥ heart on any photo in the webpage or phone app to add it here.';
      } else if (isAlbumsView && state.activeAlbum) {
        $('emptyStateTitle').textContent = 'Empty Album';
        $('emptyStateText').textContent = 'Select photos from All Photos and tap "+ Album" to add them here.';
      } else if (isMapView) {
        $('emptyStateTitle').textContent = 'No Photo Locations Yet';
        $('emptyStateText').textContent = 'Photos with camera GPS coordinates appear here automatically.';
      } else if (searchActive && state.isSearchingServer) {
        $('emptyStateTitle').textContent = 'Searching Cloud Library…';
        $('emptyStateText').textContent = `Looking across all ${state.totalPhotos.toLocaleString()} backed-up items…`;
      } else {
        $('emptyStateTitle').textContent = state.photos.length === 0 ? 'No Backups Yet' : 'No Matching Items';
        $('emptyStateText').textContent =
          state.photos.length === 0
            ? 'Drop photos onto this page or open PhotoHub on iOS / Android to back up.'
            : 'Try clearing your search or switching filters.';
      }
      $('loadMoreWrap').classList.add('hidden');
      renderTimelineScrubber([]);
      return;
    }

    $('galleryEmptyState').classList.add('hidden');
    const sections = groupPhotosIntoSections(items);
    const frag = document.createDocumentFragment();
    let flatIndex = 0;

    for (const sec of sections) {
      const secEl = document.createElement('section');
      secEl.className = 'timeline-section';
      secEl.dataset.secKey = sec.key;
      secEl.dataset.secLabel = sec.label;

      const head = document.createElement('div');
      head.className = 'timeline-heading';
      head.innerHTML = `<h3></h3><span class="timeline-count"></span>`;
      head.querySelector('h3').textContent = sec.label;
      head.querySelector('.timeline-count').textContent = `${sec.photos.length}`;
      secEl.appendChild(head);

      const grid = document.createElement('div');
      grid.className = 'photo-grid';

      for (const photo of sec.photos) {
        const idx = flatIndex++;
        const isVid = isVideoPhoto(photo);
        const needsProxy = photo.hasProxy !== true || photo.hasPreview === false;
        const normHash = photo.hash.toLowerCase();
        const isSelected = state.selectedHashes.has(normHash);

        const tile = document.createElement('div');
        tile.className = `photo-tile${isSelected ? ' is-selected' : ''}${isProtectedView && photo.keepOriginalOnDevice ? ' is-protected-view' : ''}`;
        tile.dataset.hash = photo.hash;
        tile.dataset.video = isVid ? '1' : '0';
        tile.dataset.needsProxy = needsProxy ? '1' : '0';
        tile.tabIndex = 0;
        tile.setAttribute('role', 'button');
        tile.setAttribute('aria-label', photo.originalName || 'Photo');

        const cachedThumbUrl = thumbUrlCache.get(photo.hash) || null;
        if (cachedThumbUrl) {
          tile.dataset.thumbLoaded = '1';
          tile.innerHTML = `<img alt="" decoding="async" draggable="false" class="is-loaded" />`;
          const imgEl = tile.querySelector('img');
          imgEl.alt = photo.originalName || '';
          imgEl.src = cachedThumbUrl;
        } else {
          tile.innerHTML = `<div class="photo-tile-shimmer"></div><img alt="" loading="lazy" decoding="async" draggable="false" />`;
          tile.querySelector('img').alt = photo.originalName || '';
        }

        if (state.isSelectionMode) {
          const chk = document.createElement('div');
          chk.className = 'tile-select-check';
          chk.textContent = isSelected ? '✓' : '';
          tile.appendChild(chk);
        }

        if (isVid) {
          const vp = document.createElement('div');
          vp.className = 'tile-video-pill';
          vp.innerHTML = `▶ Video`;
          tile.appendChild(vp);
        }

        if (photo.keepOriginalOnDevice || photo.isFavorite) {
          const badges = document.createElement('div');
          badges.className = 'tile-badges';
          if (photo.isFavorite) {
            badges.innerHTML += `<span class="tile-badge tile-badge--fav" title="Favorite">♥</span>`;
          }
          if (photo.keepOriginalOnDevice) {
            badges.innerHTML += `<span class="tile-badge tile-badge--protected" title="Protected · Stays full quality on your phone"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" width="13" height="13"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg></span>`;
          }
          tile.appendChild(badges);
        }

        if (isTrashView && typeof photo.daysRemaining === 'number') {
          const tp = document.createElement('div');
          tp.className = 'tile-trash-pill';
          tp.textContent = `${photo.daysRemaining}d left`;
          tile.appendChild(tp);
        }

        tile.addEventListener('click', (e) => {
          if (state.isSelectionMode || e.shiftKey) {
            if (!state.isSelectionMode) {
              state.isSelectionMode = true;
              ($('selectModeLabel') || $('selectModeBtn')).textContent = 'Done';
            }
            if (e.shiftKey && state.lastSelectedIndex >= 0 && state.lastSelectedIndex < state.visibleFlatPhotos.length) {
              const start = Math.min(state.lastSelectedIndex, idx);
              const end = Math.max(state.lastSelectedIndex, idx);
              for (let r = start; r <= end; r++) {
                state.selectedHashes.add(state.visibleFlatPhotos[r].hash.toLowerCase());
              }
              state.lastSelectedIndex = idx;
              updateSelectionBar();
              renderGallery();
            } else {
              state.lastSelectedIndex = idx;
              togglePhotoSelect(photo.hash, tile);
            }
          } else {
            openLightbox(idx);
          }
        });

        tile.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            tile.click();
          }
        });

        grid.appendChild(tile);
        if (!cachedThumbUrl) {
          thumbObserver.observe(tile);
        }
      }

      secEl.appendChild(grid);
      frag.appendChild(secEl);
    }

    container.appendChild(frag);
    cancelStaleThumbFetches();
    renderTimelineScrubber(sections);
    const hasMoreActive = searchActive ? state.serverSearchHasMore : state.hasMore;
    const canPaginateMain = !isTrashView && !isProtectedView && !isFavoriteView && !isAlbumsView && !isMapView && hasMoreActive;
    $('loadMoreWrap').classList.toggle('hidden', !canPaginateMain);
    if (canPaginateMain) {
      $('loadMoreLabel').textContent = searchActive
        ? `Showing ${state.serverSearchResults.length} of ${state.serverSearchTotal} matches — scroll for more`
        : `Showing ${state.photos.length} of ${state.totalPhotos} — scroll for more`;
    }
  }

  // ==================== HIERARCHICAL STICKY-YEAR TIMELINE SCRUBBER ====================
  const SCRUBBER_MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const SCRUBBER_MONTHS_LONG = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
  ];

  let scrubberPillHideTimer = null;
  let scrubberActiveScrollTimer = null;
  let scrubberScrollRaf = null;
  let scrubberMeasureRaf = null;
  let scrubberInitialized = false;
  let scrubberResizeObserver = null;
  let scrubberCachedSections = [];
  let scrubberYearFirstIndex = new Map();
  let scrubberActiveYearStr = '';
  let scrubberLastActiveSecIdx = -1;

  function parseScrubberSectionMeta(secKey, secLabel) {
    const raw = String(secKey || '').trim();
    const m = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(raw);
    if (m) {
      const year = m[1];
      const monthNum = m[2] ? Number(m[2]) : 0;
      const dayNum = m[3] ? Number(m[3]) : 0;
      const monthKey = monthNum >= 1 && monthNum <= 12 ? `${year}-${String(monthNum).padStart(2, '0')}` : '';
      const monthShort = monthNum >= 1 && monthNum <= 12 ? SCRUBBER_MONTHS_SHORT[monthNum - 1] : '';
      const monthLong = monthNum >= 1 && monthNum <= 12 ? SCRUBBER_MONTHS_LONG[monthNum - 1] : '';
      const fullLabel = dayNum
        ? `${monthShort} ${dayNum}, ${year}`
        : monthLong
          ? `${monthLong} ${year}`
          : year;
      const mobileLabel = dayNum
        ? `${year} · ${monthShort} ${dayNum}`
        : monthShort
          ? `${year} · ${monthShort}`
          : year;
      return {
        year,
        monthNum,
        monthKey,
        monthShort,
        dayNum,
        fullLabel,
        mobileLabel,
      };
    }
    const fallback = String(secLabel || 'Undated');
    return {
      year: 'Other',
      monthNum: 0,
      monthKey: '',
      monthShort: '',
      dayNum: 0,
      fullLabel: fallback,
      mobileLabel: fallback,
    };
  }

  function rebuildScrubberOffsetCache() {
    const sectionEls = document.querySelectorAll('#galleryTimeline .timeline-section');
    const next = [];
    for (let i = 0; i < sectionEls.length; i++) {
      const el = sectionEls[i];
      const key = el.dataset.secKey || '';
      const label = el.dataset.secLabel || '';
      const meta = parseScrubberSectionMeta(key, label);
      next.push({
        index: i,
        el,
        top: el.offsetTop,
        key,
        label,
        ...meta,
      });
    }
    scrubberCachedSections = next;
  }

  function scheduleScrubberOffsetCacheRebuild() {
    if (scrubberMeasureRaf) return;
    scrubberMeasureRaf = requestAnimationFrame(() => {
      scrubberMeasureRaf = null;
      rebuildScrubberOffsetCache();
      updateScrubberActiveOnScroll({ markActivity: false });
    });
  }

  function showScrubberPill(label, { sticky = false, clientY = null } = {}) {
    const pill = $('scrubberPill');
    if (!pill || !label) return;
    pill.textContent = label;
    if (typeof clientY === 'number' && Number.isFinite(clientY)) {
      const clampedY = Math.max(88, Math.min(window.innerHeight - 52, clientY));
      pill.style.top = `${Math.round(clampedY)}px`;
    }
    pill.classList.remove('hidden');
    clearTimeout(scrubberPillHideTimer);
    if (!sticky) {
      scrubberPillHideTimer = setTimeout(() => {
        pill.classList.add('hidden');
      }, 900);
    }
  }

  function markScrubberScrollActivity(delayMs = 1200) {
    const aside = $('timelineScrubber');
    if (!aside || aside.classList.contains('hidden')) return;
    aside.classList.add('is-active-scroll');
    clearTimeout(scrubberActiveScrollTimer);
    scrubberActiveScrollTimer = setTimeout(() => {
      aside.classList.remove('is-active-scroll');
    }, delayMs);
  }

  function scrollToTimelineSectionIndex(secIdx, { instant = false, stickyPill = false, clientY = null } = {}) {
    if (scrubberCachedSections.length === 0) rebuildScrubberOffsetCache();
    if (scrubberCachedSections.length === 0) return;
    const clamped = Math.max(0, Math.min(scrubberCachedSections.length - 1, secIdx));
    const entry = scrubberCachedSections[clamped];
    if (!entry) return;
    const timelineEl = $('galleryTimeline');
    const timelineOffset = timelineEl ? timelineEl.offsetTop : 0;
    const targetY = Math.max(0, timelineOffset + entry.top - 118);
    window.scrollTo({ top: targetY, behavior: instant ? 'auto' : 'smooth' });
    applyActiveScrubberState(clamped, { showPill: true, stickyPill, clientY });
  }

  function applyActiveScrubberState(activeSecIdx, { showPill = false, stickyPill = false, clientY = null } = {}) {
    const entry = scrubberCachedSections[activeSecIdx];
    if (!entry) return;
    const rail = $('scrubberRail');
    const activeYearBtn = $('scrubberActiveYear');
    const isMobile = window.matchMedia && window.matchMedia('(max-width: 768px)').matches;

    // 1. Update pinned sticky year badge (desktop: '2026', mobile: '2026 · Dec 3')
    if (activeYearBtn) {
      const badgeText = isMobile ? entry.mobileLabel : entry.year;
      if (activeYearBtn.textContent !== badgeText) {
        activeYearBtn.textContent = badgeText;
      }
      activeYearBtn.dataset.year = entry.year;
      activeYearBtn.classList.remove('hidden');
    }

    if (scrubberLastActiveSecIdx !== activeSecIdx || scrubberActiveYearStr !== entry.year) {
      scrubberLastActiveSecIdx = activeSecIdx;
      scrubberActiveYearStr = entry.year;

      if (rail) {
        // Hide the duplicate inline year header for whichever year is currently pinned at the top
        const yearBtns = rail.querySelectorAll('.scrubber-year-btn');
        for (const yBtn of yearBtns) {
          const isThisYear = yBtn.dataset.year === entry.year;
          yBtn.classList.toggle('is-active', isThisYear);
          yBtn.classList.toggle('is-pinned', state.grouping !== 'year' && isThisYear);
        }

        // Highlight active month group (expands its nested date ticks in day mode)
        let activeMonthEl = null;
        const monthGroups = rail.querySelectorAll('.scrubber-month-group');
        for (const mg of monthGroups) {
          const isThisMonth = Boolean(entry.monthKey && mg.dataset.monthKey === entry.monthKey);
          mg.classList.toggle('is-active', isThisMonth);
          if (isThisMonth) activeMonthEl = mg;
        }

        // Highlight active date tick
        let activeDayEl = null;
        const dayBtns = rail.querySelectorAll('.scrubber-day-btn');
        for (const dBtn of dayBtns) {
          const isThisDay = Number(dBtn.dataset.secIndex) === activeSecIdx;
          dBtn.classList.toggle('is-active', isThisDay);
          if (isThisDay) activeDayEl = dBtn;
        }

        // Auto-scroll the rail gently if active item drifts outside its visible window
        const focusEl = activeDayEl || activeMonthEl || rail.querySelector('.scrubber-year-btn.is-active');
        if (focusEl && rail.scrollHeight > rail.clientHeight + 8) {
          const elTop = focusEl.offsetTop;
          const elBottom = elTop + focusEl.offsetHeight;
          const viewTop = rail.scrollTop;
          const viewBottom = viewTop + rail.clientHeight;
          if (elTop < viewTop + 16 || elBottom > viewBottom - 16) {
            const desiredTop = Math.max(0, elTop - rail.clientHeight / 2 + focusEl.offsetHeight / 2);
            rail.scrollTo({ top: desiredTop, behavior: 'auto' });
          }
        }
      }
    }

    if (showPill && !isMobile) {
      let pillY = clientY;
      if (pillY === null && rail) {
        const activeTarget =
          rail.querySelector('.scrubber-day-btn.is-active') ||
          rail.querySelector('.scrubber-month-group.is-active > .scrubber-month-btn') ||
          rail.querySelector('.scrubber-year-btn.is-active');
        if (activeTarget) {
          const r = activeTarget.getBoundingClientRect();
          pillY = r.top + r.height / 2;
        }
      }
      showScrubberPill(entry.fullLabel, { sticky: stickyPill, clientY: pillY });
    }
  }

  function findActiveSectionIndexAtScrollY(scrollY) {
    const list = scrubberCachedSections;
    if (list.length === 0) return 0;
    const timelineEl = $('galleryTimeline');
    const baseOffset = timelineEl ? timelineEl.offsetTop : 0;
    const probeY = scrollY - baseOffset + 160;
    let lo = 0;
    let hi = list.length - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].top <= probeY) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  }

  function updateScrubberActiveOnScroll({ markActivity = true } = {}) {
    const aside = $('timelineScrubber');
    if (!aside || aside.classList.contains('hidden') || state.activeView !== 'gallery') return;
    if (scrubberCachedSections.length === 0) rebuildScrubberOffsetCache();
    if (scrubberCachedSections.length === 0) return;
    const activeIdx = findActiveSectionIndexAtScrollY(window.scrollY);
    if (markActivity) markScrubberScrollActivity(1200);
    applyActiveScrubberState(activeIdx, { showPill: false });
  }

  function initTimelineScrubber() {
    if (scrubberInitialized) return;
    const aside = $('timelineScrubber');
    const rail = $('scrubberRail');
    const activeYearBtn = $('scrubberActiveYear');
    if (!aside || !rail) return;
    scrubberInitialized = true;

    let dragging = false;
    let dragStartY = 0;
    let dragMoved = false;

    const scrubFromClientY = (clientY, instant) => {
      if (scrubberCachedSections.length === 0) rebuildScrubberOffsetCache();
      if (scrubberCachedSections.length === 0) return;
      const isMobile = window.matchMedia && window.matchMedia('(max-width: 768px)').matches;
      let ratio = 0;
      if (isMobile) {
        const usableTop = 96;
        const usableBottom = Math.max(usableTop + 120, window.innerHeight - 96);
        ratio = Math.max(0, Math.min(1, (clientY - usableTop) / (usableBottom - usableTop)));
      } else {
        const rect = rail.getBoundingClientRect();
        ratio = rect.height > 0 ? Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)) : 0;
      }
      const idx = Math.round(ratio * (scrubberCachedSections.length - 1));
      scrollToTimelineSectionIndex(idx, { instant, stickyPill: dragging, clientY });
    };

    if (activeYearBtn) {
      activeYearBtn.addEventListener('pointerdown', (e) => {
        const isMobile = window.matchMedia && window.matchMedia('(max-width: 768px)').matches;
        if (isMobile) {
          dragging = true;
          dragStartY = e.clientY;
          dragMoved = false;
          aside.classList.add('is-dragging');
          markScrubberScrollActivity(2000);
          if (activeYearBtn.setPointerCapture) {
            try { activeYearBtn.setPointerCapture(e.pointerId); } catch { /* ignore */ }
          }
        }
      });
      activeYearBtn.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        if (Math.abs(e.clientY - dragStartY) > 5) dragMoved = true;
        if (dragMoved) {
          scrubFromClientY(e.clientY, true);
        }
      });
      const endMobileDrag = () => {
        if (!dragging) return;
        dragging = false;
        aside.classList.remove('is-dragging');
        markScrubberScrollActivity(1200);
      };
      activeYearBtn.addEventListener('pointerup', endMobileDrag);
      activeYearBtn.addEventListener('pointercancel', endMobileDrag);
      activeYearBtn.addEventListener('click', () => {
        if (dragMoved) {
          dragMoved = false;
          return;
        }
        const yr = activeYearBtn.dataset.year;
        const firstIdx = yr && scrubberYearFirstIndex.has(yr) ? scrubberYearFirstIndex.get(yr) : 0;
        scrollToTimelineSectionIndex(firstIdx, { instant: false, stickyPill: false });
      });
    }

    rail.addEventListener('pointerdown', (e) => {
      const clickedBtn = e.target && e.target.closest ? e.target.closest('[data-sec-index]') : null;
      dragging = true;
      dragStartY = e.clientY;
      dragMoved = false;
      aside.classList.add('is-dragging');
      if (rail.setPointerCapture) {
        try {
          rail.setPointerCapture(e.pointerId);
        } catch {
          // ignore
        }
      }
      if (clickedBtn) {
        const targetIdx = Number(clickedBtn.dataset.secIndex || 0);
        scrollToTimelineSectionIndex(targetIdx, { instant: false, stickyPill: true, clientY: e.clientY });
      } else {
        scrubFromClientY(e.clientY, false);
      }
    });

    rail.addEventListener('pointermove', (e) => {
      if (!dragging) {
        const hoveredBtn = e.target && e.target.closest ? e.target.closest('[data-sec-index]') : null;
        if (hoveredBtn) {
          const entry = scrubberCachedSections[Number(hoveredBtn.dataset.secIndex || 0)];
          if (entry) showScrubberPill(entry.fullLabel, { sticky: false, clientY: e.clientY });
        }
        return;
      }
      if (Math.abs(e.clientY - dragStartY) > 4) dragMoved = true;
      scrubFromClientY(e.clientY, true);
    });

    const endDrag = () => {
      if (!dragging) return;
      dragging = false;
      aside.classList.remove('is-dragging');
      clearTimeout(scrubberPillHideTimer);
      scrubberPillHideTimer = setTimeout(() => {
        const pill = $('scrubberPill');
        if (pill) pill.classList.add('hidden');
      }, 900);
      markScrubberScrollActivity(1200);
    };
    rail.addEventListener('pointerup', endDrag);
    rail.addEventListener('pointercancel', endDrag);

    window.addEventListener(
      'scroll',
      () => {
        if (dragging || scrubberScrollRaf) return;
        scrubberScrollRaf = requestAnimationFrame(() => {
          scrubberScrollRaf = null;
          updateScrubberActiveOnScroll({ markActivity: true });
        });
      },
      { passive: true }
    );

    window.addEventListener('resize', scheduleScrubberOffsetCacheRebuild, { passive: true });
    if (typeof ResizeObserver === 'function') {
      const timelineEl = $('galleryTimeline');
      if (timelineEl) {
        scrubberResizeObserver = new ResizeObserver(() => scheduleScrubberOffsetCacheRebuild());
        scrubberResizeObserver.observe(timelineEl);
      }
    }
  }

  function renderTimelineScrubber(sections) {
    const aside = $('timelineScrubber');
    const rail = $('scrubberRail');
    const activeYearBtn = $('scrubberActiveYear');
    if (!aside || !rail) return;
    initTimelineScrubber();

    if (!Array.isArray(sections) || sections.length < 2 || state.activeView !== 'gallery') {
      aside.classList.add('hidden');
      rail.innerHTML = '';
      scrubberCachedSections = [];
      scrubberYearFirstIndex.clear();
      scrubberActiveYearStr = '';
      scrubberLastActiveSecIdx = -1;
      if (activeYearBtn) activeYearBtn.classList.add('hidden');
      return;
    }

    rebuildScrubberOffsetCache();
    scrubberYearFirstIndex.clear();
    scrubberActiveYearStr = '';
    scrubberLastActiveSecIdx = -1;

    // Build descending Year -> Month -> Date hierarchy from rendered sections
    const yearGroups = [];
    const yearMap = new Map();

    for (let i = 0; i < scrubberCachedSections.length; i++) {
      const s = scrubberCachedSections[i];
      if (!yearMap.has(s.year)) {
        const yGroup = { year: s.year, firstIndex: i, months: [], monthMap: new Map() };
        yearMap.set(s.year, yGroup);
        yearGroups.push(yGroup);
        scrubberYearFirstIndex.set(s.year, i);
      }
      const yGroup = yearMap.get(s.year);

      if (state.grouping !== 'year' && s.monthKey) {
        if (!yGroup.monthMap.has(s.monthKey)) {
          const mGroup = {
            monthKey: s.monthKey,
            monthShort: s.monthShort,
            firstIndex: i,
            days: [],
          };
          yGroup.monthMap.set(s.monthKey, mGroup);
          yGroup.months.push(mGroup);
        }
        const mGroup = yGroup.monthMap.get(s.monthKey);
        if (state.grouping === 'day' && s.dayNum > 0) {
          mGroup.days.push({ dayNum: s.dayNum, secIndex: i, fullLabel: s.fullLabel });
        }
      }
    }

    rail.innerHTML = '';
    const frag = document.createDocumentFragment();

    for (const yGroup of yearGroups) {
      const yWrap = document.createElement('div');
      yWrap.className = 'scrubber-year-group';
      yWrap.dataset.year = yGroup.year;

      const yBtn = document.createElement('button');
      yBtn.type = 'button';
      yBtn.className = 'scrubber-year-btn';
      yBtn.dataset.year = yGroup.year;
      yBtn.dataset.secIndex = String(yGroup.firstIndex);
      yBtn.title = `Jump to ${yGroup.year}`;
      yBtn.textContent = yGroup.year;
      yWrap.appendChild(yBtn);

      if (state.grouping !== 'year') {
        for (const mGroup of yGroup.months) {
          const mWrap = document.createElement('div');
          mWrap.className = 'scrubber-month-group';
          mWrap.dataset.monthKey = mGroup.monthKey;

          const mBtn = document.createElement('button');
          mBtn.type = 'button';
          mBtn.className = 'scrubber-month-btn';
          mBtn.dataset.secIndex = String(mGroup.firstIndex);
          mBtn.title = `${mGroup.monthShort} ${yGroup.year}`;
          mBtn.textContent = mGroup.monthShort;
          mWrap.appendChild(mBtn);

          if (state.grouping === 'day' && mGroup.days.length > 0) {
            const dWrap = document.createElement('div');
            dWrap.className = 'scrubber-days';
            // Show up to 12 evenly distributed or all days if <= 12 so the active month stays sleek
            const maxDays = 14;
            const daysToRender =
              mGroup.days.length <= maxDays
                ? mGroup.days
                : mGroup.days.filter((_, idx) => idx === 0 || idx === mGroup.days.length - 1 || idx % Math.ceil(mGroup.days.length / maxDays) === 0);
            for (const d of daysToRender) {
              const dBtn = document.createElement('button');
              dBtn.type = 'button';
              dBtn.className = 'scrubber-day-btn';
              dBtn.dataset.secIndex = String(d.secIndex);
              dBtn.title = d.fullLabel;
              dBtn.textContent = String(d.dayNum);
              dWrap.appendChild(dBtn);
            }
            mWrap.appendChild(dWrap);
          }

          yWrap.appendChild(mWrap);
        }
      }

      frag.appendChild(yWrap);
    }

    rail.appendChild(frag);
    aside.classList.remove('hidden');
    updateScrubberActiveOnScroll({ markActivity: false });
  }

  // Infinite scroll sentinel observer
  const loadMoreObserver = new IntersectionObserver(
    (entries) => {
      const hasMoreNow = isServerSearchMode() ? state.serverSearchHasMore : state.hasMore;
      if (entries.some((e) => e.isIntersecting) && hasMoreNow && state.activeView === 'gallery') {
        loadMorePhotos();
      }
    },
    { rootMargin: '300px 0px' }
  );

  // ==================== MULTI-SELECT, TRASH, ZIP & SHARE ====================
  function toggleSelectionMode(force) {
    state.isSelectionMode = typeof force === 'boolean' ? force : !state.isSelectionMode;
    if (!state.isSelectionMode) {
      state.selectedHashes.clear();
      state.lastSelectedIndex = -1;
    }
    ($('selectModeLabel') || $('selectModeBtn')).textContent = state.isSelectionMode ? 'Done' : 'Select Photos';
    updateSelectionBar();
    renderGallery();
  }

  function togglePhotoSelect(hash, tileEl) {
    const norm = hash.toLowerCase();
    if (state.selectedHashes.has(norm)) {
      state.selectedHashes.delete(norm);
    } else {
      state.selectedHashes.add(norm);
    }
    if (tileEl) {
      const selected = state.selectedHashes.has(norm);
      tileEl.classList.toggle('is-selected', selected);
      const chk = tileEl.querySelector('.tile-select-check');
      if (chk) chk.textContent = selected ? '✓' : '';
    }
    updateSelectionBar();
  }

  function getActiveSelectionSource() {
    if (state.filterMedia === 'trash') return state.trashPhotos;
    if (state.filterMedia === 'protected') {
      return state.protectedLoadedOnce
        ? state.protectedPhotos
        : state.photos.filter((p) => Boolean(p.keepOriginalOnDevice));
    }
    if (state.filterMedia === 'favorite') {
      return state.favoriteLoadedOnce
        ? state.favoritePhotos
        : state.photos.filter((p) => Boolean(p.isFavorite));
    }
    if (state.filterMedia === 'albums' && state.activeAlbum) return state.activeAlbumPhotos;
    if (state.filterMedia === 'map' && state.mapData && Array.isArray(state.mapData.photos)) {
      return state.mapData.photos;
    }
    return state.photos;
  }

  function updateSelectionBar() {
    const bar = $('selectionBar');
    if ($('galleryTimeline')) {
      $('galleryTimeline').classList.toggle('is-selecting', Boolean(state.isSelectionMode));
    }
    const showBar = state.isSelectionMode && state.selectedHashes.size > 0;
    bar.classList.toggle('hidden', !showBar);
    if (!showBar) return;
    const isTrash = state.filterMedia === 'trash';
    const isProtectedView = state.filterMedia === 'protected';
    const inCustomAlbum = state.filterMedia === 'albums' && Boolean(state.activeAlbum);
    const source = getActiveSelectionSource();
    const count = state.selectedHashes.size;
    let totalBytes = 0;
    let protectedSelectedCount = 0;
    let unprotectedSelectedCount = 0;
    for (const p of source) {
      if (state.selectedHashes.has(p.hash.toLowerCase())) {
        totalBytes += Number(p.size) || 0;
        if (p.keepOriginalOnDevice) protectedSelectedCount += 1;
        else unprotectedSelectedCount += 1;
      }
    }
    $('selectionCountText').textContent = `${count} selected`;
    $('selectionSizeText').textContent =
      protectedSelectedCount > 0 && !isTrash
        ? `${formatBytes(totalBytes)} · ${protectedSelectedCount} protected · Shift+Click for range`
        : `${formatBytes(totalBytes)} · Shift+Click for range`;

    const allowReproxyBtn = $('allowReproxySelectedBtn');
    const protectBtn = $('protectSelectedBtn');
    const showAllowReproxy = !isTrash && (protectedSelectedCount > 0 || isProtectedView);
    const showProtect = !isTrash && protectedSelectedCount === 0 && unprotectedSelectedCount > 0 && !isProtectedView;

    if (allowReproxyBtn) {
      allowReproxyBtn.classList.toggle('hidden', !showAllowReproxy);
      allowReproxyBtn.disabled = state.isMutatingProtection || protectedSelectedCount === 0;
      if (!state.isMutatingProtection) {
        allowReproxyBtn.textContent =
          protectedSelectedCount > 0 && protectedSelectedCount < count
            ? `Allow Shrinking (${protectedSelectedCount})`
            : 'Allow Shrinking';
      }
    }
    if (protectBtn) {
      protectBtn.classList.toggle('hidden', !showProtect);
      protectBtn.disabled = state.isMutatingProtection || unprotectedSelectedCount === 0;
      if (!state.isMutatingProtection) {
        protectBtn.textContent = 'Protect';
      }
    }

    $('deleteSelectedBtn').disabled = count === 0;
    $('deleteSelectedBtn').textContent = isTrash ? 'Delete Forever' : 'Trash';
    $('downloadZipBtn').classList.toggle('hidden', isTrash);
    $('downloadZipBtn').disabled = count === 0;
    $('addToAlbumSelectedBtn').classList.toggle('hidden', isTrash);
    $('addToAlbumSelectedBtn').disabled = count === 0;
    $('removeFromAlbumSelectedBtn').classList.toggle('hidden', !inCustomAlbum);
    $('removeFromAlbumSelectedBtn').disabled = count === 0;
    $('shareSelectedBtn').classList.toggle('hidden', isTrash);
    $('shareSelectedBtn').disabled = count === 0;
    $('restoreSelectedBtn').classList.toggle('hidden', !isTrash);
    $('restoreSelectedBtn').disabled = count === 0;
  }

  function applyProtectedDeltaLocally(appliedHashes, updatedPhotosList, keepOriginal, serverCounts = null) {
    const flag = Boolean(keepOriginal);
    const targetSet = new Set(appliedHashes);
    const updatedMap = new Map(
      (updatedPhotosList || []).map((p) => [String(p.hash || '').toLowerCase(), p])
    );

    let delta = 0;
    for (const list of [state.photos, state.favoritePhotos, state.activeAlbumPhotos]) {
      for (const p of list) {
        const k = String(p.hash || '').toLowerCase();
        if (!targetSet.has(k)) continue;
        const prev = Boolean(p.keepOriginalOnDevice);
        const srv = updatedMap.get(k);
        p.keepOriginalOnDevice = srv ? Boolean(srv.keepOriginalOnDevice) : flag;
        if (list === state.photos && prev !== p.keepOriginalOnDevice) {
          delta += p.keepOriginalOnDevice ? 1 : -1;
        }
      }
    }

    if (flag) {
      const existingProtected = new Set(state.protectedPhotos.map((p) => String(p.hash || '').toLowerCase()));
      for (const h of appliedHashes) {
        if (existingProtected.has(h)) continue;
        const item =
          updatedMap.get(h) ||
          state.photos.find((p) => String(p.hash || '').toLowerCase() === h) ||
          state.favoritePhotos.find((p) => String(p.hash || '').toLowerCase() === h);
        if (item) {
          state.protectedPhotos.unshift({ ...item, keepOriginalOnDevice: true });
          existingProtected.add(h);
        }
      }
    } else {
      const beforeLen = state.protectedPhotos.length;
      state.protectedPhotos = state.protectedPhotos.filter(
        (p) => !targetSet.has(String(p.hash || '').toLowerCase())
      );
      if (state.protectedLoadedOnce) {
        delta = state.protectedPhotos.length - beforeLen;
      }
      for (const h of appliedHashes) {
        state.selectedHashes.delete(h);
      }
    }

    if (serverCounts && typeof serverCounts.protectedCount === 'number') {
      applyServerCategoryCounts(serverCounts);
    } else if (state.protectedLoadedOnce) {
      state.protectedCount = state.protectedPhotos.length;
    } else {
      state.protectedCount = Math.max(
        0,
        state.protectedCount + (delta !== 0 ? delta : flag ? appliedHashes.length : -appliedHashes.length)
      );
    }
    state.photosEtag = null;
    updateProtectedBadge();
  }

  async function batchSetProtectOriginals(rawHashes, keepOriginal) {
    if (state.isMutatingProtection) return;
    const cleaned = Array.from(
      new Set((rawHashes || []).map((h) => String(h || '').trim().toLowerCase()).filter(Boolean))
    );
    if (cleaned.length === 0) return;

    const flag = Boolean(keepOriginal);
    const total = cleaned.length;
    const verb = flag ? 'Protecting' : 'Updating space saving for';
    const allowBtn = $('allowReproxySelectedBtn');
    const protectBtn = $('protectSelectedBtn');
    const unlockAllBtn = $('allowReproxyAllProtectedBtn');

    state.isMutatingProtection = true;
    // Invalidate any stale in-flight loadProtectedPhotos so it cannot overwrite our live progress
    state.protectedLoadSeq += 1;

    const setLiveProgressUI = (done) => {
      const msg = `${verb} (${done}/${total})…`;
      updateProtectedBannerUI(msg);
      if (allowBtn) {
        allowBtn.disabled = true;
        if (!flag) allowBtn.textContent = `Unlocking ${done}/${total}…`;
      }
      if (protectBtn) {
        protectBtn.disabled = true;
        if (flag) protectBtn.textContent = `Protecting ${done}/${total}…`;
      }
      if (unlockAllBtn) {
        unlockAllBtn.disabled = true;
        if (!flag) unlockAllBtn.textContent = `Unlocking ${done}/${total}…`;
      }
    };

    setLiveProgressUI(0);
    let completedCount = 0;
    let lastServerCounts = null;
    let failureError = null;

    try {
      const chunkSize = total > 60 ? 50 : 200;
      for (let i = 0; i < total; i += chunkSize) {
        const chunk = cleaned.slice(i, i + chunkSize);
        const res = await apiFetch('/api/photos/protect-original', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ hashes: chunk, keepOriginalOnDevice: flag }),
        });

        if (res.status === 404) {
          // Graceful fallback for older servers: update item-by-item and stream live UI progress!
          for (const h of chunk) {
            const singleRes = await apiFetch(`/api/photo/${encodeURIComponent(h)}/protect-original`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ keepOriginalOnDevice: flag }),
            });
            const singleData = await singleRes.json().catch(() => ({}));
            if (!singleRes.ok) {
              throw new Error(singleData.error || `Could not update protection (HTTP ${singleRes.status})`);
            }
            if (typeof singleData.protectedCount === 'number') {
              lastServerCounts = singleData;
            }
            completedCount += 1;
            applyProtectedDeltaLocally(
              [h],
              singleData.photo ? [singleData.photo] : [],
              flag,
              lastServerCounts
            );
            setLiveProgressUI(completedCount);
            if (completedCount % 3 === 0 || completedCount === total) {
              renderGallery();
            }
          }
          continue;
        }

        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Could not update protection');
        if (typeof data.protectedCount === 'number') {
          lastServerCounts = data;
        }
        const chunkPhotos = Array.isArray(data.photos) ? data.photos : [];
        completedCount += chunk.length;
        applyProtectedDeltaLocally(chunk, chunkPhotos, flag, lastServerCounts);
        setLiveProgressUI(completedCount);
        renderGallery();
      }
    } catch (err) {
      failureError = err;
    } finally {
      state.isMutatingProtection = false;
      updateProtectedBannerUI();
      toggleSelectionMode(false);
    }

    // Re-sync authoritative server state for Protected view so the page matches phone clients 100%
    if (state.filterMedia === 'protected') {
      loadProtectedPhotos({ silent: true });
    }

    if (failureError) {
      showToast(
        completedCount > 0
          ? `Updated ${completedCount}/${total}, then failed: ${failureError.message}`
          : failureError.message || 'Could not update protection',
        'rose'
      );
    } else {
      showToast(
        flag
          ? `Protected ${completedCount} original(s) from auto re-compression.`
          : `Updated ${completedCount} photo(s) — your phone can now shrink them to save space.`,
        'mint'
      );
    }
  }

  function openConfirmModal(title, text, onConfirm, okLabel = 'Confirm', options = {}) {
    $('confirmTitle').textContent = title;
    $('confirmText').textContent = text;
    $('confirmOkBtn').textContent = okLabel;
    state.confirmCallback = onConfirm;
    const secBtn = $('confirmSecondaryBtn');
    if (secBtn) {
      if (options && options.secondaryLabel && typeof options.onSecondary === 'function') {
        secBtn.textContent = options.secondaryLabel;
        secBtn.classList.remove('hidden');
        state.confirmSecondaryCallback = options.onSecondary;
      } else {
        secBtn.classList.add('hidden');
        state.confirmSecondaryCallback = null;
      }
    }
    $('confirmModal').classList.remove('hidden');
  }

  function closeConfirmModal() {
    $('confirmModal').classList.add('hidden');
    state.confirmCallback = null;
    state.confirmSecondaryCallback = null;
    const secBtn = $('confirmSecondaryBtn');
    if (secBtn) secBtn.classList.add('hidden');
  }

  async function downloadTrashedOriginals(items) {
    const list = (items || []).filter((p) => p && p.hash);
    if (list.length === 0) return false;
    try {
      showToast(`Downloading ${list.length} full-resolution original${list.length === 1 ? '' : 's'}…`, 'mint');
      if (list.length === 1) {
        const p = list[0];
        const res = await apiFetch(`/api/photo/${encodeURIComponent(p.hash)}?download=1`);
        if (!res.ok) throw new Error(`Download failed (HTTP ${res.status})`);
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = parseDispositionFilename(res.headers.get('Content-Disposition')) || p.originalName || `${p.hash}.bin`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10000);
      } else {
        const res = await apiFetch('/api/photos/download-zip', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ hashes: list.map((p) => p.hash) }),
        });
        if (!res.ok) throw new Error(`ZIP download failed (HTTP ${res.status})`);
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `photohub-trash-originals-${new Date().toISOString().slice(0, 10)}.zip`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 15000);
      }
      showToast('Originals downloaded. You can now safely empty Trash.', 'mint');
      return true;
    } catch (err) {
      showToast(err.message || 'Could not download originals — Trash was NOT emptied.', 'rose');
      return false;
    }
  }

  async function movePhotosToTrash(hashes, { silentToast = false } = {}) {
    if (!hashes || hashes.length === 0) return;
    try {
      const res = await apiFetch('/api/photos/trash', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hashes }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Move to Trash failed');
      const moved = new Set((data.trashed || []).map((h) => String(h).toLowerCase()));
      let removedProtected = 0;
      let removedFavorites = 0;
      for (const p of state.photos) {
        if (moved.has(p.hash.toLowerCase())) {
          if (p.keepOriginalOnDevice) removedProtected += 1;
          if (p.isFavorite) removedFavorites += 1;
        }
      }
      state.photos = state.photos.filter((p) => !moved.has(p.hash.toLowerCase()));
      const prevProtectedLen = state.protectedPhotos.length;
      state.protectedPhotos = state.protectedPhotos.filter((p) => !moved.has(p.hash.toLowerCase()));
      const prevFavLen = state.favoritePhotos.length;
      state.favoritePhotos = state.favoritePhotos.filter((p) => !moved.has(p.hash.toLowerCase()));
      state.activeAlbumPhotos = state.activeAlbumPhotos.filter((p) => !moved.has(p.hash.toLowerCase()));
      if (typeof data.protectedCount === 'number') {
        applyServerCategoryCounts(data);
      } else {
        if (state.protectedLoadedOnce) {
          state.protectedCount = state.protectedPhotos.length;
        } else {
          const protDelta = Math.max(removedProtected, prevProtectedLen - state.protectedPhotos.length);
          state.protectedCount = Math.max(0, state.protectedCount - protDelta);
        }
        if (state.favoriteLoadedOnce) {
          state.favoriteCount = state.favoritePhotos.length;
        } else {
          const favDelta = Math.max(removedFavorites, prevFavLen - state.favoritePhotos.length);
          state.favoriteCount = Math.max(0, state.favoriteCount - favDelta);
        }
        state.trashCount += moved.size;
      }
      state.totalPhotos = Math.max(0, state.totalPhotos - moved.size);
      state.photosEtag = null;
      for (const h of moved) state.selectedHashes.delete(h);
      updateTrashBadge();
      updateProtectedBadge();
      updateFavoriteBadge();
      updateProtectedBannerUI();
      if (!silentToast) {
        showToast(`Moved ${moved.size} item(s) to Trash (kept 30 days)`, 'amber');
      }
      toggleSelectionMode(false);
    } catch (err) {
      showToast(err.message || 'Could not move to Trash', 'rose');
    }
  }

  async function restorePhotosFromTrash(hashes) {
    if (!hashes || hashes.length === 0) return;
    try {
      const res = await apiFetch('/api/photos/trash/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hashes }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Restore failed');
      const restored = new Set((data.restored || []).map((h) => String(h).toLowerCase()));
      state.trashPhotos = state.trashPhotos.filter((p) => !restored.has(p.hash.toLowerCase()));
      state.trashCount = state.trashPhotos.length;
      applyServerCategoryCounts(data);
      state.photosEtag = null;
      state.protectedLoadedOnce = false;
      state.favoriteLoadedOnce = false;
      for (const h of restored) state.selectedHashes.delete(h);
      updateTrashBadge();
      updateProtectedBadge();
      updateFavoriteBadge();
      showToast(`Restored ${restored.size} item(s) to library`, 'mint');
      toggleSelectionMode(false);
      loadGallery(false);
    } catch (err) {
      showToast(err.message || 'Restore failed', 'rose');
    }
  }

  async function emptyTrashOnServer(hashes = null) {
    try {
      const res = await apiFetch('/api/photos/trash/empty', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(hashes && hashes.length ? { hashes } : {}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Empty Trash failed');
      const removed = new Set((data.deleted || []).map((h) => String(h).toLowerCase()));
      state.trashPhotos = hashes && hashes.length
        ? state.trashPhotos.filter((p) => !removed.has(p.hash.toLowerCase()))
        : [];
      state.trashCount = state.trashPhotos.length;
      for (const h of removed) state.selectedHashes.delete(h);
      if (data.storage && state.whoami) {
        state.whoami.storage = { ...(state.whoami.storage || {}), ...data.storage };
        updateStorageBanner(state.whoami.storage);
      }
      updateTrashBadge();
      showToast(`Permanently deleted ${removed.size} item(s) · Freed ${formatBytes(data.freedBytes || 0)}`, 'mint');
      toggleSelectionMode(false);
    } catch (err) {
      showToast(err.message || 'Could not empty Trash', 'rose');
    }
  }

  async function downloadSelectedAsZip(hashes) {
    if (!hashes || hashes.length === 0) return;
    showToast(`Preparing ZIP for ${hashes.length} item(s)…`, 'orange');
    try {
      const res = await apiFetch('/api/photos/download-zip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hashes }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = `PhotoHub-${new Date().toISOString().slice(0, 10)}.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 8000);
      showToast(`Downloaded ZIP (${formatBytes(blob.size)})`, 'mint');
    } catch (err) {
      showToast(`ZIP download failed: ${err.message}`, 'rose');
    }
  }

  function openShareModal(hashes, defaultTitle = '', albumId = null) {
    state.shareTargetHashes = Array.from(hashes || []);
    state.shareAlbumId = albumId || null;
    if (state.shareTargetHashes.length === 0) return;
    $('shareModalTitle').textContent =
      state.shareTargetHashes.length === 1
        ? 'Share Photo Link'
        : `Share ${state.shareTargetHashes.length} Photos`;
    $('shareTitleInput').value = defaultTitle || '';
    $('sharePasscodeInput').value = '';
    $('shareExpirySelect').value = '0';
    $('shareAllowDownloadCheck').checked = true;
    $('shareMaxViewsInput').value = '';
    $('shareResultBox').classList.add('hidden');
    $('shareUrlOutput').value = '';
    $('shareGenerateBtn').disabled = false;
    $('shareGenerateBtn').textContent = 'Create Link';
    $('shareModal').classList.remove('hidden');
  }

  function closeShareModal() {
    $('shareModal').classList.add('hidden');
  }

  async function handleCreateShareLink(e) {
    e.preventDefault();
    if (!state.shareTargetHashes.length) return;
    const btn = $('shareGenerateBtn');
    btn.disabled = true;
    btn.textContent = 'Creating…';
    try {
      const maxViewsVal = Number($('shareMaxViewsInput').value);
      const res = await apiFetch('/api/shares', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hashes: state.shareTargetHashes,
          title: $('shareTitleInput').value.trim(),
          expiresInHours: Number($('shareExpirySelect').value) > 0 ? Number($('shareExpirySelect').value) : null,
          passcode: $('sharePasscodeInput').value.trim(),
          allowDownload: Boolean($('shareAllowDownloadCheck').checked),
          maxViews: Number.isFinite(maxViewsVal) && maxViewsVal > 0 ? Math.round(maxViewsVal) : null,
          albumId: state.shareAlbumId || null,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success || !data.share) {
        throw new Error(data.error || 'Could not create share link.');
      }
      const shareUrl = data.share.sharePath
        ? `${window.location.origin}${data.share.sharePath}`
        : data.share.shareUrl;
      $('shareUrlOutput').value = shareUrl;
      $('shareResultBox').classList.remove('hidden');
      showToast('Share link ready!', 'mint');
    } catch (err) {
      showToast(err.message || 'Share link creation failed', 'rose');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Create Another Link';
    }
  }

  // ==================== MANAGE SHARE LINKS ====================
  async function openManageSharesModal() {
    $('manageSharesModal').classList.remove('hidden');
    const list = $('manageSharesList');
    list.innerHTML = '<div class="muted-text" style="padding:14px;text-align:center;">Loading active links…</div>';
    try {
      const res = await apiFetch('/api/shares');
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not load share links');
      state.activeShares = Array.isArray(data.shares) ? data.shares : [];
      renderManageSharesList();
    } catch (err) {
      renderErrorBanner(list, (err && err.message) || 'Failed to load links');
    }
  }

  function closeManageSharesModal() {
    $('manageSharesModal').classList.add('hidden');
  }

  function renderManageSharesList() {
    const list = $('manageSharesList');
    list.innerHTML = '';
    if (!state.activeShares.length) {
      list.innerHTML = '<div class="muted-text" style="padding:18px;text-align:center;">No active share links right now.</div>';
      return;
    }
    for (const s of state.activeShares) {
      const url = s.sharePath ? `${window.location.origin}${s.sharePath}` : s.shareUrl;
      const row = document.createElement('div');
      row.className = 'manage-row';
      const info = document.createElement('div');
      info.className = 'manage-row-info';
      const expStr = s.expiresAt ? `Exp ${new Date(s.expiresAt).toLocaleDateString()}` : 'Never expires';
      const viewsStr = s.maxViews ? `${s.viewCount || 0}/${s.maxViews} views` : `${s.viewCount || 0} views`;
      const flags = [
        `${s.itemCount} item(s)`,
        viewsStr,
        s.hasPasscode ? '🔒 Passcode' : null,
        s.allowDownload === false ? '👁 View Only' : '↓ Downloads OK',
        expStr,
      ].filter(Boolean).join(' · ');
      const titleEl = document.createElement('strong');
      titleEl.textContent = s.title || 'Shared Photos';
      const metaEl = document.createElement('span');
      metaEl.textContent = flags;
      info.appendChild(titleEl);
      info.appendChild(metaEl);

      const actions = document.createElement('div');
      actions.className = 'manage-row-actions';

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn-soft btn-xs';
      copyBtn.textContent = 'Copy';
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(url);
          showToast('Share link copied!', 'mint');
        } catch {
          showToast(url, 'orange');
        }
      });

      const toggleDlBtn = document.createElement('button');
      toggleDlBtn.type = 'button';
      toggleDlBtn.className = 'btn-soft btn-xs';
      toggleDlBtn.textContent = s.allowDownload === false ? 'Enable DL' : 'View-Only';
      toggleDlBtn.addEventListener('click', async () => {
        try {
          const res = await apiFetch(`/api/shares/${encodeURIComponent(s.token)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ allowDownload: s.allowDownload === false }),
          });
          if (!res.ok) throw new Error('Update failed');
          s.allowDownload = s.allowDownload === false;
          renderManageSharesList();
          showToast(s.allowDownload ? 'Downloads enabled' : 'Switched to View-Only', 'mint');
        } catch (err) {
          showToast(err.message || 'Could not update share', 'rose');
        }
      });

      const revBtn = document.createElement('button');
      revBtn.type = 'button';
      revBtn.className = 'btn-danger btn-xs';
      revBtn.textContent = 'Stop Sharing';
      revBtn.addEventListener('click', async () => {
        try {
          const res = await apiFetch(`/api/shares/${encodeURIComponent(s.token)}`, { method: 'DELETE' });
          if (!res.ok) throw new Error('Could not stop sharing');
          state.activeShares = state.activeShares.filter((x) => x.token !== s.token);
          renderManageSharesList();
          showToast('Share link turned off', 'amber');
        } catch (err) {
          showToast(err.message || 'Could not turn off link', 'rose');
        }
      });

      actions.append(copyBtn, toggleDlBtn, revBtn);
      row.append(info, actions);
      list.appendChild(row);
    }
  }

  // ==================== PREVIEW IMAGE HELPER ====================
  function attachPreviewToImg(imgEl, hash) {
    if (!imgEl || !hash) return;
    imgEl.decoding = 'async';
    if (thumbUrlCache.has(hash)) {
      imgEl.src = thumbUrlCache.get(hash);
      return;
    }
    fetchThumbUrl(hash, { abortable: false })
      .then((url) => {
        if (url && imgEl.isConnected) imgEl.src = url;
      })
      .catch(() => {});
  }

  // ==================== CUSTOM ALBUMS (TRIPS, EVENTS, FAMILY & CUSTOM CATEGORIES) ====================
  const ALBUM_PRESET_CATEGORIES = new Set(['trip', 'event', 'family']);
  const ALBUM_CAT_LABELS = {
    trip: '✈️ Trip',
    event: '🎉 Event',
    family: '👨‍👩‍👧 Family',
    custom: '📁 Album',
  };

  function formatAlbumCategory(rawCategory) {
    const clean = String(rawCategory || '').trim();
    if (!clean) return ALBUM_CAT_LABELS.custom;
    const lower = clean.toLowerCase();
    if (ALBUM_CAT_LABELS[lower]) return ALBUM_CAT_LABELS[lower];
    return `🏷️ ${clean}`;
  }

  function renderAlbumCategoryPills() {
    const container = $('albumCategoryPills');
    if (!container) return;

    const pills = [
      { key: 'all', label: 'All Albums' },
      { key: 'trip', label: '✈️ Trips' },
      { key: 'event', label: '🎉 Events' },
      { key: 'family', label: '👨‍👩‍👧 Family' },
    ];

    // Dynamically include any user-defined custom categories present on albums (never showing literal "Custom")
    const seenCustom = new Set();
    for (const alb of state.albums || []) {
      const cat = String(alb.category || '').trim();
      const lower = cat.toLowerCase();
      if (!cat || lower === 'custom' || ALBUM_PRESET_CATEGORIES.has(lower) || seenCustom.has(lower)) {
        continue;
      }
      seenCustom.add(lower);
      pills.push({ key: lower, label: `🏷️ ${cat}` });
    }

    const activeKey = String(state.albumCategoryFilter || 'all').toLowerCase();
    if (!pills.some((p) => p.key === activeKey)) {
      state.albumCategoryFilter = 'all';
    }

    container.innerHTML = '';
    for (const p of pills) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `f-pill${state.albumCategoryFilter === p.key ? ' is-active' : ''}`;
      btn.dataset.albCat = p.key;
      btn.textContent = p.label;
      btn.addEventListener('click', () => {
        state.albumCategoryFilter = p.key;
        renderAlbumsGrid();
      });
      container.appendChild(btn);
    }
  }

  function syncAlbumCustomCategoryField({ focus = false } = {}) {
    const sel = $('albumCategorySelect');
    const field = $('albumCustomCategoryField');
    const input = $('albumCustomCategoryInput');
    if (!sel || !field || !input) return;
    const isCustom = sel.value === 'custom';
    field.classList.toggle('hidden', !isCustom);
    input.required = isCustom;
    if (isCustom && focus) {
      requestAnimationFrame(() => input.focus());
    }
  }

  async function loadAlbums() {
    if (!state.session) return;
    try {
      const res = await apiFetch('/api/albums');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      state.albums = Array.isArray(data.albums) ? data.albums : [];
      renderAlbumsGrid();
    } catch (err) {
      showToast(err.message || 'Could not load albums', 'rose');
    }
  }

  function renderAlbumsGrid() {
    renderAlbumCategoryPills();
    const grid = $('albumsGrid');
    if (!grid) return;
    grid.innerHTML = '';
    const activeFilter = String(state.albumCategoryFilter || 'all').toLowerCase();
    const list = state.albums.filter(
      (a) => activeFilter === 'all' || String(a.category || '').trim().toLowerCase() === activeFilter
    );
    if (list.length === 0) {
      grid.innerHTML =
        '<div class="empty-state" style="grid-column:1/-1;padding:36px 12px;"><h3>No Albums Yet</h3><p>Create Trips, Events, Family, or your own custom category albums to organize and share collections.</p></div>';
      return;
    }

    for (const alb of list) {
      const card = document.createElement('div');
      card.className = 'album-card';

      const cov = document.createElement('div');
      cov.className = 'album-cover';
      if (alb.coverHash) {
        const img = document.createElement('img');
        img.alt = alb.name;
        cov.appendChild(img);
        attachPreviewToImg(img, alb.coverHash);
      } else {
        cov.innerHTML = '<span class="album-cover-placeholder">📸</span>';
      }
      const badge = document.createElement('span');
      badge.className = 'album-cat-badge';
      badge.textContent = formatAlbumCategory(alb.category);
      cov.appendChild(badge);

      const body = document.createElement('div');
      body.className = 'album-card-body';
      const h4 = document.createElement('h4');
      h4.textContent = alb.name;
      const span = document.createElement('span');
      span.textContent = `${alb.itemCount || 0} item(s)${alb.dateRange ? ' · ' + alb.dateRange : ''}`;
      body.append(h4, span);

      card.append(cov, body);
      card.addEventListener('click', () => openAlbumDetail(alb.id));
      grid.appendChild(card);
    }
  }

  async function openAlbumDetail(albumId) {
    try {
      const res = await apiFetch(`/api/albums/${encodeURIComponent(albumId)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.album) throw new Error(data.error || 'Album not found');
      state.activeAlbum = data.album;
      state.activeAlbumPhotos = Array.isArray(data.photos) ? data.photos : [];
      $('activeAlbumTitle').textContent = `${formatAlbumCategory(data.album.category)} · ${data.album.name}`;
      $('activeAlbumMeta').textContent = [
        `${state.activeAlbumPhotos.length} item(s)`,
        data.album.dateRange || null,
        data.album.description || null,
      ].filter(Boolean).join(' · ');
      renderGallery();
    } catch (err) {
      showToast(err.message || 'Could not open album', 'rose');
    }
  }

  function closeAlbumDetail() {
    state.activeAlbum = null;
    state.activeAlbumPhotos = [];
    toggleSelectionMode(false);
    renderGallery();
  }

  function openAlbumModal(editAlbum = null, initialHashes = []) {
    state.editingAlbumId = editAlbum ? editAlbum.id : null;
    state.albumPickerHashes = Array.isArray(initialHashes) ? initialHashes : [];
    $('albumModalTitle').textContent = editAlbum ? 'Edit Album' : 'New Album';
    $('albumNameInput').value = editAlbum ? editAlbum.name : '';

    const rawCat = editAlbum ? String(editAlbum.category || '').trim() : 'trip';
    const lowerCat = rawCat.toLowerCase();
    if (ALBUM_PRESET_CATEGORIES.has(lowerCat)) {
      $('albumCategorySelect').value = lowerCat;
      $('albumCustomCategoryInput').value = '';
    } else {
      $('albumCategorySelect').value = 'custom';
      $('albumCustomCategoryInput').value = lowerCat && lowerCat !== 'custom' ? rawCat : '';
    }
    syncAlbumCustomCategoryField({ focus: false });

    $('albumDescInput').value = editAlbum ? editAlbum.description || '' : '';
    $('albumModal').classList.remove('hidden');
  }

  function closeAlbumModal() {
    $('albumModal').classList.add('hidden');
    state.editingAlbumId = null;
  }

  async function handleSaveAlbum(e) {
    e.preventDefault();
    const name = $('albumNameInput').value.trim();
    if (!name) return;
    const selectedCategory = $('albumCategorySelect').value;
    let category = selectedCategory;
    if (selectedCategory === 'custom') {
      const customCategory = $('albumCustomCategoryInput').value.trim();
      if (!customCategory) {
        showToast('Please enter a custom category name.', 'amber');
        $('albumCustomCategoryInput').focus();
        return;
      }
      category = customCategory;
    }
    const description = $('albumDescInput').value.trim();
    try {
      if (state.editingAlbumId) {
        const res = await apiFetch(`/api/albums/${encodeURIComponent(state.editingAlbumId)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, category, description }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Could not update album');
        showToast('Album updated!', 'mint');
        closeAlbumModal();
        await loadAlbums();
        if (state.activeAlbum && state.activeAlbum.id === data.album.id) {
          await openAlbumDetail(data.album.id);
        }
      } else {
        const res = await apiFetch('/api/albums', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, category, description, hashes: state.albumPickerHashes }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Could not create album');
        showToast(
          state.albumPickerHashes.length
            ? `Created "${name}" with ${state.albumPickerHashes.length} item(s)!`
            : `Created album "${name}"!`,
          'mint'
        );
        state.albumPickerHashes = [];
        closeAlbumModal();
        await loadAlbums();
        if (state.isSelectionMode) toggleSelectionMode(false);
      }
    } catch (err) {
      showToast(err.message || 'Album save failed', 'rose');
    }
  }

  async function openAlbumPickerModal(hashes) {
    state.albumPickerHashes = Array.from(hashes || []);
    if (state.albumPickerHashes.length === 0) return;
    $('albumPickerSub').textContent = `Add ${state.albumPickerHashes.length} selected item(s) to an album:`;
    $('albumPickerModal').classList.remove('hidden');
    const list = $('albumPickerList');
    list.innerHTML = '<div class="muted-text" style="padding:12px;text-align:center;">Loading albums…</div>';
    await loadAlbums();
    list.innerHTML = '';
    if (state.albums.length === 0) {
      list.innerHTML = '<div class="muted-text" style="padding:12px;text-align:center;">No albums yet — create your first one below!</div>';
      return;
    }
    for (const alb of state.albums) {
      const row = document.createElement('div');
      row.className = 'manage-row';
      const info = document.createElement('div');
      info.className = 'manage-row-info';
      const title = document.createElement('strong');
      title.textContent = `${formatAlbumCategory(alb.category)} · ${alb.name}`;
      const sub = document.createElement('span');
      sub.textContent = `${alb.itemCount || 0} item(s)`;
      info.append(title, sub);

      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'btn-soft btn-xs';
      addBtn.textContent = 'Add Here';
      addBtn.addEventListener('click', async () => {
        try {
          const res = await apiFetch(`/api/albums/${encodeURIComponent(alb.id)}/photos`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ hashes: state.albumPickerHashes }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || 'Could not add photos');
          showToast(`Added ${data.addedCount || 0} photo(s) to "${alb.name}"`, 'mint');
          closeAlbumPickerModal();
          await loadAlbums();
          if (state.isSelectionMode) toggleSelectionMode(false);
        } catch (err) {
          showToast(err.message || 'Add failed', 'rose');
        }
      });
      row.append(info, addBtn);
      list.appendChild(row);
    }
  }

  function closeAlbumPickerModal() {
    $('albumPickerModal').classList.add('hidden');
  }

  async function removeSelectedFromActiveAlbum(hashes) {
    if (!state.activeAlbum || !hashes.length) return;
    try {
      const res = await apiFetch(`/api/albums/${encodeURIComponent(state.activeAlbum.id)}/photos/remove`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hashes }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not remove from album');
      showToast(`Removed ${data.removedCount || 0} item(s) from album`, 'amber');
      toggleSelectionMode(false);
      await openAlbumDetail(state.activeAlbum.id);
    } catch (err) {
      showToast(err.message || 'Remove failed', 'rose');
    }
  }

  // ==================== PHOTO MAP & LOCATION SEARCH (OPENFREEMAP + LEAFLET FALLBACK + OPTIONAL GOOGLE MAPS) ====================
  const OPENFREEMAP_STYLES = {
    street: 'https://tiles.openfreemap.org/styles/liberty',
    bright: 'https://tiles.openfreemap.org/styles/bright',
    positron: 'https://tiles.openfreemap.org/styles/positron',
  };

  function buildOpenFreeMapSatelliteStyle() {
    return {
      version: 8,
      sources: {
        esriImagery: {
          type: 'raster',
          tiles: [
            'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
          ],
          tileSize: 256,
          maxzoom: 19,
          attribution: 'Imagery © Esri',
        },
        esriLabels: {
          type: 'raster',
          tiles: [
            'https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
          ],
          tileSize: 256,
          maxzoom: 19,
        },
      },
      layers: [
        { id: 'esri-imagery', type: 'raster', source: 'esriImagery' },
        { id: 'esri-labels', type: 'raster', source: 'esriLabels', paint: { 'raster-opacity': 0.9 } },
      ],
    };
  }

  function resolveOpenFreeMapStyleSpec() {
    if (state.mapStyle === 'satellite') {
      return buildOpenFreeMapSatelliteStyle();
    }
    const serverStyles = state.mapData?.mapConfig?.openFreeMapStyles || {};
    if (state.mapStyle === 'bright') {
      return serverStyles.bright || OPENFREEMAP_STYLES.bright;
    }
    if (state.mapStyle === 'positron') {
      return serverStyles.positron || OPENFREEMAP_STYLES.positron;
    }
    return serverStyles.street || OPENFREEMAP_STYLES.street;
  }

  const mapRuntime = {
    mapLibreLoadPromise: null,
    openFreeMap: null,
    openFreeMarkers: [],
    openFreeStyleKey: null,
    leafletLoadPromise: null,
    leafletMap: null,
    leafletBaseLayer: null,
    leafletMarkersLayer: null,
    googleLoadPromise: null,
    googleLoadedKey: null,
    googleMap: null,
    googleOverlays: [],
  };

  function getGoogleMapsLink(lat, lng) {
    return `https://www.google.com/maps?q=${encodeURIComponent(`${Number(lat).toFixed(6)},${Number(lng).toFixed(6)}`)}`;
  }

  function getOpenStreetMapLink(lat, lng) {
    const la = Number(lat).toFixed(6);
    const ln = Number(lng).toFixed(6);
    return `https://www.openstreetmap.org/?mlat=${encodeURIComponent(la)}&mlon=${encodeURIComponent(ln)}#map=15/${la}/${ln}`;
  }

  function setMapLoading(visible, message = 'Loading interactive map…') {
    const overlay = $('mapLoadingOverlay');
    if (!overlay) return;
    overlay.classList.toggle('hidden', !visible);
    const label = $('mapLoadingText');
    if (label && message) label.textContent = message;
  }

  function injectCssOnce(id, href) {
    return new Promise((resolve, reject) => {
      const existing = document.getElementById(id);
      if (existing) return resolve();
      const link = document.createElement('link');
      link.id = id;
      link.rel = 'stylesheet';
      link.href = href;
      link.onload = () => resolve();
      link.onerror = () => {
        link.remove();
        reject(new Error(`Failed to load CSS ${href}`));
      };
      document.head.appendChild(link);
    });
  }

  function injectScriptOnce(id, src, timeoutMs = 12000) {
    return new Promise((resolve, reject) => {
      const existing = document.getElementById(id);
      if (existing && existing.dataset.loaded === '1') return resolve();
      if (existing) existing.remove();
      const script = document.createElement('script');
      script.id = id;
      script.src = src;
      script.async = true;
      const timer = setTimeout(() => {
        script.remove();
        reject(new Error(`Timed out loading ${src}`));
      }, timeoutMs);
      script.onload = () => {
        clearTimeout(timer);
        script.dataset.loaded = '1';
        resolve();
      };
      script.onerror = () => {
        clearTimeout(timer);
        script.remove();
        reject(new Error(`Failed to load ${src}`));
      };
      document.head.appendChild(script);
    });
  }

  async function ensureMapLibreLoaded() {
    if (window.maplibregl && typeof window.maplibregl.Map === 'function') {
      return window.maplibregl;
    }
    if (mapRuntime.mapLibreLoadPromise) return mapRuntime.mapLibreLoadPromise;

    mapRuntime.mapLibreLoadPromise = (async () => {
      const cdns = [
        {
          css: 'https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.css',
          js: 'https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.js',
        },
        {
          css: 'https://cdn.jsdelivr.net/npm/maplibre-gl@4.7.1/dist/maplibre-gl.css',
          js: 'https://cdn.jsdelivr.net/npm/maplibre-gl@4.7.1/dist/maplibre-gl.js',
        },
      ];
      let lastErr = null;
      for (const cdn of cdns) {
        try {
          await injectCssOnce('photohub-maplibre-css', cdn.css);
          await injectScriptOnce('photohub-maplibre-js', cdn.js);
          if (window.maplibregl && typeof window.maplibregl.Map === 'function') {
            return window.maplibregl;
          }
        } catch (err) {
          lastErr = err;
        }
      }
      mapRuntime.mapLibreLoadPromise = null;
      throw lastErr || new Error('Could not load OpenFreeMap (MapLibre GL)');
    })();
    return mapRuntime.mapLibreLoadPromise;
  }

  async function ensureLeafletLoaded() {
    if (window.L && typeof window.L.map === 'function') return window.L;
    if (mapRuntime.leafletLoadPromise) return mapRuntime.leafletLoadPromise;

    mapRuntime.leafletLoadPromise = (async () => {
      const cdns = [
        {
          css: 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css',
          js: 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js',
        },
        {
          css: 'https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.css',
          js: 'https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.js',
        },
      ];
      let lastErr = null;
      for (const cdn of cdns) {
        try {
          await injectCssOnce('photohub-leaflet-css', cdn.css);
          await injectScriptOnce('photohub-leaflet-js', cdn.js);
          if (window.L && typeof window.L.map === 'function') {
            return window.L;
          }
        } catch (err) {
          lastErr = err;
        }
      }
      mapRuntime.leafletLoadPromise = null;
      throw lastErr || new Error('Could not load map library');
    })();
    return mapRuntime.leafletLoadPromise;
  }

  async function ensureGoogleMapsLoaded(apiKey) {
    if (window.google && window.google.maps && typeof window.google.maps.Map === 'function') {
      return window.google.maps;
    }
    if (!apiKey) throw new Error('Google Maps API key not configured');
    if (mapRuntime.googleLoadPromise && mapRuntime.googleLoadedKey === apiKey) {
      return mapRuntime.googleLoadPromise;
    }
    mapRuntime.googleLoadedKey = apiKey;
    mapRuntime.googleLoadPromise = (async () => {
      try {
        await injectScriptOnce(
          'photohub-google-maps-js',
          `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(apiKey)}&v=weekly`,
          12000
        );
        if (window.google && window.google.maps && typeof window.google.maps.Map === 'function') {
          return window.google.maps;
        }
        throw new Error('Google Maps SDK unavailable');
      } catch (err) {
        mapRuntime.googleLoadPromise = null;
        throw err;
      }
    })();
    return mapRuntime.googleLoadPromise;
  }

  function clearActiveMapMarkers() {
    if (Array.isArray(mapRuntime.openFreeMarkers) && mapRuntime.openFreeMarkers.length > 0) {
      for (const m of mapRuntime.openFreeMarkers) {
        try {
          m.remove();
        } catch {
          // ignore
        }
      }
      mapRuntime.openFreeMarkers = [];
    }
    if (mapRuntime.leafletMarkersLayer) {
      mapRuntime.leafletMarkersLayer.clearLayers();
    }
    if (Array.isArray(mapRuntime.googleOverlays)) {
      for (const ov of mapRuntime.googleOverlays) {
        try {
          ov.setMap(null);
        } catch {
          // ignore
        }
      }
      mapRuntime.googleOverlays = [];
    }
  }

  function updateOpenFreeMapDarkClass() {
    const el = $('openFreeMapCanvas');
    if (!el) return;
    el.classList.toggle('is-dark-vector', state.mapStyle !== 'satellite');
  }

  function applyOpenFreeMapStyle() {
    const map = mapRuntime.openFreeMap;
    updateOpenFreeMapDarkClass();
    if (!map) return;
    const styleKey = state.mapStyle || 'street';
    if (mapRuntime.openFreeStyleKey === styleKey) {
      updateOpenFreeMapHeatmap();
      return;
    }
    mapRuntime.openFreeStyleKey = styleKey;
    map.setStyle(resolveOpenFreeMapStyleSpec());
    map.once('styledata', () => {
      updateOpenFreeMapHeatmap();
    });
  }

  function updateOpenFreeMapHeatmap() {
    const map = mapRuntime.openFreeMap;
    const heatBtn = $('mapHeatmapBtn');
    if (heatBtn) {
      heatBtn.classList.toggle('is-active', Boolean(state.mapHeatmapEnabled));
      heatBtn.classList.toggle('hidden', state.mapProvider !== 'openfreemap');
    }
    if (!map || state.mapProvider !== 'openfreemap') return;
    if (!map.isStyleLoaded()) {
      map.once('idle', () => updateOpenFreeMapHeatmap());
      return;
    }

    const sourceId = 'photohub-heatmap-source';
    const layerId = 'photohub-heatmap-layer';
    const enabled = Boolean(state.mapHeatmapEnabled);

    if (!enabled) {
      if (map.getLayer(layerId)) map.removeLayer(layerId);
      if (map.getSource(sourceId)) map.removeSource(sourceId);
      return;
    }

    const photos = getActiveMapPhotos();
    const features = photos
      .filter((p) => typeof p.gpsLat === 'number' && typeof p.gpsLng === 'number')
      .map((p) => ({
        type: 'Feature',
        properties: { hash: p.hash },
        geometry: { type: 'Point', coordinates: [p.gpsLng, p.gpsLat] },
      }));
    const geojson = { type: 'FeatureCollection', features };

    const existing = map.getSource(sourceId);
    if (existing && typeof existing.setData === 'function') {
      existing.setData(geojson);
    } else {
      map.addSource(sourceId, { type: 'geojson', data: geojson });
    }

    if (!map.getLayer(layerId)) {
      map.addLayer({
        id: layerId,
        type: 'heatmap',
        source: sourceId,
        maxzoom: 16,
        paint: {
          'heatmap-weight': 1,
          'heatmap-intensity': ['interpolate', ['linear'], ['zoom'], 0, 1, 12, 3],
          'heatmap-color': [
            'interpolate',
            ['linear'],
            ['heatmap-density'],
            0, 'rgba(249, 115, 22, 0)',
            0.2, 'rgba(253, 186, 116, 0.55)',
            0.45, 'rgba(251, 146, 60, 0.78)',
            0.7, 'rgba(234, 88, 12, 0.9)',
            1, 'rgba(194, 65, 12, 0.96)',
          ],
          'heatmap-radius': ['interpolate', ['linear'], ['zoom'], 0, 16, 12, 34],
          'heatmap-opacity': 0.82,
        },
      });
    }
  }

  let mapHoverHideTimer = null;
  let activeMapClusterSheetData = null;

  function canUseDesktopMapHover() {
    return Boolean(window.matchMedia && window.matchMedia('(hover: hover)').matches);
  }

  function cancelHideMapPinHoverCard() {
    if (mapHoverHideTimer) {
      clearTimeout(mapHoverHideTimer);
      mapHoverHideTimer = null;
    }
  }

  function scheduleHideMapPinHoverCard() {
    cancelHideMapPinHoverCard();
    mapHoverHideTimer = setTimeout(() => {
      hideMapPinHoverCard();
    }, 180);
  }

  function openPhotoFromMapContext(photosList, targetHash) {
    const list = Array.isArray(photosList) && photosList.length > 0 ? photosList : getActiveMapPhotos();
    if (!list.length) return;
    state.visibleFlatPhotos = list.slice();
    const norm = String(targetHash || '').toLowerCase();
    const idx = list.findIndex((p) => String(p.hash || '').toLowerCase() === norm);
    openLightbox(idx >= 0 ? idx : 0);
  }

  async function jumpFromLightboxToPhotoMap(photo) {
    if (!photo || typeof photo.gpsLat !== 'number' || typeof photo.gpsLng !== 'number') return;
    closeLightbox();
    state.filter = 'map';
    document.querySelectorAll('#filterPills .f-pill').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.filter === 'map');
    });
    if ($('mapViewSection')) $('mapViewSection').classList.remove('hidden');
    if ($('albumsViewSection')) $('albumsViewSection').classList.add('hidden');
    if (!state.mapData || !Array.isArray(state.mapData.photos) || state.mapData.photos.length === 0) {
      await loadPhotoMap({ rescan: false });
    }
    const targetHash = String(photo.hash || '').toLowerCase();
    state.selectedMapClusterId = null;
    state.selectedMapFilter = {
      id: `photo:${targetHash}`,
      label: photo.locationLabel || `${photo.gpsLat.toFixed(4)}, ${photo.gpsLng.toFixed(4)}`,
      lat: photo.gpsLat,
      lng: photo.gpsLng,
      count: 1,
      hashes: new Set([targetHash]),
    };
    updateMapSelectedHeader();
    renderMapPlacePills();
    renderGallery();
    focusMapOnLatLng(photo.gpsLat, photo.gpsLng, 15);
    setTimeout(() => renderMapMarkers(), 220);
    const mapSection = $('mapViewSection');
    if (mapSection && mapSection.scrollIntoView) {
      mapSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  function closeMapClusterSheet() {
    activeMapClusterSheetData = null;
    const sheet = $('mapClusterSheet');
    if (sheet) sheet.classList.add('hidden');
  }

  function openMapClusterSheet(cluster) {
    const sheet = $('mapClusterSheet');
    const titleEl = $('mapClusterSheetTitle');
    const gridEl = $('mapClusterGrid');
    if (!sheet || !gridEl || !cluster) return;
    hideMapPinHoverCard();
    activeMapClusterSheetData = cluster;

    const photos = Array.isArray(cluster.photos) ? cluster.photos : [];
    const count = cluster.count || photos.length;
    if (titleEl) {
      titleEl.textContent = `📍 ${cluster.label || 'Location'} · ${count} ${count === 1 ? 'item' : 'items'}`;
    }

    gridEl.innerHTML = '';
    const frag = document.createDocumentFragment();
    for (const p of photos) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'map-cluster-tile';
      btn.title = p.originalName || p.photoDate || '';

      const img = document.createElement('img');
      img.alt = p.originalName || '';
      img.loading = 'lazy';
      const cached = thumbUrlCache.get(p.hash);
      if (cached) {
        img.src = cached;
      } else {
        fetchThumbUrl(p.hash).then((url) => {
          if (url && img.isConnected) img.src = url;
        });
      }
      btn.appendChild(img);

      if (isVideoItem(p)) {
        const vidBadge = document.createElement('span');
        vidBadge.className = 'map-cluster-badge';
        vidBadge.textContent = '▶';
        btn.appendChild(vidBadge);
      }
      if (p.isFavorite) {
        const favBadge = document.createElement('span');
        favBadge.className = 'map-cluster-fav';
        favBadge.textContent = '♥';
        btn.appendChild(favBadge);
      }

      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openPhotoFromMapContext(photos, p.hash);
      });
      frag.appendChild(btn);
    }
    gridEl.appendChild(frag);
    sheet.classList.remove('hidden');
  }

  function showMapPinHoverCard(cluster) {
    if (!canUseDesktopMapHover()) return;
    const card = $('mapPinHoverCard');
    if (!card || !cluster) return;
    cancelHideMapPinHoverCard();

    if (!card.dataset.hoverBound) {
      card.dataset.hoverBound = '1';
      card.addEventListener('mouseenter', cancelHideMapPinHoverCard);
      card.addEventListener('mouseleave', scheduleHideMapPinHoverCard);
    }

    const allPhotos = Array.isArray(cluster.photos) ? cluster.photos : [];
    const samplePhotos = allPhotos.slice(0, 4);
    const label = cluster.label || 'Photo location';
    const count = cluster.count || samplePhotos.length || 1;
    card.innerHTML = '';

    const title = document.createElement('div');
    title.className = 'map-pin-hover-title';
    title.textContent = `📍 ${label}`;
    card.appendChild(title);

    const sub = document.createElement('div');
    sub.className = 'map-pin-hover-sub';
    sub.textContent =
      count === 1
        ? '1 item · Click to open'
        : `${count} items · Click any photo or pin`;
    card.appendChild(sub);

    if (samplePhotos.length > 0) {
      const grid = document.createElement('div');
      grid.className = 'map-pin-hover-thumbs';
      for (const p of samplePhotos) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'map-pin-hover-thumb-btn';
        btn.title = p.originalName || 'Open photo';
        const img = document.createElement('img');
        img.alt = p.originalName || '';
        img.loading = 'lazy';
        const cached = thumbUrlCache.get(p.hash);
        if (cached) {
          img.src = cached;
        } else {
          fetchThumbUrl(p.hash).then((url) => {
            if (url && img.isConnected) img.src = url;
          });
        }
        btn.appendChild(img);
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          hideMapPinHoverCard();
          openPhotoFromMapContext(allPhotos, p.hash);
        });
        grid.appendChild(btn);
      }
      card.appendChild(grid);
    }
    card.classList.remove('hidden');
  }

  function hideMapPinHoverCard() {
    cancelHideMapPinHoverCard();
    const card = $('mapPinHoverCard');
    if (card) card.classList.add('hidden');
  }

  function applyLeafletBaseLayer() {
    const L = window.L;
    const map = mapRuntime.leafletMap;
    if (!L || !map) return;
    if (mapRuntime.leafletBaseLayer) {
      map.removeLayer(mapRuntime.leafletBaseLayer);
      mapRuntime.leafletBaseLayer = null;
    }

    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    let nextLayer;
    if (state.mapStyle === 'satellite') {
      const imagery = L.tileLayer(
        'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        { maxZoom: 19, attribution: 'Imagery © Esri' }
      );
      const labels = L.tileLayer(
        'https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
        { maxZoom: 19, opacity: 0.9 }
      );
      nextLayer = L.layerGroup([imagery, labels]);
    } else if (state.mapStyle === 'bright' || state.mapStyle === 'osm') {
      nextLayer = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '© OpenStreetMap contributors',
      });
    } else if (state.mapStyle === 'positron') {
      const tileUrl = isDark
        ? 'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png'
        : 'https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png';
      nextLayer = L.tileLayer(tileUrl, {
        subdomains: 'abcd',
        maxZoom: 19,
        attribution: '© OpenStreetMap · © CARTO',
      });
    } else {
      const tileUrl = isDark
        ? 'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png'
        : 'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png';
      nextLayer = L.tileLayer(tileUrl, {
        subdomains: 'abcd',
        maxZoom: 19,
        attribution: '© OpenStreetMap · © CARTO',
      });
    }
    nextLayer.addTo(map);
    mapRuntime.leafletBaseLayer = nextLayer;
  }

  function applyGoogleMapStyle() {
    const gmap = mapRuntime.googleMap;
    if (!gmap) return;
    const typeId =
      state.mapStyle === 'satellite'
        ? 'hybrid'
        : state.mapStyle === 'positron' || state.mapStyle === 'osm'
          ? 'terrain'
          : 'roadmap';
    gmap.setMapTypeId(typeId);
  }

  function syncMapTheme() {
    updateOpenFreeMapDarkClass();
    if (mapRuntime.leafletMap && (state.mapStyle === 'street' || state.mapStyle === 'positron')) {
      applyLeafletBaseLayer();
    }
  }

  function getActiveMapPhotos() {
    const all = state.mapData && Array.isArray(state.mapData.photos) ? state.mapData.photos : [];
    if (!state.searchQuery) return all;
    return all.filter((p) => matchesSmartSearch(p, state.searchQuery));
  }

  function buildZoomClusters(photos, zoom) {
    if (!Array.isArray(photos) || photos.length === 0) return [];
    const safeZoom = Math.max(1, Math.min(19, Math.round(Number(zoom) || 2)));
    const worldSize = 256 * Math.pow(2, safeZoom);
    const cellPx = safeZoom >= 16 ? 42 : safeZoom >= 12 ? 54 : 62;
    const buckets = new Map();

    for (const p of photos) {
      if (typeof p.gpsLat !== 'number' || typeof p.gpsLng !== 'number') continue;
      const clampedLat = Math.max(-85.0511, Math.min(85.0511, p.gpsLat));
      const latRad = (clampedLat * Math.PI) / 180;
      const x = ((p.gpsLng + 180) / 360) * worldSize;
      const y = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * worldSize;
      const bx = Math.floor(x / cellPx);
      const by = Math.floor(y / cellPx);
      const key = `${safeZoom}:${bx}:${by}`;
      if (!buckets.has(key)) {
        buckets.set(key, {
          id: key,
          latSum: 0,
          lngSum: 0,
          minLat: p.gpsLat,
          maxLat: p.gpsLat,
          minLng: p.gpsLng,
          maxLng: p.gpsLng,
          coverHash: p.hash,
          label: p.locationLabel || `${p.gpsLat.toFixed(3)}, ${p.gpsLng.toFixed(3)}`,
          photos: [],
        });
      }
      const b = buckets.get(key);
      b.latSum += p.gpsLat;
      b.lngSum += p.gpsLng;
      if (p.gpsLat < b.minLat) b.minLat = p.gpsLat;
      if (p.gpsLat > b.maxLat) b.maxLat = p.gpsLat;
      if (p.gpsLng < b.minLng) b.minLng = p.gpsLng;
      if (p.gpsLng > b.maxLng) b.maxLng = p.gpsLng;
      b.photos.push(p);
    }

    return Array.from(buckets.values()).map((b) => ({
      id: b.id,
      lat: b.latSum / b.photos.length,
      lng: b.lngSum / b.photos.length,
      minLat: b.minLat,
      maxLat: b.maxLat,
      minLng: b.minLng,
      maxLng: b.maxLng,
      count: b.photos.length,
      coverHash: b.coverHash,
      label: b.label,
      hashes: b.photos.map((p) => p.hash),
      photos: b.photos,
    }));
  }

  function createPinDomNode(cluster, isActive) {
    const wrap = document.createElement('button');
    wrap.type = 'button';
    wrap.className = `photo-map-pin${isActive ? ' is-active' : ''}`;
    wrap.title = `${cluster.label} (${cluster.count} ${cluster.count === 1 ? 'item' : 'items'})`;
    wrap.setAttribute('aria-label', wrap.title);

    const img = document.createElement('img');
    img.className = 'photo-map-pin-thumb';
    img.alt = '';
    img.loading = 'lazy';
    wrap.appendChild(img);
    if (cluster.coverHash) attachPreviewToImg(img, cluster.coverHash);

    if (cluster.count > 1) {
      const badge = document.createElement('span');
      badge.className = 'photo-map-pin-badge';
      badge.textContent = cluster.count > 999 ? '999+' : String(cluster.count);
      wrap.appendChild(badge);
    }

    const tip = document.createElement('span');
    tip.className = 'photo-map-pin-tip';
    wrap.appendChild(tip);
    return wrap;
  }

  function handleVisualPinClick(cluster, currentZoom) {
    const spread = Math.max(
      Math.abs(cluster.maxLat - cluster.minLat),
      Math.abs(cluster.maxLng - cluster.minLng)
    );

    // 1. Single-photo pin: immediately open in Lightbox on the FIRST click!
    if (cluster.count === 1) {
      hideMapPinHoverCard();
      const targetHash = String(cluster.coverHash || (cluster.photos && cluster.photos[0] && cluster.photos[0].hash) || '').toLowerCase();
      const activePhotos = getActiveMapPhotos();
      openPhotoFromMapContext(activePhotos.length > 0 ? activePhotos : cluster.photos, targetHash);
      return;
    }

    // 2. Multi-photo pin: if zoomed out AND spread out, zoom in smoothly to split into finer pins
    if (currentZoom < 14 && spread > 0.002) {
      closeMapClusterSheet();
      fitMapToCoords(cluster.photos);
      return;
    }

    // 3. Zoomed in (or tightly co-located): open the floating cluster media sheet directly over the map
    state.selectedMapClusterId = null;
    state.selectedMapFilter = {
      id: cluster.id,
      label: cluster.label,
      lat: cluster.lat,
      lng: cluster.lng,
      count: cluster.count,
      hashes: new Set(cluster.hashes.map((h) => String(h).toLowerCase())),
    };
    openMapClusterSheet(cluster);
    updateMapSelectedHeader();
    renderMapPlacePills();
    renderMapMarkers();
  }

  function focusMapOnLatLng(lat, lng, zoom = 12) {
    if (state.mapProvider === 'google' && mapRuntime.googleMap) {
      mapRuntime.googleMap.panTo({ lat, lng });
      mapRuntime.googleMap.setZoom(zoom);
    } else if (state.mapProvider === 'openfreemap' && mapRuntime.openFreeMap) {
      mapRuntime.openFreeMap.flyTo({ center: [lng, lat], zoom, duration: 500 });
    } else if (mapRuntime.leafletMap) {
      mapRuntime.leafletMap.flyTo([lat, lng], zoom, { duration: 0.45 });
    }
  }

  function fitMapToCoords(photos) {
    const valid = (photos || []).filter(
      (p) => typeof p.gpsLat === 'number' && typeof p.gpsLng === 'number'
    );
    if (valid.length === 0) {
      if (state.mapProvider === 'google' && mapRuntime.googleMap) {
        mapRuntime.googleMap.setCenter({ lat: 20, lng: 0 });
        mapRuntime.googleMap.setZoom(2);
      } else if (state.mapProvider === 'openfreemap' && mapRuntime.openFreeMap) {
        mapRuntime.openFreeMap.jumpTo({ center: [0, 20], zoom: 1.8 });
      } else if (mapRuntime.leafletMap) {
        mapRuntime.leafletMap.setView([20, 0], 2);
      }
      return;
    }
    if (valid.length === 1) {
      focusMapOnLatLng(valid[0].gpsLat, valid[0].gpsLng, 13);
      return;
    }

    if (state.mapProvider === 'google' && mapRuntime.googleMap && window.google?.maps) {
      const bounds = new window.google.maps.LatLngBounds();
      for (const p of valid) bounds.extend({ lat: p.gpsLat, lng: p.gpsLng });
      mapRuntime.googleMap.fitBounds(bounds, 56);
    } else if (state.mapProvider === 'openfreemap' && mapRuntime.openFreeMap && window.maplibregl) {
      const bounds = new window.maplibregl.LngLatBounds();
      for (const p of valid) bounds.extend([p.gpsLng, p.gpsLat]);
      mapRuntime.openFreeMap.fitBounds(bounds, { padding: 56, maxZoom: 15, duration: 480 });
    } else if (mapRuntime.leafletMap && window.L) {
      const bounds = window.L.latLngBounds(valid.map((p) => [p.gpsLat, p.gpsLng]));
      mapRuntime.leafletMap.fitBounds(bounds, { padding: [52, 52], maxZoom: 15 });
    }
  }

  function renderMapMarkers() {
    clearActiveMapMarkers();
    const photos = getActiveMapPhotos();
    if (photos.length === 0) return;

    if (state.mapProvider === 'google' && mapRuntime.googleMap && window.google?.maps) {
      const gmaps = window.google.maps;
      const zoom = mapRuntime.googleMap.getZoom() || 2;
      const clusters = buildZoomClusters(photos, zoom);

      class PhotoPinOverlay extends gmaps.OverlayView {
        constructor(cluster) {
          super();
          this.cluster = cluster;
          this.el = null;
        }
        onAdd() {
          const isActive = Boolean(
            state.selectedMapFilter && state.selectedMapFilter.id === this.cluster.id
          );
          const wrap = createPinDomNode(this.cluster, isActive);
          wrap.style.position = 'absolute';
          wrap.addEventListener('mouseenter', () => showMapPinHoverCard(this.cluster));
          wrap.addEventListener('mouseleave', scheduleHideMapPinHoverCard);
          wrap.addEventListener('click', (e) => {
            e.stopPropagation();
            hideMapPinHoverCard();
            handleVisualPinClick(this.cluster, mapRuntime.googleMap.getZoom() || 2);
          });
          this.el = wrap;
          const panes = this.getPanes();
          if (panes && panes.overlayMouseTarget) {
            panes.overlayMouseTarget.appendChild(wrap);
          }
        }
        draw() {
          if (!this.el) return;
          const proj = this.getProjection();
          if (!proj) return;
          const pt = proj.fromLatLngToDivPixel(new gmaps.LatLng(this.cluster.lat, this.cluster.lng));
          if (!pt) return;
          this.el.style.left = `${Math.round(pt.x - 25)}px`;
          this.el.style.top = `${Math.round(pt.y - 54)}px`;
        }
        onRemove() {
          if (this.el && this.el.parentNode) {
            this.el.parentNode.removeChild(this.el);
          }
          this.el = null;
        }
      }

      for (const c of clusters) {
        const ov = new PhotoPinOverlay(c);
        ov.setMap(mapRuntime.googleMap);
        mapRuntime.googleOverlays.push(ov);
      }
      return;
    }

    if (state.mapProvider === 'openfreemap' && mapRuntime.openFreeMap && window.maplibregl) {
      const zoom = mapRuntime.openFreeMap.getZoom() || 2;
      const clusters = buildZoomClusters(photos, zoom);
      for (const c of clusters) {
        const isActive = Boolean(
          state.selectedMapFilter && state.selectedMapFilter.id === c.id
        );
        const pinNode = createPinDomNode(c, isActive);
        pinNode.addEventListener('mouseenter', () => showMapPinHoverCard(c));
        pinNode.addEventListener('mouseleave', scheduleHideMapPinHoverCard);
        pinNode.addEventListener('click', (e) => {
          e.stopPropagation();
          hideMapPinHoverCard();
          handleVisualPinClick(c, mapRuntime.openFreeMap.getZoom() || 2);
        });
        const marker = new window.maplibregl.Marker({
          element: pinNode,
          anchor: 'bottom',
        })
          .setLngLat([c.lng, c.lat])
          .addTo(mapRuntime.openFreeMap);
        mapRuntime.openFreeMarkers.push(marker);
      }
      updateOpenFreeMapHeatmap();
      return;
    }

    if (mapRuntime.leafletMap && mapRuntime.leafletMarkersLayer && window.L) {
      const L = window.L;
      const zoom = mapRuntime.leafletMap.getZoom() || 2;
      const clusters = buildZoomClusters(photos, zoom);
      for (const c of clusters) {
        const isActive = Boolean(
          state.selectedMapFilter && state.selectedMapFilter.id === c.id
        );
        const icon = L.divIcon({
          className: 'photo-map-div-icon',
          html: '',
          iconSize: [50, 56],
          iconAnchor: [25, 56],
        });
        const marker = L.marker([c.lat, c.lng], { icon });
        marker.addTo(mapRuntime.leafletMarkersLayer);
        const rootEl = marker.getElement();
        if (rootEl) {
          const pinNode = createPinDomNode(c, isActive);
          pinNode.addEventListener('mouseenter', () => showMapPinHoverCard(c));
          pinNode.addEventListener('mouseleave', scheduleHideMapPinHoverCard);
          pinNode.addEventListener('click', (e) => {
            e.stopPropagation();
            hideMapPinHoverCard();
            handleVisualPinClick(c, mapRuntime.leafletMap.getZoom() || 2);
          });
          rootEl.appendChild(pinNode);
        }
      }
    }
  }

  function updateMapSelectedHeader() {
    const header = $('mapSelectedHeader');
    if (!header) return;
    const sel = state.selectedMapFilter;
    header.classList.toggle('hidden', !sel);
    if (!sel) return;
    $('mapSelectedTitle').textContent = `📍 ${sel.label} · ${sel.count} photo(s)`;
    const osmLink = $('mapOpenOsmLink');
    const gLink = $('mapOpenGoogleLink');
    const hasCoords = typeof sel.lat === 'number' && typeof sel.lng === 'number';
    if (osmLink) {
      if (hasCoords) {
        osmLink.href = getOpenStreetMapLink(sel.lat, sel.lng);
        osmLink.classList.remove('hidden');
      } else {
        osmLink.classList.add('hidden');
      }
    }
    if (gLink) {
      if (hasCoords) {
        gLink.href = getGoogleMapsLink(sel.lat, sel.lng);
        gLink.classList.remove('hidden');
      } else {
        gLink.classList.add('hidden');
      }
    }
  }

  function updateMapControlLabels() {
    const googleKey = state.mapData?.mapConfig?.googleMapsApiKey;
    const toggleBtn = $('mapProviderToggleBtn');
    if (toggleBtn) {
      toggleBtn.classList.toggle('hidden', !googleKey);
      toggleBtn.textContent =
        state.mapProvider === 'google' ? 'Use OpenFreeMap' : 'Use Google Maps';
    }
    const streetBtn = document.querySelector('#mapStyleControl [data-map-style="street"]');
    const brightBtn = document.querySelector('#mapStyleControl [data-map-style="bright"]');
    const positronBtn = document.querySelector('#mapStyleControl [data-map-style="positron"]');
    if (streetBtn) {
      streetBtn.textContent = state.mapProvider === 'openfreemap' ? 'Classic' : 'Street';
    }
    if (brightBtn) {
      brightBtn.textContent = state.mapProvider === 'openfreemap' ? 'Bright' : 'Map';
      brightBtn.classList.toggle('hidden', state.mapProvider === 'google');
    }
    if (positronBtn) {
      positronBtn.textContent = state.mapProvider === 'google' ? 'Terrain' : 'Clean';
    }
    document.querySelectorAll('#mapStyleControl .seg-btn').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.mapStyle === state.mapStyle);
    });
  }

  function renderMapPlacePills() {
    const pillsLayer = $('mapPlacePills');
    if (!pillsLayer || !state.mapData) return;
    const clusters = Array.isArray(state.mapData.clusters) ? state.mapData.clusters : [];
    pillsLayer.innerHTML = '';

    for (const c of clusters) {
      const isSelected = state.selectedMapClusterId === c.id;
      const pill = document.createElement('button');
      pill.type = 'button';
      pill.className = `year-pill${isSelected ? ' is-active' : ''}`;
      pill.textContent = `📍 ${c.label} (${c.count})`;
      pill.addEventListener('click', () => {
        if (isSelected) {
          state.selectedMapClusterId = null;
          state.selectedMapFilter = null;
          fitMapToCoords(getActiveMapPhotos());
        } else {
          state.selectedMapClusterId = c.id;
          const allowed = new Set(c.hashes.map((h) => String(h).toLowerCase()));
          state.selectedMapFilter = {
            id: c.id,
            label: c.label,
            lat: c.lat,
            lng: c.lng,
            count: c.count,
            hashes: allowed,
          };
          const matching = getActiveMapPhotos().filter((p) =>
            allowed.has(String(p.hash).toLowerCase())
          );
          if (matching.length > 1) {
            fitMapToCoords(matching);
          } else {
            focusMapOnLatLng(c.lat, c.lng, 12);
          }
        }
        updateMapSelectedHeader();
        renderMapPlacePills();
        renderMapMarkers();
        renderGallery();
      });
      pillsLayer.appendChild(pill);
    }
  }

  async function initAndRenderInteractiveMap({ fitBounds = false } = {}) {
    if (state.filterMedia !== 'map') return;
    const ofmEl = $('openFreeMapCanvas');
    const leafletEl = $('leafletMapCanvas');
    const googleEl = $('googleMapCanvas');
    if (!leafletEl || !googleEl) return;

    const googleKey = state.mapData?.mapConfig?.googleMapsApiKey || null;
    if (!state.mapProviderUserChosen) {
      state.mapProvider = googleKey ? 'google' : 'openfreemap';
    }
    if (state.mapProvider === 'google' && !googleKey) {
      state.mapProvider = 'openfreemap';
    }
    updateMapControlLabels();

    setMapLoading(
      true,
      state.mapProvider === 'google'
        ? 'Loading Google Maps…'
        : 'Loading map…'
    );

    if (state.mapProvider === 'google' && googleKey) {
      if (ofmEl) ofmEl.classList.add('hidden');
      leafletEl.classList.add('hidden');
      googleEl.classList.remove('hidden');
      try {
        const gmaps = await ensureGoogleMapsLoaded(googleKey);
        if (!mapRuntime.googleMap) {
          mapRuntime.googleMap = new gmaps.Map(googleEl, {
            center: { lat: 20, lng: 0 },
            zoom: 2,
            mapTypeId: 'roadmap',
            mapTypeControl: false,
            streetViewControl: true,
            fullscreenControl: true,
            gestureHandling: 'greedy',
          });
          mapRuntime.googleMap.addListener('zoom_changed', () => {
            renderMapMarkers();
          });
        }
        applyGoogleMapStyle();
        setMapLoading(false);
        if (fitBounds || !state.mapHasFittedOnce) {
          state.mapHasFittedOnce = true;
          fitMapToCoords(getActiveMapPhotos());
        }
        renderMapMarkers();
        return;
      } catch (err) {
        console.warn('[PhotoMap] Google Maps failed, falling back to OpenFreeMap:', err);
        state.mapProvider = 'openfreemap';
        updateMapControlLabels();
        showToast('Google Maps unavailable — switched to OpenFreeMap.', 'amber');
      }
    }

    // Primary free open-source vector map: OpenFreeMap (tiles.openfreemap.org) powered by MapLibre GL JS
    if (state.mapProvider === 'openfreemap' && ofmEl) {
      googleEl.classList.add('hidden');
      leafletEl.classList.add('hidden');
      ofmEl.classList.remove('hidden');
      try {
        const maplibregl = await ensureMapLibreLoaded();
        if (!mapRuntime.openFreeMap) {
          const initialStyleKey = state.mapStyle || 'street';
          mapRuntime.openFreeStyleKey = initialStyleKey;
          updateOpenFreeMapDarkClass();
          mapRuntime.openFreeMap = new maplibregl.Map({
            container: ofmEl,
            style: resolveOpenFreeMapStyleSpec(),
            center: [0, 20],
            zoom: 1.8,
            minZoom: 1,
            maxZoom: 19,
            attributionControl: true,
          });
          mapRuntime.openFreeMap.addControl(
            new maplibregl.NavigationControl({ visualizePitch: true }),
            'top-right'
          );
          if (typeof maplibregl.FullscreenControl === 'function') {
            mapRuntime.openFreeMap.addControl(new maplibregl.FullscreenControl(), 'top-right');
          }
          mapRuntime.openFreeMap.on('zoomend', () => {
            renderMapMarkers();
          });
        } else {
          applyOpenFreeMapStyle();
        }
        setMapLoading(false);

        const refreshOfmView = () => {
          if (!mapRuntime.openFreeMap) return;
          mapRuntime.openFreeMap.resize();
          if (fitBounds || !state.mapHasFittedOnce) {
            state.mapHasFittedOnce = true;
            fitMapToCoords(getActiveMapPhotos());
          }
          renderMapMarkers();
        };
        requestAnimationFrame(refreshOfmView);
        setTimeout(() => {
          if (mapRuntime.openFreeMap && state.filterMedia === 'map') {
            mapRuntime.openFreeMap.resize();
          }
        }, 180);
        return;
      } catch (err) {
        console.warn('[PhotoMap] OpenFreeMap/MapLibre unavailable, falling back to Leaflet:', err);
        state.mapProvider = 'leaflet';
        updateMapControlLabels();
      }
    }

    // Automatic non-WebGL / CDN fallback: Leaflet with Carto Voyager / Dark Matter / Esri Satellite / OpenStreetMap
    if (ofmEl) ofmEl.classList.add('hidden');
    googleEl.classList.add('hidden');
    leafletEl.classList.remove('hidden');
    try {
      const L = await ensureLeafletLoaded();
      if (!mapRuntime.leafletMap) {
        mapRuntime.leafletMap = L.map(leafletEl, {
          center: [20, 0],
          zoom: 2,
          minZoom: 2,
          maxZoom: 19,
          zoomControl: true,
          worldCopyJump: true,
        });
        mapRuntime.leafletMarkersLayer = L.layerGroup().addTo(mapRuntime.leafletMap);
        mapRuntime.leafletMap.on('zoomend', () => {
          renderMapMarkers();
        });
      }
      applyLeafletBaseLayer();
      setMapLoading(false);

      const refreshView = () => {
        if (!mapRuntime.leafletMap) return;
        mapRuntime.leafletMap.invalidateSize(false);
        if (fitBounds || !state.mapHasFittedOnce) {
          state.mapHasFittedOnce = true;
          fitMapToCoords(getActiveMapPhotos());
        }
        renderMapMarkers();
      };
      requestAnimationFrame(refreshView);
      setTimeout(() => {
        if (mapRuntime.leafletMap && state.filterMedia === 'map') {
          mapRuntime.leafletMap.invalidateSize(false);
        }
      }, 180);
    } catch (err) {
      setMapLoading(
        true,
        'Map tiles unavailable offline. You can still browse places below.'
      );
      console.warn('[PhotoMap] Leaflet load error:', err);
    }
  }

  async function loadPhotoMap({ rescan = false } = {}) {
    if (!state.session) return;
    const rescanBtn = $('mapRescanBtn');
    if (rescan && rescanBtn) {
      rescanBtn.disabled = true;
      rescanBtn.textContent = 'Scanning…';
    }
    try {
      const url = rescan ? '/api/photos/map?rescan=1' : '/api/photos/map';
      const res = await apiFetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      state.mapData = await res.json();
      if (rescan) {
        const found = Number(state.mapData.newlyFoundGps) || 0;
        const scanned = Number(state.mapData.scannedNow) || 0;
        showToast(
          found > 0
            ? `Found GPS on ${found} more item(s) (${scanned} scanned)`
            : `GPS scan complete (${scanned} checked · ${state.mapData.geoTaggedCount || 0} total mapped)`,
          'mint'
        );
      }
      renderPhotoMap({ fitBounds: rescan || !state.mapHasFittedOnce });
      renderGallery();
    } catch (err) {
      showToast(err.message || 'Could not load photo map', 'rose');
    } finally {
      if (rescan && rescanBtn) {
        rescanBtn.disabled = false;
        rescanBtn.textContent = '↻ Scan GPS';
      }
    }
  }

  function renderPhotoMap({ fitBounds = false } = {}) {
    const data = state.mapData;
    if (!data) return;

    const clusters = Array.isArray(data.clusters) ? data.clusters : [];
    const remainingNote =
      data.remainingToScan > 0 ? ` · ${data.remainingToScan} more file(s) ready to Scan GPS` : '';
    $('mapSummaryText').textContent =
      data.geoTaggedCount > 0
        ? `${data.geoTaggedCount} photo(s) across ${clusters.length} place(s) · Zoom in or click any photo pin${remainingNote}`
        : `No GPS tags detected yet (${data.totalPhotos || 0} total). Click "Scan GPS" to index existing HEIC, JPEG & video locations.`;

    renderMapPlacePills();
    updateMapSelectedHeader();
    initAndRenderInteractiveMap({ fitBounds });
  }

  // ==================== SMART CLEANUP STUDIO (SIMILAR / BURST / BLURRY) ====================
  async function openCleanupModal(scan = true) {
    $('cleanupModal').classList.remove('hidden');
    $('cleanupSummaryText').textContent = 'Analyzing photos for burst shots, near-duplicates, and blurry frames…';
    $('cleanupContent').innerHTML = '<div class="muted-text" style="padding:26px;text-align:center;">Running visual similarity &amp; sharpness scan…</div>';
    state.cleanupSelectedHashes.clear();
    updateCleanupTrashButton();

    try {
      const res = await apiFetch(`/api/photos/cleanup-suggestions?scan=${scan ? '1' : '0'}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) throw new Error(data.error || 'Cleanup scan failed');
      state.cleanupReport = data;

      // Auto-preselect non-best duplicates so 1 click cleans up burst clutter safely
      for (const grp of data.similarGroups || []) {
        for (const p of grp.photos || []) {
          if (!p.isBest && !p.isFavorite && !p.keepOriginalOnDevice) {
            state.cleanupSelectedHashes.add(p.hash.toLowerCase());
          }
        }
      }
      renderCleanupStudio();
    } catch (err) {
      renderErrorBanner($('cleanupContent'), (err && err.message) || 'Could not run cleanup scan');
    }
  }

  function closeCleanupModal() {
    $('cleanupModal').classList.add('hidden');
  }

  function updateCleanupTrashButton() {
    const btn = $('cleanupTrashSelectedBtn');
    if (!btn) return;
    const count = state.cleanupSelectedHashes.size;
    btn.disabled = count === 0;
    btn.textContent = count > 0 ? `Move ${count} to Trash` : 'Move Selected to Trash';
  }

  function renderCleanupStudio() {
    const rep = state.cleanupReport;
    if (!rep) return;
    const s = rep.summary || {};
    $('cleanupSimCount').textContent = String(s.similarGroupCount || 0);
    $('cleanupBlurCount').textContent = String(s.blurryCount || 0);
    $('cleanupSummaryText').textContent =
      `Analyzed ${s.analyzedCount || 0}/${s.totalPhotos || 0} photo(s) · Potential savings ${formatBytes(s.potentialSavingsBytes || 0)}${s.pendingCount > 0 ? ` · ${s.pendingCount} more ready to scan` : ''}`;
    $('cleanupRescanBtn').classList.toggle('hidden', !(s.pendingCount > 0));

    const box = $('cleanupContent');
    box.innerHTML = '';

    if (state.cleanupTab === 'similar') {
      const groups = rep.similarGroups || [];
      if (groups.length === 0) {
        box.innerHTML = '<div class="empty-state" style="padding:30px 10px;"><h3>No Similar or Burst Clutter Found</h3><p>Your library looks super tidy!</p></div>';
        updateCleanupTrashButton();
        return;
      }
      for (const grp of groups) {
        const gEl = document.createElement('div');
        gEl.className = 'cleanup-group';
        const head = document.createElement('div');
        head.className = 'cleanup-group-head';
        head.innerHTML = `<strong></strong><span class="muted-text"></span>`;
        head.querySelector('strong').textContent = grp.label;
        head.querySelector('span').textContent = `Save up to ${formatBytes(grp.reclaimableBytes)}`;
        gEl.appendChild(head);

        const cards = document.createElement('div');
        cards.className = 'cleanup-cards';
        for (const p of grp.photos) {
          const norm = p.hash.toLowerCase();
          const picked = state.cleanupSelectedHashes.has(norm);
          const card = document.createElement('div');
          card.className = `cleanup-card${p.isBest ? ' is-best' : ''}${picked ? ' is-picked' : ''}`;
          const img = document.createElement('img');
          img.alt = p.originalName || '';
          card.appendChild(img);
          attachPreviewToImg(img, p.hash);

          const tag = document.createElement('span');
          tag.className = `cleanup-tag ${picked ? 'cleanup-tag--trash' : p.isBest ? 'cleanup-tag--best' : ''}`;
          tag.textContent = picked ? 'Trash' : p.isBest ? '★ Best Shot' : 'Keep';
          card.appendChild(tag);

          const foot = document.createElement('div');
          foot.className = 'cleanup-foot';
          const sizeSpan = document.createElement('span');
          sizeSpan.textContent = formatBytes(p.size);
          const blurSpan = document.createElement('span');
          blurSpan.textContent = typeof p.blurScore === 'number' ? `⚡${Math.round(p.blurScore)}` : '';
          foot.appendChild(sizeSpan);
          foot.appendChild(blurSpan);
          card.appendChild(foot);

          card.addEventListener('click', () => {
            if (state.cleanupSelectedHashes.has(norm)) state.cleanupSelectedHashes.delete(norm);
            else state.cleanupSelectedHashes.add(norm);
            renderCleanupStudio();
          });
          cards.appendChild(card);
        }
        gEl.appendChild(cards);
        box.appendChild(gEl);
      }
    } else {
      const blurry = rep.blurryPhotos || [];
      if (blurry.length === 0) {
        box.innerHTML = '<div class="empty-state" style="padding:30px 10px;"><h3>No Blurry Shots Detected</h3><p>All analyzed photos look crisp and focused.</p></div>';
        updateCleanupTrashButton();
        return;
      }
      const gEl = document.createElement('div');
      gEl.className = 'cleanup-group';
      const cards = document.createElement('div');
      cards.className = 'cleanup-cards';
      for (const p of blurry) {
        const norm = p.hash.toLowerCase();
        const picked = state.cleanupSelectedHashes.has(norm);
        const card = document.createElement('div');
        card.className = `cleanup-card${picked ? ' is-picked' : ''}`;
        const img = document.createElement('img');
        img.alt = p.originalName || '';
        card.appendChild(img);
        attachPreviewToImg(img, p.hash);

        const tag = document.createElement('span');
        tag.className = `cleanup-tag ${picked ? 'cleanup-tag--trash' : ''}`;
        tag.textContent = picked ? 'Trash' : `Blur ${Math.round(p.blurScore || 0)}`;
        card.appendChild(tag);

        const foot = document.createElement('div');
        foot.className = 'cleanup-foot';
        const sizeSpan = document.createElement('span');
        sizeSpan.textContent = formatBytes(p.size);
        const dateSpan = document.createElement('span');
        dateSpan.textContent = p.photoDate || '';
        foot.appendChild(sizeSpan);
        foot.appendChild(dateSpan);
        card.appendChild(foot);

        card.addEventListener('click', () => {
          if (state.cleanupSelectedHashes.has(norm)) state.cleanupSelectedHashes.delete(norm);
          else state.cleanupSelectedHashes.add(norm);
          renderCleanupStudio();
        });
        cards.appendChild(card);
      }
      gEl.appendChild(cards);
      box.appendChild(gEl);
    }
    updateCleanupTrashButton();
  }

  // ==================== LIGHTBOX ====================
  function applyLightboxZoomTransform() {
    const img = $('lbImage');
    if (!img) return;
    const zoomed = state.lightboxZoom > 1.01;
    img.classList.toggle('is-zoomed', zoomed);
    if (!zoomed) {
      state.lightboxZoom = 1;
      state.lightboxPanX = 0;
      state.lightboxPanY = 0;
      img.style.transform = '';
    } else {
      img.style.transform = `translate3d(${state.lightboxPanX}px, ${state.lightboxPanY}px, 0) scale(${state.lightboxZoom})`;
    }
  }

  function resetLightboxZoom() {
    state.lightboxZoom = 1;
    state.lightboxPanX = 0;
    state.lightboxPanY = 0;
    applyLightboxZoomTransform();
  }

  function renderLightboxInfoPanel(photo) {
    const list = $('lbInfoList');
    if (!list || !photo) return;
    const backupStatusText =
      photo.storageState === 'staged'
        ? 'Finishing Backup…'
        : photo.storageState === 'syncing'
          ? 'Saving to Cloud…'
          : photo.storageState === 'failed'
            ? 'Needs Retry'
            : 'Backed Up';
    const rows = [
      ['Filename', photo.originalName || '—'],
      ['Date', photo.takenAt ? new Date(photo.takenAt).toLocaleString() : photo.photoDate || 'Undated'],
      ['Full-Quality Size', formatBytes(photo.size)],
      ['Preview Size', photo.proxySize ? formatBytes(photo.proxySize) : photo.videoProxySize ? formatBytes(photo.videoProxySize) : 'None'],
      ['Camera', photo.cameraModel || '—'],
      ['Place', photo.locationLabel || (typeof photo.gpsLat === 'number' ? `${photo.gpsLat.toFixed(4)}, ${photo.gpsLng.toFixed(4)}` : '—')],
      ['Backup Status', backupStatusText],
    ];
    if (photo.hasDeviceProxy) {
      rows.splice(4, 0, ['Small Copy Size', photo.deviceProxySize ? formatBytes(photo.deviceProxySize) : 'Available']);
    }
    if (photo.width && photo.height) {
      rows.splice(3, 0, ['Resolution', `${photo.width} × ${photo.height}`]);
    }
    if (typeof photo.blurScore === 'number') {
      rows.push(['Sharpness', `${Math.round(photo.blurScore)} (${photo.blurScore < 35 ? 'Soft / Blurry' : 'Sharp'})`]);
    }
    if (photo.deletedAt) {
      rows.push(['Trashed', `${new Date(photo.deletedAt).toLocaleDateString()} (${photo.daysRemaining ?? 30}d left)`]);
    }
    list.innerHTML = '';
    for (const [label, value] of rows) {
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      dd.textContent = value;
      if (
        label === 'Place' &&
        typeof photo.gpsLat === 'number' &&
        typeof photo.gpsLng === 'number'
      ) {
        dd.appendChild(document.createElement('br'));
        const showOnMapBtn = document.createElement('button');
        showOnMapBtn.type = 'button';
        showOnMapBtn.className = 'lb-show-on-map-btn';
        showOnMapBtn.textContent = '📍 Show on Photo Map';
        showOnMapBtn.addEventListener('click', () => {
          jumpFromLightboxToPhotoMap(photo);
        });
        dd.appendChild(showOnMapBtn);
        const mapLink = document.createElement('a');
        mapLink.className = 'lb-maps-link';
        mapLink.href = getGoogleMapsLink(photo.gpsLat, photo.gpsLng);
        mapLink.target = '_blank';
        mapLink.rel = 'noopener noreferrer';
        mapLink.textContent = `Open in Google Maps (${photo.gpsLat.toFixed(4)}, ${photo.gpsLng.toFixed(4)}) ↗`;
        dd.appendChild(mapLink);
      }
      list.appendChild(dt);
      list.appendChild(dd);
    }

    const techLines = [
      `serverHash: ${photo.hash || '—'}`,
      `storageState: ${photo.storageState || 'synced'}`,
      `safeToDeleteLocal: ${photo.safeToDeleteLocal !== false}`,
      `hasDeviceProxy: ${Boolean(photo.hasDeviceProxy)}`,
    ];
    if (photo.isLivePhoto) {
      techLines.push(`isLivePhoto: true`);
      if (photo.pairedVideoHash) techLines.push(`pairedVideoHash: ${photo.pairedVideoHash}`);
    }
    if (photo.isMotionPhoto) {
      techLines.push(`isMotionPhoto: true`);
    }
    const existingTech = list.parentNode && list.parentNode.querySelector('.lb-tech-details-wrap');
    if (existingTech) existingTech.remove();
    const techWrap = document.createElement('div');
    techWrap.className = 'lb-tech-details-wrap';
    techWrap.appendChild(createTechnicalDetailsEl(techLines.join('\n')));
    list.insertAdjacentElement('afterend', techWrap);

    // Populate inline metadata edit form
    const dateInput = $('lbMetaDateInput');
    const locInput = $('lbMetaLocationInput');
    const latInput = $('lbMetaLatInput');
    const lngInput = $('lbMetaLngInput');
    const form = $('lbMetaEditForm');
    if (form) {
      form.dataset.hash = photo.hash || '';
      if (dateInput) {
        const isoDate =
          photo.photoDate && /^\d{4}-\d{2}-\d{2}$/.test(photo.photoDate)
            ? photo.photoDate
            : photo.takenAt && /^\d{4}-\d{2}-\d{2}/.test(photo.takenAt)
              ? photo.takenAt.slice(0, 10)
              : '';
        dateInput.value = isoDate;
      }
      if (locInput) locInput.value = photo.locationLabel || '';
      if (latInput) latInput.value = typeof photo.gpsLat === 'number' ? String(photo.gpsLat) : '';
      if (lngInput) lngInput.value = typeof photo.gpsLng === 'number' ? String(photo.gpsLng) : '';
    }
  }

  async function handleSaveLightboxMetadata(e) {
    e.preventDefault();
    const photo = state.visibleFlatPhotos[state.lightboxIndex];
    if (!photo) return;
    const saveBtn = $('lbMetaSaveBtn');
    const dateVal = ($('lbMetaDateInput')?.value || '').trim();
    const locVal = ($('lbMetaLocationInput')?.value || '').trim();
    const latRaw = ($('lbMetaLatInput')?.value || '').trim();
    const lngRaw = ($('lbMetaLngInput')?.value || '').trim();

    const payload = {
      locationLabel: locVal || null,
    };
    if (dateVal) {
      payload.photoDate = dateVal;
    }
    if (latRaw === '' && lngRaw === '') {
      if (typeof photo.gpsLat === 'number' || typeof photo.gpsLng === 'number') {
        payload.gpsLat = null;
        payload.gpsLng = null;
      }
    } else {
      const lat = Number(latRaw);
      const lng = Number(lngRaw);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
        showToast('Enter valid latitude (-90..90) and longitude (-180..180).', 'rose');
        return;
      }
      payload.gpsLat = lat;
      payload.gpsLng = lng;
    }

    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.textContent = 'Saving…';
    }
    try {
      const res = await apiFetch(`/api/photo/${encodeURIComponent(photo.hash)}/metadata`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.photo) {
        throw new Error(data.error || 'Could not save metadata');
      }
      const updated = data.photo;
      const syncList = (arr) => {
        if (!Array.isArray(arr)) return;
        for (let i = 0; i < arr.length; i++) {
          if (arr[i] && arr[i].hash && arr[i].hash.toLowerCase() === photo.hash.toLowerCase()) {
            arr[i] = { ...arr[i], ...updated };
          }
        }
      };
      syncList(state.photos);
      syncList(state.visibleFlatPhotos);
      syncList(state.favoritePhotos);
      syncList(state.protectedPhotos);
      syncList(state.activeAlbumPhotos);
      state.photosEtag = null;
      state.mapData = null;

      renderLightboxInfoPanel(state.visibleFlatPhotos[state.lightboxIndex] || updated);
      renderGallery();
      if (state.filterMedia === 'map') {
        loadPhotoMap({ rescan: false });
      }
      showToast('Saved photo date & place!', 'mint');
    } catch (err) {
      showToast(err.message || 'Could not save changes', 'rose');
    } finally {
      if (saveBtn) {
        saveBtn.disabled = false;
        saveBtn.textContent = 'Save Changes';
      }
    }
  }

  function cleanupLightboxMedia() {
    const img = $('lbImage');
    const vid = $('lbVideo');
    vid.pause();
    vid.removeAttribute('src');
    vid.load();
    vid.classList.add('hidden');
    img.classList.add('hidden');
    img.removeAttribute('src');
    resetLightboxZoom();
    $('lbDownloadBar').classList.add('hidden');
  }

  function updateSlideshowButtonUI() {
    const btn = $('lbSlideshowBtn');
    if (!btn) return;
    btn.classList.toggle('is-active', state.slideshowActive);
    btn.textContent = state.slideshowActive ? '⏸' : '▶';
    btn.setAttribute('aria-label', state.slideshowActive ? 'Pause slideshow' : 'Start slideshow');
    btn.title = state.slideshowActive ? 'Pause slideshow (S)' : 'Slideshow (S)';
  }

  function stopSlideshow() {
    clearTimeout(state.slideshowTimer);
    state.slideshowTimer = null;
    if (state.slideshowActive) {
      state.slideshowActive = false;
      updateSlideshowButtonUI();
    }
  }

  function scheduleSlideshowNext() {
    clearTimeout(state.slideshowTimer);
    state.slideshowTimer = null;
    if (!state.slideshowActive || $('lightbox').classList.contains('hidden')) return;
    if (state.visibleFlatPhotos.length <= 1) {
      stopSlideshow();
      return;
    }
    const photo = state.visibleFlatPhotos[state.lightboxIndex];
    const isVid = Boolean(photo && isVideoPhoto(photo));
    if (isVid) {
      // Wait for the video to finish playing before advancing
      const vid = $('lbVideo');
      vid.onended = () => {
        if (!state.slideshowActive) return;
        state.lightboxIndex = (state.lightboxIndex + 1) % state.visibleFlatPhotos.length;
        state.lightboxVideoOriginal = false;
        renderLightboxItem();
      };
      if (vid.paused) {
        vid.play().catch(() => {
          // Autoplay blocked -> fall back to 4s timer so slideshow doesn't freeze
          state.slideshowTimer = setTimeout(() => {
            if (!state.slideshowActive) return;
            state.lightboxIndex = (state.lightboxIndex + 1) % state.visibleFlatPhotos.length;
            state.lightboxVideoOriginal = false;
            renderLightboxItem();
          }, 4000);
        });
      }
      return;
    }
    state.slideshowTimer = setTimeout(() => {
      if (!state.slideshowActive || $('lightbox').classList.contains('hidden')) return;
      state.lightboxIndex = (state.lightboxIndex + 1) % state.visibleFlatPhotos.length;
      state.lightboxVideoOriginal = false;
      renderLightboxItem();
    }, 4000);
  }

  function startSlideshow() {
    if (state.visibleFlatPhotos.length <= 1) {
      showToast('Need at least 2 items for a slideshow.', 'amber');
      return;
    }
    state.slideshowActive = true;
    updateSlideshowButtonUI();
    scheduleSlideshowNext();
  }

  function toggleSlideshow() {
    if (state.slideshowActive) stopSlideshow();
    else startSlideshow();
  }

  function updateLightboxVideoQualityBtn(photo, isVid) {
    const btn = $('lbQualityBtn');
    if (!btn) return;
    const canToggle = Boolean(isVid && photo && photo.hasVideoProxy);
    btn.classList.toggle('hidden', !canToggle);
    if (!canToggle) return;
    btn.classList.toggle('is-original', state.lightboxVideoOriginal);
    btn.textContent = state.lightboxVideoOriginal ? 'Full Quality' : 'Fast HD';
    btn.title = state.lightboxVideoOriginal
      ? 'Playing Full Quality · Click for Fast HD (Q)'
      : 'Playing Fast HD · Click for Full Quality (Q)';
  }

  function toggleLightboxVideoQuality() {
    const photo = state.visibleFlatPhotos[state.lightboxIndex];
    if (!photo || !isVideoPhoto(photo) || !photo.hasVideoProxy) return;
    const vid = $('lbVideo');
    const resumeTime = Number.isFinite(vid.currentTime) ? vid.currentTime : 0;
    const wasPlaying = !vid.paused;

    state.lightboxVideoOriginal = !state.lightboxVideoOriginal;
    updateLightboxVideoQualityBtn(photo, true);

    const nextUrl = mediaUrlWithAuth(
      state.lightboxVideoOriginal
        ? `/api/photo/${encodeURIComponent(photo.hash)}`
        : `/api/photo/${encodeURIComponent(photo.hash)}/video-proxy`
    );
    const spinner = $('lbSpinner');
    spinner.classList.remove('hidden');
    $('lbSpinnerText').textContent = state.lightboxVideoOriginal
      ? 'Switching to Full Quality…'
      : 'Switching to Fast HD…';

    vid.onloadedmetadata = () => {
      if (resumeTime > 0 && Number.isFinite(vid.duration) && resumeTime < vid.duration) {
        try {
          vid.currentTime = resumeTime;
        } catch {
          // ignore seek errors on non-seekable streams
        }
      }
      if (wasPlaying) {
        vid.play().catch(() => {});
      }
    };
    vid.onloadeddata = () => {
      spinner.classList.add('hidden');
      vid.classList.remove('hidden');
    };
    vid.src = nextUrl;
    vid.load();
    showToast(
      state.lightboxVideoOriginal ? 'Switched to Full Quality video' : 'Switched to Fast HD',
      'mint'
    );
  }

  function openLightbox(index) {
    if (index < 0 || index >= state.visibleFlatPhotos.length) return;
    stopSlideshow();
    state.lightboxIndex = index;
    state.lightboxVideoOriginal = false;
    $('lightbox').classList.remove('hidden', 'is-immersive');
    $('lbInfoPanel').classList.add('hidden');
    document.body.style.overflow = 'hidden';
    renderLightboxItem();
  }

  function closeLightbox() {
    stopSlideshow();
    state.lightboxVideoOriginal = false;
    cleanupLightboxMedia();
    $('lightbox').classList.add('hidden', 'is-immersive');
    $('lbInfoPanel').classList.add('hidden');
    document.body.style.overflow = '';
    state.lightboxIndex = -1;
  }

  async function renderLightboxItem() {
    const photo = state.visibleFlatPhotos[state.lightboxIndex];
    if (!photo) return;
    cleanupLightboxMedia();

    const isVid = isVideoPhoto(photo);
    const isTrash = state.filterMedia === 'trash' || Boolean(photo.deletedAt);
    $('lbFilename').textContent = photo.originalName || photo.hash.slice(0, 12);
    const dateStr = photo.photoDate || (photo.uploadedAt || '').slice(0, 10) || 'Undated';
    $('lbMeta').textContent = `${dateStr} · Original ${formatBytes(photo.size)}`;

    $('lbPrevBtn').disabled = state.lightboxIndex <= 0;
    $('lbNextBtn').disabled = state.lightboxIndex >= state.visibleFlatPhotos.length - 1;

    const favBtn = $('lbFavBtn');
    favBtn.classList.toggle('hidden', isTrash);
    favBtn.classList.toggle('is-fav', Boolean(photo.isFavorite));
    favBtn.textContent = photo.isFavorite ? '♥' : '♡';
    updateLightboxVideoQualityBtn(photo, isVid);
    updateSlideshowButtonUI();

    const badges = $('lbBadges');
    badges.textContent = '';
    const appendBadge = (text, variant) => {
      const span = document.createElement('span');
      span.className = `mini-badge mini-badge--${variant}`;
      span.textContent = text;
      badges.appendChild(span);
    };
    if (isVid) {
      appendBadge('Video', 'orange');
    }
    if (photo.isLivePhoto) {
      appendBadge('Live Photo', 'orange');
    }
    if (photo.isMotionPhoto) {
      appendBadge('Motion Photo', 'orange');
    }
    if (photo.isFavorite) {
      appendBadge('♥ Favorite', 'orange');
    }
    if (photo.keepOriginalOnDevice) {
      appendBadge('Full Quality', 'mint');
    }
    if (photo.proxySize) {
      appendBadge(`Small Copy ${formatBytes(photo.proxySize)}`, 'amber');
    }
    const syncState = String(photo.storageState || '').toLowerCase();
    if (photo.safeToDeleteLocal === false || syncState === 'staged' || syncState === 'syncing' || syncState === 'failed') {
      if (syncState === 'failed') {
        appendBadge('Needs Retry', 'rose');
      } else if (syncState === 'syncing') {
        appendBadge('Saving to Cloud…', 'amber');
      } else {
        appendBadge('Finishing Backup…', 'amber');
      }
    }

    $('lbProtectBtn').classList.toggle('hidden', isTrash);
    $('lbShareBtn').classList.toggle('hidden', isTrash);
    $('lbAlbumBtn').classList.toggle('hidden', isTrash);
    $('lbRestoreBtn').classList.toggle('hidden', !isTrash);
    if ($('lbDownloadSmallBtn')) {
      $('lbDownloadSmallBtn').classList.toggle('hidden', isTrash || (!photo.hasProxy && !photo.hasDeviceProxy && !photo.proxySize));
    }
    $('lbProtectBtn').textContent = photo.keepOriginalOnDevice ? 'Allow Shrinking' : 'Keep Full Quality';
    $('lbDeleteBtn').textContent = isTrash ? 'Delete Permanently' : 'Move to Trash';
    renderLightboxInfoPanel(photo);

    const spinner = $('lbSpinner');
    spinner.classList.remove('hidden');
    $('lbSpinnerText').textContent = isVid ? 'Loading video…' : 'Loading photo…';

    if (isVid) {
      const vid = $('lbVideo');
      const useProxy = Boolean(photo.hasVideoProxy) && !state.lightboxVideoOriginal;
      const primarySrc = mediaUrlWithAuth(
        useProxy
          ? `/api/photo/${encodeURIComponent(photo.hash)}/video-proxy`
          : `/api/photo/${encodeURIComponent(photo.hash)}`
      );
      vid.onended = null;
      vid.src = primarySrc;
      vid.onloadeddata = () => {
        spinner.classList.add('hidden');
        vid.classList.remove('hidden');
        if (state.slideshowActive) scheduleSlideshowNext();
      };
      vid.onerror = () => {
        if (useProxy) {
          vid.onerror = () => {
            spinner.classList.add('hidden');
            showToast('Could not play video in browser. Use Original download.', 'rose');
            if (state.slideshowActive) scheduleSlideshowNext();
          };
          vid.src = mediaUrlWithAuth(`/api/photo/${encodeURIComponent(photo.hash)}`);
        } else {
          spinner.classList.add('hidden');
          showToast('Video codec not playable in browser — tap Original to download.', 'amber');
          if (state.slideshowActive) scheduleSlideshowNext();
        }
      };
      preloadAdjacentLightboxItems(state.lightboxIndex);
      return;
    }

    // Progressive Lightbox: immediately display the cached grid thumbnail (0ms, zero spinner flash!)
    // while fetching the full 1440px-1920px proxy in the background and swapping seamlessly.
    const img = $('lbImage');
    const cachedFullUrl = lbPreviewCache.get(photo.hash) || null;
    const cachedGridThumb = !cachedFullUrl ? thumbUrlCache.get(photo.hash) || null : null;
    if (cachedGridThumb) {
      img.src = cachedGridThumb;
      img.classList.remove('hidden');
      spinner.classList.add('hidden');
    }

    try {
      const objUrl = await fetchLightboxPreviewCached(photo.hash);
      if (!objUrl) throw new Error('Preview unavailable');
      if (state.visibleFlatPhotos[state.lightboxIndex]?.hash !== photo.hash) return;
      img.src = objUrl;
      if (img.complete && img.naturalWidth > 0) {
        spinner.classList.add('hidden');
        img.classList.remove('hidden');
      } else {
        img.onload = () => {
          spinner.classList.add('hidden');
          img.classList.remove('hidden');
        };
        img.onerror = () => {
          if (lbPreviewCache.get(photo.hash) === objUrl) {
            lbPreviewCache.delete(photo.hash);
            URL.revokeObjectURL(objUrl);
          }
          spinner.classList.add('hidden');
          if (cachedGridThumb) {
            img.src = cachedGridThumb;
            img.classList.remove('hidden');
          } else {
            showToast('Preview format not supported by this browser — tap Original to download.', 'amber');
          }
        };
      }
      preloadAdjacentLightboxItems(state.lightboxIndex);
      if (state.slideshowActive) scheduleSlideshowNext();
    } catch {
      spinner.classList.add('hidden');
      if (!cachedGridThumb) {
        showToast('Preview not available — tap Original to download.', 'amber');
      }
      if (state.slideshowActive) scheduleSlideshowNext();
    }
  }

  async function toggleLightboxFavorite() {
    const photo = state.visibleFlatPhotos[state.lightboxIndex];
    if (!photo) return;
    const nextFav = !photo.isFavorite;
    try {
      const res = await apiFetch(`/api/photo/${encodeURIComponent(photo.hash)}/favorite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isFavorite: nextFav }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not update favorite');
      photo.isFavorite = nextFav;
      const norm = String(photo.hash || '').toLowerCase();
      for (const list of [state.photos, state.protectedPhotos, state.activeAlbumPhotos]) {
        for (const p of list) {
          if (String(p.hash || '').toLowerCase() === norm) p.isFavorite = nextFav;
        }
      }
      if (nextFav) {
        if (!state.favoritePhotos.some((p) => String(p.hash || '').toLowerCase() === norm)) {
          state.favoritePhotos.unshift({ ...(data.photo || photo), isFavorite: true });
        }
        state.favoriteCount =
          typeof data.favoriteCount === 'number'
            ? data.favoriteCount
            : state.favoriteLoadedOnce
              ? state.favoritePhotos.length
              : state.favoriteCount + 1;
      } else {
        state.favoritePhotos = state.favoritePhotos.filter(
          (p) => String(p.hash || '').toLowerCase() !== norm
        );
        state.favoriteCount =
          typeof data.favoriteCount === 'number'
            ? data.favoriteCount
            : state.favoriteLoadedOnce
              ? state.favoritePhotos.length
              : Math.max(0, state.favoriteCount - 1);
      }
      applyServerCategoryCounts(data);
      state.photosEtag = null;
      updateFavoriteBadge();
      const favBtn = $('lbFavBtn');
      favBtn.classList.toggle('is-fav', nextFav);
      favBtn.textContent = nextFav ? '♥' : '♡';
      if (state.filterMedia === 'favorite' && !nextFav) {
        closeLightbox();
      }
      renderGallery();
      showToast(nextFav ? 'Added to Favorites ♥' : 'Removed from Favorites', 'mint');
    } catch (err) {
      showToast(err.message || 'Could not update favorite', 'rose');
    }
  }

  function parseDispositionFilename(header) {
    if (!header || typeof header !== 'string') return '';
    const utf8Match = header.match(/filename\*=UTF-8''([^;\r\n]+)/i);
    if (utf8Match && utf8Match[1]) {
      try {
        return decodeURIComponent(utf8Match[1].trim().replace(/^["']|["']$/g, ''));
      } catch {
        return utf8Match[1].trim().replace(/^["']|["']$/g, '');
      }
    }
    const asciiMatch = header.match(/filename="?([^";\r\n]+)"?/i);
    return asciiMatch && asciiMatch[1] ? asciiMatch[1].trim() : '';
  }

  async function downloadLightboxOriginal() {
    const photo = state.visibleFlatPhotos[state.lightboxIndex];
    if (!photo) return;
    const dlBtn = $('lbDownloadBtn');
    if (dlBtn && dlBtn.disabled) return;
    if (dlBtn) dlBtn.disabled = true;
    const dlBar = $('lbDownloadBar');
    const dlFill = $('lbDownloadFill');
    const dlText = $('lbDownloadText');
    dlBar.classList.remove('hidden');
    dlFill.style.width = '4%';
    dlText.textContent = `Fetching ${photo.originalName}…`;

    try {
      const res = await apiFetch(`/api/photo/${encodeURIComponent(photo.hash)}?download=1`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);

      const total = Number(res.headers.get('Content-Length')) || Number(photo.size) || 0;
      let blob;
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const chunks = [];
        let received = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            chunks.push(value);
            received += value.byteLength;
            if (total > 0) {
              const pct = Math.min(100, Math.round((received / total) * 100));
              dlFill.style.width = `${pct}%`;
              dlText.textContent = `${formatBytes(received)} / ${formatBytes(total)} (${pct}%)`;
            } else {
              dlText.textContent = `Downloaded ${formatBytes(received)}…`;
            }
          }
        }
        blob = new Blob(chunks, { type: res.headers.get('Content-Type') || 'application/octet-stream' });
      } else {
        blob = await res.blob();
      }

      dlFill.style.width = '100%';
      const resolvedFilename =
        parseDispositionFilename(res.headers.get('Content-Disposition')) ||
        photo.originalName ||
        `${photo.hash.slice(0, 12)}.bin`;
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = resolvedFilename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
      showToast(`Downloaded ${resolvedFilename}`, 'mint');
    } catch (err) {
      showToast(`Download failed: ${err.message}`, 'rose');
    } finally {
      if (dlBtn) dlBtn.disabled = false;
      setTimeout(() => dlBar.classList.add('hidden'), 900);
    }
  }

  async function toggleLightboxProtect() {
    const photo = state.visibleFlatPhotos[state.lightboxIndex];
    if (!photo) return;
    const nextProtected = !photo.keepOriginalOnDevice;
    try {
      const res = await apiFetch(`/api/photo/${encodeURIComponent(photo.hash)}/protect-original`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keepOriginalOnDevice: nextProtected }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Update failed');
      photo.keepOriginalOnDevice = nextProtected;
      const norm = String(photo.hash || '').toLowerCase();
      state.protectedLoadSeq += 1;
      applyProtectedDeltaLocally([norm], data.photo ? [data.photo] : [photo], nextProtected, data);
      updateProtectedBannerUI();
      if (state.filterMedia === 'protected' && !nextProtected) {
        closeLightbox();
      } else {
        renderLightboxItem();
      }
      renderGallery();
      showToast(
        nextProtected
          ? 'Protected from auto re-compression'
          : 'Updated — your phone can now shrink this photo to save space.',
        'mint'
      );
    } catch (err) {
      showToast(err.message || 'Could not update protection', 'rose');
    }
  }

  // ==================== INTERACTIVE SHOWCASE CONTROLS ====================
  function initShowcaseInteractions() {
    const platformData = {
      ios: {
        title: 'iPhone Auto Backup',
        sub: 'Backs up quietly · Even when locked',
        share: 'Send Full Quality',
      },
      android: {
        title: 'Android Auto Backup',
        sub: 'Fast automatic backup in the background',
        share: 'Send Full Quality',
      },
    };

    document.querySelectorAll('[data-platform]').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('[data-platform]').forEach((b) => {
          const active = b === btn;
          b.classList.toggle('is-active', active);
          b.setAttribute('aria-selected', String(active));
        });
        const info = platformData[btn.dataset.platform] || platformData.ios;
        $('mockPlatformTitle').textContent = info.title;
        $('mockPlatformSub').textContent = info.sub;
        $('mockShareBadge').textContent = info.share;
      });
    });

    const presetStats = {
      smallest: { size: '7.6 GB', pct: 6, note: '~94% freed · Originals safe on server' },
      balance: { size: '11.5 GB', pct: 9, note: '~91% freed · Originals safe on server' },
      high: { size: '21.8 GB', pct: 17, note: '~83% freed · Crisp previews + safe originals' },
    };

    document.querySelectorAll('#savingsPresetPills .q-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#savingsPresetPills .q-pill').forEach((b) => b.classList.remove('is-active'));
        btn.classList.add('is-active');
        const info = presetStats[btn.dataset.preset] || presetStats.balance;
        $('savingsResultText').textContent = info.size;
        $('savingsFillBar').style.width = `${info.pct}%`;
        $('savingsSavedBadge').textContent = info.note;
      });
    });

    // Scroll reveal animation
    const revealObs = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) {
            e.target.classList.add('is-visible');
            revealObs.unobserve(e.target);
          }
        }
      },
      { threshold: 0.1 }
    );
    document.querySelectorAll('.reveal').forEach((el) => revealObs.observe(el));
  }

  // ==================== INVISIBLE WHOLE-PAGE DRAG & DROP UPLOAD ====================
  const MEDIA_UPLOAD_EXTS = new Set([
    'jpg', 'jpeg', 'png', 'heic', 'heif', 'webp', 'gif', 'bmp', 'tif', 'tiff', 'avif',
    'dng', 'raw', 'cr2', 'nef', 'arw',
    'mov', 'mp4', 'm4v', '3gp', 'avi', 'mkv', 'webm',
  ]);
  const SMALL_UPLOAD_CONCURRENCY = 3; // <= 50 MB via POST /api/upload
  const LARGE_UPLOAD_CONCURRENCY = 2; // > 50 MB via /api/upload/chunked/*
  const HASH_CONCURRENCY = 2;
  const CHECK_HASHES_BATCH_SIZE = 100;
  const UPLOAD_RETRY_DELAYS_MS = [2000, 4000, 8000];
  const CLIENT_HASH_MAX_BYTES = 120 * 1024 * 1024; // 120 MB browser SubtleCrypto pre-check cap

  const uploadState = {
    queue: [],
    activeXhrs: new Set(),
    activeChunkUploadIds: new Set(),
    inFlightBytes: new Map(),
    hashByFile: new WeakMap(),
    isRunning: false,
    cancelled: false,
    quotaExceeded: false,
    phase: '',
    hashedCount: 0,
    hashingTotal: 0,
    totalCount: 0,
    completedCount: 0,
    uploadedCount: 0,
    duplicateCount: 0,
    skippedProxyCount: 0,
    failedCount: 0,
    failedFiles: [],
    startedAtMs: 0,
    totalBytes: 0,
    completedBytes: 0,
    currentFilename: '',
    currentDetail: '',
    hideTimer: null,
  };

  async function runWithConcurrency(items, limit, worker) {
    if (!Array.isArray(items) || items.length === 0) return [];
    const cap = Math.max(1, Math.min(Number(limit) || 1, items.length));
    const results = new Array(items.length);
    let cursor = 0;
    const runWorker = async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= items.length) break;
        results[idx] = await worker(items[idx], idx);
      }
    };
    const pool = [];
    for (let i = 0; i < cap; i++) pool.push(runWorker());
    await Promise.all(pool);
    return results;
  }

  function formatDurationShort(totalSeconds) {
    const s = Math.max(0, Math.round(Number(totalSeconds) || 0));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const remS = s % 60;
    if (m < 60) return `${m}m ${String(remS).padStart(2, '0')}s`;
    const h = Math.floor(m / 60);
    const remM = m % 60;
    return `${h}h ${String(remM).padStart(2, '0')}m`;
  }

  function loadChunkResumeMap() {
    try {
      return JSON.parse(localStorage.getItem(CHUNK_RESUME_KEY) || '{}') || {};
    } catch {
      return {};
    }
  }

  function saveChunkResumeId(fileKey, uploadId) {
    try {
      const map = loadChunkResumeMap();
      if (uploadId) map[fileKey] = { uploadId, ts: Date.now() };
      else delete map[fileKey];
      localStorage.setItem(CHUNK_RESUME_KEY, JSON.stringify(map));
    } catch {
      // ignore storage errors
    }
  }

  function isSupportedMediaFile(file) {
    if (!file || !file.name || file.size <= 0) return false;
    if (file.name.startsWith('.') || /^thumbs\.db$/i.test(file.name)) return false;
    const type = String(file.type || '').toLowerCase();
    if (type.startsWith('image/') || type.startsWith('video/')) return true;
    const dot = file.name.lastIndexOf('.');
    if (dot < 0) return false;
    return MEDIA_UPLOAD_EXTS.has(file.name.slice(dot + 1).toLowerCase());
  }

  function readAllDirectoryEntries(dirReader) {
    return new Promise((resolve) => {
      const all = [];
      const readNext = () => {
        dirReader.readEntries(
          (batch) => {
            if (!batch || batch.length === 0) {
              resolve(all);
            } else {
              all.push(...batch);
              readNext();
            }
          },
          () => resolve(all)
        );
      };
      readNext();
    });
  }

  async function collectFilesFromEntry(entry) {
    if (!entry) return [];
    if (entry.isFile) {
      return new Promise((resolve) => {
        entry.file(
          (f) => resolve(f ? [f] : []),
          () => resolve([])
        );
      });
    }
    if (entry.isDirectory) {
      const entries = await readAllDirectoryEntries(entry.createReader());
      const out = [];
      for (const child of entries) {
        const nested = await collectFilesFromEntry(child);
        out.push(...nested);
      }
      return out;
    }
    return [];
  }

  async function extractDroppedFiles(dataTransfer) {
    if (!dataTransfer) return [];
    const items = dataTransfer.items ? Array.from(dataTransfer.items) : [];
    const entries = [];
    for (const item of items) {
      if (item && item.kind === 'file' && typeof item.webkitGetAsEntry === 'function') {
        const entry = item.webkitGetAsEntry();
        if (entry) entries.push(entry);
      }
    }
    if (entries.length > 0) {
      const collected = [];
      for (const entry of entries) {
        const files = await collectFilesFromEntry(entry);
        collected.push(...files);
      }
      if (collected.length > 0) return collected;
    }
    return dataTransfer.files ? Array.from(dataTransfer.files) : [];
  }

  async function computeFileSha256Hex(file) {
    if (!file) return '';
    if (uploadState.hashByFile.has(file)) {
      return uploadState.hashByFile.get(file);
    }
    if (!window.crypto || !window.crypto.subtle || file.size > CLIENT_HASH_MAX_BYTES) {
      return '';
    }
    try {
      const buf = await file.arrayBuffer();
      const digest = await window.crypto.subtle.digest('SHA-256', buf);
      const hex = Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
      uploadState.hashByFile.set(file, hex);
      return hex;
    } catch {
      return '';
    }
  }

  function renderUploadWorkerList() {
    const listEl = $('uploadWorkerList');
    if (!listEl) return;
    if (!uploadState.isRunning || uploadState.inFlightBytes.size === 0) {
      listEl.classList.add('hidden');
      listEl.textContent = '';
      return;
    }
    listEl.classList.remove('hidden');
    const frag = document.createDocumentFragment();
    for (const [file, loaded] of uploadState.inFlightBytes.entries()) {
      const size = Math.max(1, Number(file.size) || 1);
      const filePct = Math.min(100, Math.round((Math.min(size, Number(loaded) || 0) / size) * 100));

      const row = document.createElement('div');
      row.className = 'upload-worker-row';

      const meta = document.createElement('div');
      meta.className = 'upload-worker-meta';

      const nameEl = document.createElement('span');
      nameEl.className = 'upload-worker-name';
      nameEl.textContent = file.name || 'file';

      const pctEl = document.createElement('span');
      pctEl.textContent = `${filePct}%`;

      meta.appendChild(nameEl);
      meta.appendChild(pctEl);

      const track = document.createElement('div');
      track.className = 'upload-worker-track';

      const fill = document.createElement('div');
      fill.className = 'upload-worker-fill';
      fill.style.width = `${Math.max(2, filePct)}%`;
      track.appendChild(fill);

      row.appendChild(meta);
      row.appendChild(track);
      frag.appendChild(row);
    }
    listEl.textContent = '';
    listEl.appendChild(frag);
  }

  function renderUploadTray() {
    const tray = $('uploadTray');
    if (!tray) return;
    tray.classList.remove('hidden');

    let inFlightLoaded = 0;
    for (const v of uploadState.inFlightBytes.values()) inFlightLoaded += v;
    const loadedBytes = Math.min(uploadState.totalBytes, uploadState.completedBytes + inFlightLoaded);
    const pct =
      uploadState.totalBytes > 0
        ? Math.min(100, Math.round((loadedBytes / uploadState.totalBytes) * 100))
        : uploadState.totalCount > 0
          ? Math.min(100, Math.round((uploadState.completedCount / uploadState.totalCount) * 100))
          : 0;

    $('uploadTrayFill').style.width = `${Math.max(3, pct)}%`;

    const retryBtn = $('uploadRetryBtn');
    const cancelBtn = $('uploadCancelBtn');

    if (uploadState.isRunning) {
      const skippedTotal = uploadState.duplicateCount + (uploadState.skippedProxyCount || 0);
      const statusBits = [];
      if (skippedTotal > 0) statusBits.push(`${skippedTotal} skipped`);
      if (uploadState.failedCount > 0) statusBits.push(`${uploadState.failedCount} failed`);
      const suffix = statusBits.length > 0 ? ` (${statusBits.join(', ')})` : '';

      if (uploadState.phase === 'hashing') {
        $('uploadTrayTitle').textContent =
          `Checking ${uploadState.hashedCount} / ${uploadState.hashingTotal} for duplicates…`;
        $('uploadTraySub').textContent =
          uploadState.currentFilename || 'Computing SHA-256 hashes before uploading';
      } else {
        $('uploadTrayTitle').textContent =
          `Uploaded ${uploadState.uploadedCount} / ${uploadState.totalCount}${suffix}`;
        const elapsedSec = uploadState.startedAtMs
          ? Math.max(0.5, (Date.now() - uploadState.startedAtMs) / 1000)
          : 0;
        const speedBps = elapsedSec >= 0.8 && loadedBytes > 0 ? loadedBytes / elapsedSec : 0;
        const remBytes = Math.max(0, uploadState.totalBytes - loadedBytes);
        const speedPart = speedBps > 1024 ? `${formatBytes(speedBps)}/s` : '';
        const etaPart =
          speedBps > 4096 && remBytes > 0 ? `~${formatDurationShort(remBytes / speedBps)} left` : '';
        const metaParts = [
          uploadState.currentFilename || '',
          speedPart,
          etaPart,
          `${formatBytes(loadedBytes)} / ${formatBytes(uploadState.totalBytes)}`,
        ].filter(Boolean);
        $('uploadTraySub').textContent = metaParts.join(' · ');
      }
      if (retryBtn) retryBtn.classList.add('hidden');
      if (cancelBtn) {
        cancelBtn.textContent = 'Cancel';
        cancelBtn.classList.remove('hidden');
      }
    } else {
      const failedLen = Array.isArray(uploadState.failedFiles) ? uploadState.failedFiles.length : 0;
      if (retryBtn) {
        retryBtn.classList.toggle('hidden', failedLen === 0);
        if (failedLen > 0) {
          retryBtn.textContent = `Retry Failed (${failedLen})`;
        }
      }
      if (cancelBtn) {
        if (failedLen > 0) {
          cancelBtn.textContent = 'Dismiss';
          cancelBtn.classList.remove('hidden');
        } else {
          cancelBtn.classList.add('hidden');
        }
      }
    }
    renderUploadWorkerList();
  }

  function getUploadRetryDelayMs(attempt, rawHeader = null, data = null) {
    const expMs = UPLOAD_RETRY_DELAYS_MS[Math.min(attempt, UPLOAD_RETRY_DELAYS_MS.length - 1)] || 8000;
    const fromHeader = Number(rawHeader);
    const fromBody = data && Number(data.retryAfterSeconds);
    const serverSec =
      Number.isFinite(fromHeader) && fromHeader > 0
        ? fromHeader
        : Number.isFinite(fromBody) && fromBody > 0
          ? fromBody
          : 0;
    const serverMs = serverSec > 0 ? Math.round(serverSec * 1000) : 0;
    return Math.min(30_000, Math.max(expMs, serverMs));
  }

  function isRetryableUploadStatus(status) {
    return status === 429 || (status >= 500 && status !== 507);
  }

  async function sleepAbortableUpload(ms) {
    const deadline = Date.now() + ms;
    while (!uploadState.cancelled && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, Math.min(200, Math.max(20, deadline - Date.now()))));
    }
    if (uploadState.cancelled) {
      const err = new Error('Cancelled');
      err.isAbort = true;
      throw err;
    }
  }

  async function apiFetchUploadWithBackoff(urlPath, options = {}, label = '') {
    let lastRes = null;
    let lastErr = null;
    for (let attempt = 0; attempt <= UPLOAD_RETRY_DELAYS_MS.length; attempt++) {
      if (uploadState.cancelled) {
        const err = new Error('Cancelled');
        err.isAbort = true;
        throw err;
      }
      try {
        const res = await apiFetch(urlPath, options);
        lastRes = res;
        if (isRetryableUploadStatus(res.status) && attempt < UPLOAD_RETRY_DELAYS_MS.length) {
          const bodyData = await res.clone().json().catch(() => ({}));
          const waitMs = getUploadRetryDelayMs(attempt, res.headers.get('Retry-After'), bodyData);
          if (label) {
            uploadState.currentFilename = `${label} (retrying in ${Math.ceil(waitMs / 1000)}s…)`;
            renderUploadTray();
          }
          await sleepAbortableUpload(waitMs);
          continue;
        }
        return res;
      } catch (err) {
        if (err && (err.isAbort || err.isUnauthorized)) throw err;
        lastErr = err;
        if (attempt < UPLOAD_RETRY_DELAYS_MS.length) {
          const waitMs = getUploadRetryDelayMs(attempt);
          if (label) {
            uploadState.currentFilename = `${label} (retrying in ${Math.ceil(waitMs / 1000)}s…)`;
            renderUploadTray();
          }
          await sleepAbortableUpload(waitMs);
          continue;
        }
        throw lastErr;
      }
    }
    return lastRes;
  }

  function sendUploadOnce(file, sha256, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      uploadState.activeXhrs.add(xhr);

      xhr.open('POST', apiUrlFor('/api/upload'), true);
      const token = state.session && state.session.token;
      if (token) {
        xhr.setRequestHeader('Authorization', `Bearer ${token}`);
      }
      xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
      xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name));
      xhr.setRequestHeader('X-Upload-Source', 'web');
      if (file.lastModified) {
        xhr.setRequestHeader('X-Created-At', new Date(file.lastModified).toISOString());
      }
      if (sha256) {
        xhr.setRequestHeader('X-File-Sha256', sha256);
      }

      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && typeof onProgress === 'function') {
          onProgress(ev.loaded);
        }
      };

      const cleanup = () => uploadState.activeXhrs.delete(xhr);

      xhr.onload = () => {
        cleanup();
        let data = {};
        try {
          data = JSON.parse(xhr.responseText || '{}');
        } catch {
          data = {};
        }
        resolve({
          status: xhr.status,
          ok: xhr.status >= 200 && xhr.status < 300,
          retryAfter: xhr.getResponseHeader('Retry-After'),
          data,
        });
      };
      xhr.onerror = () => {
        cleanup();
        if (state.directNodeActive) {
          state.directNodeActive = false;
          state.directNodeUrl = null;
        }
        reject(new Error('Network error during upload'));
      };
      xhr.onabort = () => {
        cleanup();
        const err = new Error('Cancelled');
        err.isAbort = true;
        reject(err);
      };

      xhr.send(file);
    });
  }

  async function uploadFileWithProgress(file, sha256, onProgress) {
    let lastRes = null;
    let lastErr = null;
    for (let attempt = 0; attempt <= UPLOAD_RETRY_DELAYS_MS.length; attempt++) {
      if (uploadState.cancelled) {
        const err = new Error('Cancelled');
        err.isAbort = true;
        throw err;
      }
      try {
        const res = await sendUploadOnce(file, sha256, onProgress);
        lastRes = res;
        if (isRetryableUploadStatus(res.status) && attempt < UPLOAD_RETRY_DELAYS_MS.length) {
          const waitMs = getUploadRetryDelayMs(attempt, res.retryAfter, res.data);
          if (typeof onProgress === 'function') onProgress(0);
          uploadState.currentFilename = `${file.name} (retrying in ${Math.ceil(waitMs / 1000)}s…)`;
          renderUploadTray();
          await sleepAbortableUpload(waitMs);
          uploadState.currentFilename = file.name;
          renderUploadTray();
          continue;
        }
        return res;
      } catch (err) {
        if (err && err.isAbort) throw err;
        lastErr = err;
        if (attempt < UPLOAD_RETRY_DELAYS_MS.length) {
          const waitMs = getUploadRetryDelayMs(attempt);
          if (typeof onProgress === 'function') onProgress(0);
          uploadState.currentFilename = `${file.name} (retrying in ${Math.ceil(waitMs / 1000)}s…)`;
          renderUploadTray();
          await sleepAbortableUpload(waitMs);
          uploadState.currentFilename = file.name;
          renderUploadTray();
          continue;
        }
        throw lastErr;
      }
    }
    return lastRes;
  }

  async function uploadFileChunkedResumable(file, sha256, onProgress) {
    const fileKey = `${file.name}|${file.size}|${file.lastModified || 0}`;
    const resumeEntry = loadChunkResumeMap()[fileKey];
    const resumeUploadId = resumeEntry && resumeEntry.uploadId ? resumeEntry.uploadId : null;

    const initRes = await apiFetchUploadWithBackoff(
      '/api/upload/chunked/init',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fileName: file.name,
          mimeType: file.type || 'application/octet-stream',
          fileSize: file.size,
          chunkSize: CHUNK_SIZE_BYTES,
          expectedHash: sha256 || '',
          createdAt: file.lastModified ? new Date(file.lastModified).toISOString() : '',
          resumeUploadId,
        }),
      },
      file.name
    );
    const initData = await initRes.json().catch(() => ({}));
    if (!initRes.ok || !initData.success) {
      return { status: initRes.status, ok: false, data: initData };
    }
    if (initData.alreadyExists) {
      saveChunkResumeId(fileKey, null);
      if (typeof onProgress === 'function') onProgress(file.size);
      return { status: 200, ok: true, data: initData };
    }

    const { uploadId, chunkSize, totalChunks } = initData;
    const uploadedSet = new Set(Array.isArray(initData.uploadedChunks) ? initData.uploadedChunks : []);
    saveChunkResumeId(fileKey, uploadId);
    uploadState.activeChunkUploadIds.add(uploadId);

    const chunkProgress = new Map();
    for (const idx of uploadedSet) {
      const start = idx * chunkSize;
      const end = Math.min(file.size, start + chunkSize);
      chunkProgress.set(idx, end - start);
    }
    const emitTotal = () => {
      let sum = 0;
      for (const v of chunkProgress.values()) sum += v;
      if (typeof onProgress === 'function') onProgress(Math.min(file.size, sum));
    };
    emitTotal();

    const pendingIndices = [];
    for (let i = 0; i < totalChunks; i++) {
      if (!uploadedSet.has(i)) pendingIndices.push(i);
    }

    const sendPartOnce = (idx, blob) =>
      new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        uploadState.activeXhrs.add(xhr);
        xhr.open('PUT', apiUrlFor(`/api/upload/chunked/${encodeURIComponent(uploadId)}/part/${idx}`), true);
        const token = state.session && state.session.token;
        if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.upload.onprogress = (ev) => {
          if (ev.lengthComputable) {
            chunkProgress.set(idx, Math.min(blob.size, ev.loaded));
            emitTotal();
          }
        };
        const cleanup = () => uploadState.activeXhrs.delete(xhr);
        xhr.onload = () => {
          cleanup();
          if (xhr.status >= 200 && xhr.status < 300) {
            chunkProgress.set(idx, blob.size);
            emitTotal();
            resolve();
          } else {
            const err = new Error(`Chunk ${idx} failed with HTTP ${xhr.status}`);
            err.status = xhr.status;
            err.retryAfter = xhr.getResponseHeader('Retry-After');
            try {
              err.data = JSON.parse(xhr.responseText || '{}');
            } catch {
              err.data = {};
            }
            reject(err);
          }
        };
        xhr.onerror = () => {
          cleanup();
          if (state.directNodeActive) {
            state.directNodeActive = false;
            state.directNodeUrl = null;
          }
          reject(new Error(`Network error on chunk ${idx}`));
        };
        xhr.onabort = () => {
          cleanup();
          const e = new Error('Cancelled');
          e.isAbort = true;
          reject(e);
        };
        xhr.send(blob);
      });

    const uploadOnePart = async (idx) => {
      const start = idx * chunkSize;
      const end = Math.min(file.size, start + chunkSize);
      const blob = file.slice(start, end);
      let lastErr;
      for (let attempt = 0; attempt <= UPLOAD_RETRY_DELAYS_MS.length; attempt++) {
        if (uploadState.cancelled) {
          const e = new Error('Cancelled');
          e.isAbort = true;
          throw e;
        }
        try {
          await sendPartOnce(idx, blob);
          return;
        } catch (err) {
          if (err && err.isAbort) throw err;
          // Do not retry non-retryable client/quota errors
          if (err && err.status && err.status >= 400 && err.status < 500 && err.status !== 429 && err.status !== 408) {
            throw err;
          }
          if (err && err.status === 507) throw err;
          lastErr = err;
          if (attempt < UPLOAD_RETRY_DELAYS_MS.length) {
            const waitMs = getUploadRetryDelayMs(attempt, err && err.retryAfter, err && err.data);
            uploadState.currentFilename = `${file.name} (part ${idx + 1}/${totalChunks} · retrying in ${Math.ceil(waitMs / 1000)}s…)`;
            renderUploadTray();
            await sleepAbortableUpload(waitMs);
            continue;
          }
        }
      }
      throw lastErr || new Error(`Chunk ${idx} failed`);
    };

    try {
      const partWorkers = [];
      const partConcurrency = 2;
      const runWorker = async () => {
        while (!uploadState.cancelled && pendingIndices.length > 0) {
          const nextIdx = pendingIndices.shift();
          uploadState.currentFilename = `${file.name} (part ${nextIdx + 1}/${totalChunks})`;
          renderUploadTray();
          await uploadOnePart(nextIdx);
        }
      };
      for (let w = 0; w < Math.min(partConcurrency, Math.max(1, pendingIndices.length)); w++) {
        partWorkers.push(runWorker());
      }
      await Promise.all(partWorkers);

      if (uploadState.cancelled) {
        const e = new Error('Cancelled');
        e.isAbort = true;
        throw e;
      }

      uploadState.currentFilename = `${file.name} (checking file…)`;
      renderUploadTray();
      const compRes = await apiFetchUploadWithBackoff(
        `/api/upload/chunked/${encodeURIComponent(uploadId)}/complete`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Upload-Source': 'chunked-web',
          },
          body: JSON.stringify({ expectedHash: sha256 || '' }),
        },
        file.name
      );
      const compData = await compRes.json().catch(() => ({}));
      if (compRes.ok && compData.success) {
        saveChunkResumeId(fileKey, null);
      }
      return { status: compRes.status, ok: compRes.ok, data: compData };
    } finally {
      uploadState.activeChunkUploadIds.delete(uploadId);
    }
  }

  const PROXY_FILENAME_RE = /(?:^|_)PHOTOHUB_PROXY_([0-9a-f]{8,64})/i;
  const PROXY_EMBEDDED_TAG_RE = /(?:PHOTOHUB_PROXY|PhotoHubProxy):([0-9a-f]{8,64})/i;

  /**
   * Client-side PhotoHub proxy detector (zero full-file RAM):
   *   1. Filename pattern (`PHOTOHUB_PROXY_<hex>` or `*_PHOTOHUB_PROXY_<hex>`)
   *   2. First 64 KB & last 64 KB ASCII/UTF-8 scan for `PHOTOHUB_PROXY:<hex>` / `PhotoHubProxy:<hex>`
   */
  async function detectPhotoHubProxyFile(file) {
    if (!file) return null;
    const nameMatch = String(file.name || '').trim().match(PROXY_FILENAME_RE);
    if (nameMatch && nameMatch[1]) {
      return { reason: 'filename', masterPrefix: nameMatch[1].toLowerCase() };
    }
    const size = Number(file.size) || 0;
    if (size <= 0 || typeof file.slice !== 'function') return null;
    const SLICE_BYTES = 65536;
    const decoder = new TextDecoder('latin1');
    const slices = [file.slice(0, Math.min(size, SLICE_BYTES))];
    if (size > SLICE_BYTES) {
      slices.push(file.slice(Math.max(0, size - SLICE_BYTES), size));
    }
    for (const blob of slices) {
      try {
        const buf = await blob.arrayBuffer();
        const text = decoder.decode(buf);
        const tagMatch = text.match(PROXY_EMBEDDED_TAG_RE);
        if (tagMatch && tagMatch[1]) {
          return { reason: 'metadata', masterPrefix: tagMatch[1].toLowerCase() };
        }
      } catch {
        // ignore unreadable slice
      }
    }
    return null;
  }

  async function batchPreCheckFiles(batch) {
    if (!Array.isArray(batch) || batch.length === 0) return [];
    uploadState.phase = 'hashing';
    uploadState.hashedCount = 0;
    uploadState.hashingTotal = batch.length;
    renderUploadTray();

    const inspected = await runWithConcurrency(batch, HASH_CONCURRENCY, async (file) => {
      if (uploadState.cancelled || uploadState.quotaExceeded) {
        return { file, skipReason: 'cancelled', sha256: '' };
      }
      const proxyHint = await detectPhotoHubProxyFile(file);
      if (proxyHint) {
        uploadState.skippedProxyCount = (uploadState.skippedProxyCount || 0) + 1;
        uploadState.completedCount++;
        uploadState.completedBytes += file.size;
        uploadState.hashedCount++;
        uploadState.currentFilename = `${file.name} — Small copy skipped`;
        renderUploadTray();
        return { file, skipReason: 'proxy', sha256: '' };
      }

      const sha256 = await computeFileSha256Hex(file);
      uploadState.hashedCount++;
      uploadState.currentFilename = file.name;
      renderUploadTray();
      // Yield to browser paint loop so UI remains responsive on large batches
      await new Promise((r) => setTimeout(r, 0));
      return { file, skipReason: null, sha256 };
    });

    if (uploadState.cancelled || uploadState.quotaExceeded) return [];

    if (!uploadState.seenHashes) uploadState.seenHashes = new Set();
    const candidates = [];
    const hashesToCheck = [];
    const uniqueHashesToCheck = new Set();

    for (const item of inspected) {
      if (!item || item.skipReason) continue;
      if (item.sha256) {
        const norm = item.sha256.toLowerCase();
        if (uploadState.seenHashes.has(norm)) {
          uploadState.duplicateCount++;
          uploadState.completedCount++;
          uploadState.completedBytes += item.file.size;
          continue;
        }
        uploadState.seenHashes.add(norm);
        if (!uniqueHashesToCheck.has(norm)) {
          uniqueHashesToCheck.add(norm);
          hashesToCheck.push(norm);
        }
      }
      candidates.push(item);
    }

    const existingHashSet = new Set();
    for (let i = 0; i < hashesToCheck.length; i += CHECK_HASHES_BATCH_SIZE) {
      if (uploadState.cancelled || uploadState.quotaExceeded) break;
      const chunk = hashesToCheck.slice(i, i + CHECK_HASHES_BATCH_SIZE);
      try {
        const res = await apiFetchUploadWithBackoff(
          '/api/upload/check-hashes',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ hashes: chunk }),
          },
          'Checking existing backups'
        );
        if (res && res.status === 401) {
          uploadState.cancelled = true;
          signOut(false);
          showToast('Session expired — please sign in again.', 'rose');
          openLoginModal();
          return [];
        }
        if (res && res.ok) {
          const data = await res.json().catch(() => ({}));
          if (Array.isArray(data.existing)) {
            for (const h of data.existing) {
              existingHashSet.add(String(h).toLowerCase());
            }
          }
        }
      } catch (err) {
        if (err && err.isAbort) return [];
        if (err && err.isUnauthorized) {
          uploadState.cancelled = true;
          return [];
        }
        // Non-fatal: proceed to upload; server will still deduplicate on arrival
      }
    }

    const toUpload = [];
    for (const item of candidates) {
      if (item.sha256 && existingHashSet.has(item.sha256.toLowerCase())) {
        uploadState.duplicateCount++;
        uploadState.completedCount++;
        uploadState.completedBytes += item.file.size;
        uploadState.currentFilename = `${item.file.name} — Already backed up (skipped)`;
        continue;
      }
      toUpload.push(item);
    }

    uploadState.phase = 'uploading';
    renderUploadTray();
    return toUpload;
  }

  async function processOneDroppedFile(file, precomputedSha256 = null) {
    if (uploadState.cancelled || uploadState.quotaExceeded) return;
    uploadState.currentFilename = file.name;
    uploadState.inFlightBytes.set(file, 0);
    renderUploadTray();

    try {
      const sha256 =
        typeof precomputedSha256 === 'string'
          ? precomputedSha256
          : await computeFileSha256Hex(file);
      if (uploadState.cancelled || uploadState.quotaExceeded) return;

      const progressCb = (loaded) => {
        uploadState.inFlightBytes.set(file, Math.min(file.size, loaded));
        renderUploadTray();
      };

      // Strictly VPS-routed uploads (CORS-free for MEGA S4 / S3):
      // <= 50 MB -> POST /api/upload, > 50 MB -> 12 MB chunked upload via /api/upload/chunked/*
      const useChunked = file.size > CHUNKED_THRESHOLD_BYTES;
      const res = useChunked
        ? await uploadFileChunkedResumable(file, sha256, progressCb)
        : await uploadFileWithProgress(file, sha256, progressCb);

      if (res.status === 401) {
        uploadState.cancelled = true;
        signOut(false);
        showToast('Session expired — please sign in again.', 'rose');
        openLoginModal();
        return;
      }
      if (res.status === 507) {
        uploadState.failedCount++;
        if (!uploadState.failedFiles.includes(file)) uploadState.failedFiles.push(file);
        if (res.data && res.data.code === 'STAGING_BUFFER_FULL') {
          uploadState.cancelled = true;
          const friendly = formatFriendlyHttpError(507, res.data);
          showToast(friendly.title, 'rose');
          return;
        }
        uploadState.quotaExceeded = true;
        if ($('uploadUpgradeBtn')) $('uploadUpgradeBtn').classList.remove('hidden');
        showToast('Your Cloud space is full. Upgrade your plan or remove unused items to keep backing up.', 'rose');
        return;
      }
      if (res.status === 503 || res.status === 413) {
        uploadState.failedCount++;
        if (!uploadState.failedFiles.includes(file)) uploadState.failedFiles.push(file);
        if (res.status === 503 && res.data && res.data.code === 'HOME_NODE_OFFLINE') {
          uploadState.cancelled = true;
        }
        const friendly = formatFriendlyHttpError(res.status, res.data);
        showToast(friendly.title, 'rose');
        return;
      }
      if (!res.ok || !res.data.success) {
        uploadState.failedCount++;
        if (!uploadState.failedFiles.includes(file)) uploadState.failedFiles.push(file);
        return;
      }

      if (res.data.isProxy || res.data.skipped) {
        uploadState.skippedProxyCount = (uploadState.skippedProxyCount || 0) + 1;
      } else if (res.data.isDuplicate || res.data.deduplicated || res.data.status === 'duplicate_verified') {
        uploadState.duplicateCount++;
      } else {
        uploadState.uploadedCount++;
        ingestConfirmedWebUpload(res.data.photo, res.data.storage);
        scheduleUploadTaskGalleryRefresh();
      }
    } catch (err) {
      if (!err || !err.isAbort) {
        uploadState.failedCount++;
        if (!uploadState.failedFiles.includes(file)) uploadState.failedFiles.push(file);
      }
    } finally {
      uploadState.inFlightBytes.delete(file);
      uploadState.completedBytes += file.size;
      uploadState.completedCount++;
      renderUploadTray();
    }
  }

  function ingestConfirmedWebUpload(photo, storage) {
    if (storage && typeof storage === 'object') {
      if (state.whoami) state.whoami.storage = storage;
      updateStorageBanner(storage);
    }
    if (!photo || !photo.hash) return;
    const normHash = String(photo.hash).toLowerCase();
    const existingIdx = state.photos.findIndex((p) => p && String(p.hash || '').toLowerCase() === normHash);
    if (existingIdx >= 0) {
      state.photos[existingIdx] = { ...state.photos[existingIdx], ...photo };
    } else {
      state.photos.unshift(photo);
      state.photos.sort((a, b) => {
        const aDay = String(a.photoDate || (a.takenAt || '').slice(0, 10) || '');
        const bDay = String(b.photoDate || (b.takenAt || '').slice(0, 10) || '');
        const cmp = bDay.localeCompare(aDay);
        if (cmp !== 0) return cmp;
        return String(b.takenAt || b.uploadedAt || '').localeCompare(String(a.takenAt || a.uploadedAt || ''));
      });
    }
    if (state.activeView === 'gallery' && state.filterMedia !== 'trash' && state.filterMedia !== 'album') {
      renderGallery();
    }
  }

  let uploadTaskRefreshTimer = null;
  function scheduleUploadTaskGalleryRefresh() {
    if (!state.session) return;
    clearTimeout(uploadTaskRefreshTimer);
    uploadTaskRefreshTimer = setTimeout(async () => {
      uploadTaskRefreshTimer = null;
      if (!state.session) return;
      state.photosEtag = null;
      try {
        await loadGallery(false, { silent: true });
      } catch {
        // Silent background refresh
      }
    }, 500);
  }

  async function drainUploadQueue() {
    uploadState.isRunning = true;
    setMascotMood($('uploadTrayMascot'), 'uploading');
    renderUploadTray();

    while (!uploadState.cancelled && !uploadState.quotaExceeded && uploadState.queue.length > 0) {
      const batch = uploadState.queue.splice(0, uploadState.queue.length);
      const toUpload = await batchPreCheckFiles(batch);
      if (uploadState.cancelled || uploadState.quotaExceeded || toUpload.length === 0) {
        continue;
      }

      const smallItems = [];
      const largeItems = [];
      for (const item of toUpload) {
        if (item.file.size > CHUNKED_THRESHOLD_BYTES) largeItems.push(item);
        else smallItems.push(item);
      }

      if (smallItems.length > 0 && !uploadState.cancelled && !uploadState.quotaExceeded) {
        await runWithConcurrency(smallItems, SMALL_UPLOAD_CONCURRENCY, async (item) => {
          await processOneDroppedFile(item.file, item.sha256);
        });
      }

      if (largeItems.length > 0 && !uploadState.cancelled && !uploadState.quotaExceeded) {
        await runWithConcurrency(largeItems, LARGE_UPLOAD_CONCURRENCY, async (item) => {
          await processOneDroppedFile(item.file, item.sha256);
        });
      }
    }

    uploadState.isRunning = false;
    uploadState.phase = '';
    uploadState.queue.length = 0;
    uploadState.inFlightBytes.clear();

    const parts = [];
    if (uploadState.uploadedCount > 0) parts.push(`${uploadState.uploadedCount} uploaded`);
    if (uploadState.duplicateCount > 0) parts.push(`${uploadState.duplicateCount} already backed up`);
    if ((uploadState.skippedProxyCount || 0) > 0) {
      parts.push(
        `Skipped ${uploadState.skippedProxyCount} small copy file${uploadState.skippedProxyCount === 1 ? '' : 's'} — full quality is already backed up`
      );
    }
    if (uploadState.failedCount > 0) parts.push(`${uploadState.failedCount} failed`);

    if (uploadState.cancelled) {
      setMascotMood($('uploadTrayMascot'), 'sleeping');
      $('uploadTrayTitle').textContent = 'Upload cancelled';
      $('uploadTraySub').textContent = parts.join(' · ') || 'Stopped';
      showToast('Upload cancelled.', 'amber');
    } else if (uploadState.quotaExceeded) {
      setMascotMood($('uploadTrayMascot'), 'alert');
      $('uploadTrayTitle').textContent = 'Storage quota reached';
      $('uploadTraySub').textContent = parts.join(' · ') || 'Free up space on server';
    } else if (uploadState.failedCount > 0 && uploadState.uploadedCount === 0 && uploadState.duplicateCount === 0) {
      setMascotMood($('uploadTrayMascot'), 'alert');
      $('uploadTrayTitle').textContent = 'Upload failed';
      $('uploadTraySub').textContent = 'Check your server connection and retry.';
      showToast('Could not upload dropped file(s).', 'rose');
    } else {
      setMascotMood($('uploadTrayMascot'), 'celebrate');
      $('uploadTrayTitle').textContent = 'Backup complete!';
      $('uploadTraySub').textContent = parts.join(' · ') || 'All items synced';
      $('uploadTrayFill').style.width = '100%';
      showToast(parts.join(' · ') || 'Backup complete!', uploadState.failedCount > 0 ? 'amber' : 'mint');
    }

    renderUploadTray();

    if (uploadState.uploadedCount > 0 && state.session) {
      state.photosEtag = null;
      if (state.activeView !== 'gallery') {
        switchView('gallery');
      }
      loadGallery(false);
      // Gentle follow-up refreshes so newly generated server/GPU proxies appear automatically
      for (const delayMs of [2800, 7500]) {
        setTimeout(() => {
          if (state.session && !state.isLoadingPhotos) {
            state.photosEtag = null;
            loadGallery(false, { silent: true });
          }
        }, delayMs);
      }
    }

    clearTimeout(uploadState.hideTimer);
    if (!uploadState.failedFiles || uploadState.failedFiles.length === 0) {
      uploadState.hideTimer = setTimeout(() => {
        if (!uploadState.isRunning && (!uploadState.failedFiles || uploadState.failedFiles.length === 0)) {
          $('uploadTray').classList.add('hidden');
        }
      }, 2800);
    }
  }

  function enqueueWebUploads(files) {
    if (!files || files.length === 0) return;
    clearTimeout(uploadState.hideTimer);

    if (!uploadState.isRunning) {
      uploadState.cancelled = false;
      uploadState.quotaExceeded = false;
      if ($('uploadUpgradeBtn')) $('uploadUpgradeBtn').classList.add('hidden');
      uploadState.totalCount = 0;
      uploadState.completedCount = 0;
      uploadState.uploadedCount = 0;
      uploadState.duplicateCount = 0;
      uploadState.skippedProxyCount = 0;
      uploadState.failedCount = 0;
      uploadState.failedFiles = [];
      uploadState.startedAtMs = Date.now();
      uploadState.totalBytes = 0;
      uploadState.completedBytes = 0;
      uploadState.currentFilename = '';
      uploadState.seenHashes = new Set();
      uploadState.seenFileKeys = new Set();
    }

    if (!uploadState.seenFileKeys) uploadState.seenFileKeys = new Set();
    let addedCount = 0;
    for (const f of files) {
      const fileKey = `${f.name}|${f.size}|${f.lastModified || 0}`;
      if (uploadState.seenFileKeys.has(fileKey)) {
        uploadState.duplicateCount++;
        continue;
      }
      uploadState.seenFileKeys.add(fileKey);
      uploadState.queue.push(f);
      uploadState.totalCount++;
      uploadState.totalBytes += f.size;
      addedCount++;
    }
    if (addedCount === 0 && !uploadState.isRunning) {
      showToast('Duplicate file(s) already queued or backed up.', 'mint');
      return;
    }

    if (!uploadState.isRunning) {
      drainUploadQueue();
    } else {
      renderUploadTray();
      showToast(`Added ${files.length} more item(s) to upload queue.`, 'orange');
    }
  }

  function cancelActiveWebUploads() {
    if (!uploadState.isRunning) {
      clearTimeout(uploadState.hideTimer);
      uploadState.failedFiles = [];
      $('uploadTray').classList.add('hidden');
      return;
    }
    uploadState.cancelled = true;
    uploadState.queue.length = 0;
    for (const xhr of uploadState.activeXhrs) {
      try {
        xhr.abort();
      } catch {
        // ignore
      }
    }
    uploadState.activeXhrs.clear();
    for (const uid of uploadState.activeChunkUploadIds) {
      apiFetch(`/api/upload/chunked/${encodeURIComponent(uid)}`, { method: 'DELETE' }).catch(() => {});
    }
    uploadState.activeChunkUploadIds.clear();
  }

  function retryFailedWebUploads() {
    if (uploadState.isRunning) return;
    const toRetry = Array.isArray(uploadState.failedFiles) ? uploadState.failedFiles.slice() : [];
    if (toRetry.length === 0) return;
    uploadState.failedFiles = [];
    showToast(`Retrying ${toRetry.length} failed file(s)…`, 'orange');
    enqueueWebUploads(toRetry);
  }

  function initInvisibleDragAndDrop() {
    const overlay = $('dropUploadOverlay');
    if (!overlay) return;

    let dragDepth = 0;
    let isInternalDrag = false;

    const isFileDrag = (e) => {
      if (isInternalDrag) return false;
      const dt = e.dataTransfer;
      if (!dt || !dt.types) return false;
      return Array.from(dt.types).includes('Files');
    };

    const showOverlay = () => {
      if (isInternalDrag) return;
      if (state.session) {
        $('dropOverlayTitle').textContent = 'Drop photos & videos to back up';
        $('dropOverlaySub').textContent = 'Saved in full quality · Folders supported';
      } else {
        $('dropOverlayTitle').textContent = 'Sign in to back up photos';
        $('dropOverlaySub').textContent = 'Drop files after signing in with Google';
      }
      overlay.classList.remove('hidden');
    };

    const hideOverlay = () => {
      dragDepth = 0;
      overlay.classList.add('hidden');
    };

    // Track drags originating inside this webpage (e.g., accidentally dragging a thumbnail or link)
    document.addEventListener(
      'dragstart',
      () => {
        isInternalDrag = true;
        hideOverlay();
      },
      true
    );
    document.addEventListener(
      'dragend',
      () => {
        isInternalDrag = false;
        hideOverlay();
      },
      true
    );

    window.addEventListener('dragenter', (e) => {
      if (isInternalDrag || !isFileDrag(e)) {
        hideOverlay();
        return;
      }
      e.preventDefault();
      dragDepth++;
      showOverlay();
    });

    window.addEventListener('dragover', (e) => {
      if (isInternalDrag || !isFileDrag(e)) {
        hideOverlay();
        return;
      }
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      if (overlay.classList.contains('hidden')) {
        showOverlay();
      }
    });

    window.addEventListener('dragleave', (e) => {
      if (dragDepth <= 0) return;
      dragDepth--;
      if (dragDepth <= 0 || (e.clientX === 0 && e.clientY === 0)) {
        hideOverlay();
      }
    });

    window.addEventListener('dragend', () => {
      isInternalDrag = false;
      hideOverlay();
    });
    window.addEventListener('blur', () => {
      isInternalDrag = false;
      hideOverlay();
    });

    window.addEventListener('drop', async (e) => {
      const wasInternal = isInternalDrag;
      isInternalDrag = false;
      if (wasInternal || !isFileDrag(e)) {
        hideOverlay();
        return;
      }
      if (!e.dataTransfer || (e.dataTransfer.files.length === 0 && (!e.dataTransfer.items || e.dataTransfer.items.length === 0))) {
        hideOverlay();
        return;
      }
      e.preventDefault();
      hideOverlay();

      if (!state.session) {
        openLoginModal('Sign in with Google first to upload photos.');
        return;
      }

      const rawFiles = await extractDroppedFiles(e.dataTransfer);
      const mediaFiles = rawFiles.filter(isSupportedMediaFile);
      const skipped = rawFiles.length - mediaFiles.length;

      if (mediaFiles.length === 0) {
        showToast('No supported photos or videos found in dropped files.', 'amber');
        return;
      }

      if (skipped > 0) {
        showToast(`Uploading ${mediaFiles.length} media file(s) (skipped ${skipped} non-media file(s)).`, 'orange');
      }
      enqueueWebUploads(mediaFiles);
    });

    const cancelBtn = $('uploadCancelBtn');
    if (cancelBtn) {
      cancelBtn.addEventListener('click', cancelActiveWebUploads);
    }
    const retryBtn = $('uploadRetryBtn');
    if (retryBtn) {
      retryBtn.addEventListener('click', retryFailedWebUploads);
    }
  }

  // ==================== WIRE EVENTS & BOOT ====================
  function bindEvents() {
    $('themeToggleBtn').addEventListener('click', toggleTheme);
    $('brandHomeBtn').addEventListener('click', (e) => {
      e.preventDefault();
      switchView(state.session ? 'gallery' : 'landing');
    });
    $('tabGuideBtn').addEventListener('click', () => switchView('landing'));
    $('tabGalleryBtn').addEventListener('click', () => switchView('gallery'));
    if ($('tabPricingBtn')) {
      $('tabPricingBtn').addEventListener('click', scrollToPricingSection);
    }
    if ($('storageUpgradeBtn')) {
      $('storageUpgradeBtn').addEventListener('click', () => openBillingModal());
    }
    if ($('accountManagePlanBtn')) {
      $('accountManagePlanBtn').addEventListener('click', () => {
        $('accountSecurityModal').classList.add('hidden');
        openBillingModal();
      });
    }
    if ($('uploadUpgradeBtn')) {
      $('uploadUpgradeBtn').addEventListener('click', () => openBillingModal());
    }
    if ($('closeBillingModalBtn')) {
      $('closeBillingModalBtn').addEventListener('click', closeBillingModal);
    }
    if ($('billingModal')) {
      $('billingModal').addEventListener('click', (e) => {
        if (e.target === $('billingModal')) closeBillingModal();
      });
    }
    if ($('billingCancelRenewalBtn')) {
      $('billingCancelRenewalBtn').addEventListener('click', cancelBillingSubscription);
    }
    for (const toggleId of ['landingBillingToggle', 'modalBillingToggle']) {
      const wrap = $(toggleId);
      if (!wrap) continue;
      wrap.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-billing-interval]');
        if (!btn) return;
        setBillingInterval(btn.dataset.billingInterval);
      });
    }
    for (const gridId of ['landingPlansGrid', 'billingPlansGrid']) {
      const grid = $(gridId);
      if (!grid) continue;
      grid.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-choose-plan]');
        if (!btn || btn.disabled) return;
        startPlanCheckout(btn.dataset.choosePlan);
      });
    }
    if ($('paygEstimatorSlider')) {
      $('paygEstimatorSlider').addEventListener('input', (e) => updatePaygEstimator(e.target.value));
      updatePaygEstimator($('paygEstimatorSlider').value);
    }
    for (const wrapId of ['landingPaygTopUpBtns', 'modalPaygTopUpBtns']) {
      const wrap = $(wrapId);
      if (!wrap) continue;
      wrap.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-payg-topup]');
        if (!btn || btn.disabled) return;
        startPaygTopUp(Number(btn.dataset.paygTopup));
      });
    }
    if ($('billingCustomTopUpBtn')) {
      $('billingCustomTopUpBtn').addEventListener('click', () => {
        const rm = Number($('billingCustomTopUpInput')?.value || 0);
        if (!Number.isFinite(rm) || rm < 10) {
          showToast('Enter at least RM 10 to top up your PAYG wallet.', 'amber');
          return;
        }
        startPaygTopUp(Math.round(rm * 100));
      });
    }
    $('navSignInBtn').addEventListener('click', () => openLoginModal());
    $('heroSignInBtn').addEventListener('click', () => {
      if (state.session) switchView('gallery');
      else openLoginModal();
    });
    $('navSignOutBtn').addEventListener('click', () => signOut(true));
    if ($('navUserChip')) {
      $('navUserChip').addEventListener('click', (e) => {
        e.stopPropagation();
        togglePopoverMenu('accountPopover', 'navUserChip');
      });
    }
    if ($('popoverThemeBtn')) {
      $('popoverThemeBtn').addEventListener('click', () => {
        toggleTheme();
        closeAllPopovers();
      });
    }
    if ($('popoverAccountBtn')) {
      $('popoverAccountBtn').addEventListener('click', () => {
        closeAllPopovers();
        openAccountSecurityModal();
      });
    }
    if ($('storageAlertUpgradeBtn')) {
      $('storageAlertUpgradeBtn').addEventListener('click', () => openBillingModal());
    }
    if ($('navSearchToggleBtn') && $('navSearchWrap')) {
      $('navSearchToggleBtn').addEventListener('click', () => {
        $('navSearchWrap').classList.add('is-expanded');
        $('gallerySearchInput')?.focus();
      });
    }
    if ($('navSearchClearBtn') && $('navSearchWrap')) {
      $('navSearchClearBtn').addEventListener('click', () => {
        if ($('gallerySearchInput')) {
          $('gallerySearchInput').value = '';
          $('gallerySearchInput').dispatchEvent(new Event('input'));
        }
        $('navSearchWrap').classList.remove('is-expanded');
      });
    }
    if ($('galleryMoreBtn')) {
      $('galleryMoreBtn').addEventListener('click', (e) => {
        e.stopPropagation();
        togglePopoverMenu('galleryMoreMenu', 'galleryMoreBtn');
      });
    }
    if ($('selMoreBtn')) {
      $('selMoreBtn').addEventListener('click', (e) => {
        e.stopPropagation();
        togglePopoverMenu('selMoreMenu', 'selMoreBtn');
      });
    }
    if ($('lbMoreBtn')) {
      $('lbMoreBtn').addEventListener('click', (e) => {
        e.stopPropagation();
        togglePopoverMenu('lbMoreMenu', 'lbMoreBtn');
      });
    }
    if ($('sortOrderBtn')) {
      $('sortOrderBtn').addEventListener('click', () => {
        state.sortOrder = state.sortOrder === 'newest' ? 'oldest' : 'newest';
        ($('sortOrderLabel') || $('sortOrderBtn')).textContent =
          state.sortOrder === 'newest' ? 'Sort: Newest First' : 'Sort: Oldest First';
        closeAllPopovers();
        renderGallery();
      });
    }
    if ($('activeSecondaryChip')) {
      $('activeSecondaryChip').addEventListener('click', () => applyGalleryFilter('all'));
    }
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.dropdown-popover') && !e.target.closest('.more-menu-wrap') && !e.target.closest('.user-menu')) {
        closeAllPopovers();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeAllPopovers();
      if (
        e.key === '/' &&
        state.activeView === 'gallery' &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !/INPUT|TEXTAREA|SELECT/.test((document.activeElement && document.activeElement.tagName) || '')
      ) {
        e.preventDefault();
        $('navSearchWrap')?.classList.add('is-expanded');
        $('gallerySearchInput')?.focus();
      }
    });
    if ($('closeAccountSecurityBtn')) {
      $('closeAccountSecurityBtn').addEventListener('click', () => closeAccountSecurityModal());
    }
    if ($('accountSecurityModal')) {
      $('accountSecurityModal').addEventListener('click', (e) => {
        if (e.target === $('accountSecurityModal')) closeAccountSecurityModal();
      });
    }
    if ($('adminStorageRefreshBtn')) {
      $('adminStorageRefreshBtn').addEventListener('click', () => loadAdminStorageHealth());
    }
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        scheduleAdminStoragePollingIfNeeded();
      } else {
        stopAdminStoragePolling();
      }
    });
    if ($('revokeAllSessionsBtn')) {
      $('revokeAllSessionsBtn').addEventListener('click', async () => {
        try {
          await apiFetch('/api/auth/sessions/revoke', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ all: true }),
          });
          $('accountSecurityModal').classList.add('hidden');
          showToast('Signed out from all devices.', 'mint');
          signOut(false);
        } catch (err) {
          showToast(err.message || 'Could not revoke sessions', 'rose');
        }
      });
    }
    if ($('deleteAccountSubmitBtn')) {
      $('deleteAccountSubmitBtn').addEventListener('click', async () => {
        const val = ($('deleteAccountConfirmInput')?.value || '').trim().toUpperCase();
        if (val !== 'DELETE') {
          showToast('Type DELETE to permanently delete your account.', 'amber');
          return;
        }
        const btn = $('deleteAccountSubmitBtn');
        btn.disabled = true;
        btn.textContent = 'Deleting…';
        try {
          const res = await apiFetch('/api/account', {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ confirm: 'DELETE' }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || 'Account deletion failed');
          $('accountSecurityModal').classList.add('hidden');
          showToast('Your account and all cloud data have been permanently deleted.', 'amber');
          signOut(false);
        } catch (err) {
          showToast(err.message || 'Account deletion failed', 'rose');
        } finally {
          btn.disabled = false;
          btn.textContent = 'Delete Account';
        }
      });
    }

    // Login modal (Google Login only)
    $('closeLoginModalBtn').addEventListener('click', closeLoginModal);
    $('loginModal').addEventListener('click', (e) => {
      if (e.target === $('loginModal')) closeLoginModal();
    });
    $('googleSignInBtn').addEventListener('click', startGoogleLogin);

    function closeAllPopovers() {
      for (const id of ['accountPopover', 'galleryMoreMenu', 'selMoreMenu', 'lbMoreMenu']) {
        const el = $(id);
        if (el) el.classList.add('hidden');
      }
      for (const btnId of ['navUserChip', 'galleryMoreBtn']) {
        const btn = $(btnId);
        if (btn) btn.setAttribute('aria-expanded', 'false');
      }
    }

    function togglePopoverMenu(menuId, triggerId) {
      const menu = $(menuId);
      if (!menu) return;
      const wasHidden = menu.classList.contains('hidden');
      closeAllPopovers();
      if (wasHidden) {
        menu.classList.remove('hidden');
        if (triggerId && $(triggerId)) $(triggerId).setAttribute('aria-expanded', 'true');
        if (menuId === 'galleryMoreMenu') refreshSyncNowSubLabel();
      }
    }

    const SECONDARY_FILTER_LABELS = {
      video: 'Videos',
      protected: 'Protected',
      trash: 'Trash',
    };

    function applyGalleryFilter(nextFilter) {
      state.filterMedia = nextFilter || 'all';
      document.querySelectorAll('#mediaFilterPills .f-pill').forEach((b) => {
        b.classList.toggle('is-active', b.dataset.filter === state.filterMedia);
      });
      document.querySelectorAll('#galleryMoreMenu [data-secondary-filter]').forEach((b) => {
        b.classList.toggle('is-active', b.dataset.secondaryFilter === state.filterMedia);
      });
      const chip = $('activeSecondaryChip');
      const chipLabel = $('activeSecondaryChipLabel');
      if (chip && chipLabel) {
        const secLabel = SECONDARY_FILTER_LABELS[state.filterMedia];
        if (secLabel) {
          chipLabel.textContent = secLabel;
          chip.classList.remove('hidden');
        } else {
          chip.classList.add('hidden');
        }
      }
      closeAllPopovers();
      state.selectedHashes.clear();
      state.lastSelectedIndex = -1;
      if (state.filterMedia !== 'albums') {
        state.activeAlbum = null;
        state.activeAlbumPhotos = [];
      }
      updateSelectionBar();
      if (state.filterMedia === 'trash') {
        loadTrash();
      } else if (state.filterMedia === 'protected') {
        renderGallery();
        loadProtectedPhotos();
      } else if (state.filterMedia === 'favorite') {
        renderGallery();
        loadFavoritePhotos();
      } else if (state.filterMedia === 'albums') {
        loadAlbums();
        renderGallery();
      } else if (state.filterMedia === 'map') {
        renderGallery();
        loadPhotoMap();
      } else {
        renderGallery();
        if (isServerSearchMode()) {
          runServerSearch({ append: false });
        } else {
          syncGalleryFromServerIfChanged();
        }
      }
    }

    // Gallery toolbar primary pills & More overflow secondary filters
    document.querySelectorAll('#mediaFilterPills .f-pill').forEach((btn) => {
      btn.addEventListener('click', () => applyGalleryFilter(btn.dataset.filter));
    });
    document.querySelectorAll('#galleryMoreMenu [data-secondary-filter]').forEach((btn) => {
      btn.addEventListener('click', () => applyGalleryFilter(btn.dataset.secondaryFilter));
    });

    // Subtle upload file picker button (great for mobile/tablet browsers alongside desktop drag-and-drop)
    $('webUploadBtn').addEventListener('click', () => {
      if (!state.session) {
        openLoginModal('Sign in with Google first to upload photos.');
        return;
      }
      $('webUploadInput').click();
    });
    $('webUploadInput').addEventListener('change', (e) => {
      const picked = Array.from(e.target.files || []).filter(isSupportedMediaFile);
      e.target.value = '';
      if (picked.length > 0) {
        enqueueWebUploads(picked);
      }
    });

    $('selectAllProtectedBtn').addEventListener('click', () => {
      if (!state.isSelectionMode) {
        state.isSelectionMode = true;
        ($('selectModeLabel') || $('selectModeBtn')).textContent = 'Done';
      }
      for (const p of state.visibleFlatPhotos) {
        if (p.keepOriginalOnDevice) state.selectedHashes.add(p.hash.toLowerCase());
      }
      updateSelectionBar();
      renderGallery();
    });
    $('allowReproxyAllProtectedBtn').addEventListener('click', () => {
      const list = state.visibleFlatPhotos.filter((p) => Boolean(p.keepOriginalOnDevice));
      if (list.length === 0) return;
      openConfirmModal(
        `Allow space saving for ${list.length} protected photo(s)?`,
        'Your phone will be allowed to shrink these photos to save storage space. Full-quality copies stay safely backed up in your cloud.',
        () => batchSetProtectOriginals(list.map((p) => p.hash), false),
        `Allow Shrinking (${list.length})`
      );
    });
    $('allowReproxySelectedBtn').addEventListener('click', () => {
      const source = getActiveSelectionSource();
      const targetHashes = source
        .filter((p) => state.selectedHashes.has(p.hash.toLowerCase()) && Boolean(p.keepOriginalOnDevice))
        .map((p) => p.hash);
      if (targetHashes.length === 0) return;
      batchSetProtectOriginals(targetHashes, false);
    });
    $('protectSelectedBtn').addEventListener('click', () => {
      const hashes = Array.from(state.selectedHashes);
      if (hashes.length === 0) return;
      batchSetProtectOriginals(hashes, true);
    });
    $('emptyTrashBtn').addEventListener('click', () => {
      if (state.trashPhotos.length === 0) return;
      const trashItems = state.trashPhotos.slice();
      const totalBytes = trashItems.reduce((acc, p) => acc + (Number(p.size) || 0), 0);
      const proxiedCount = trashItems.filter((p) => p.isProxiedOnDevice !== false && !p.keepOriginalOnDevice).length;
      const riskNote =
        proxiedCount > 0
          ? `${proxiedCount} item(s) in Trash (${formatBytes(totalBytes)} total) may only have compressed proxies on your phone. `
          : `${trashItems.length} item(s) (${formatBytes(totalBytes)} total). `;
      openConfirmModal(
        `Empty Trash (${trashItems.length} item${trashItems.length === 1 ? '' : 's'})?`,
        `${riskNote}Emptying Trash will permanently delete their full-resolution originals from the server.`,
        () => emptyTrashOnServer(null),
        'Empty Trash Permanently',
        {
          secondaryLabel: 'Download Originals First',
          onSecondary: async () => {
            const ok = await downloadTrashedOriginals(trashItems);
            if (ok) {
              openConfirmModal(
                'Originals Downloaded — Empty Trash?',
                'Your full-resolution originals were downloaded. Permanently empty Trash now?',
                () => emptyTrashOnServer(null),
                'Empty Trash Permanently'
              );
            }
          },
        }
      );
    });

    document.querySelectorAll('#groupingControl .seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#groupingControl .seg-btn').forEach((b) => b.classList.remove('is-active'));
        btn.classList.add('is-active');
        state.grouping = btn.dataset.group;
        renderGallery();
      });
    });

    let searchTimer = null;
    $('gallerySearchInput').addEventListener('input', (e) => {
      const nextQuery = e.target.value || '';
      state.searchQuery = nextQuery;
      if (!nextQuery.trim()) {
        clearTimeout(searchTimer);
        clearServerSearchState();
        renderGallery();
        if (state.filterMedia === 'map') {
          renderMapMarkers();
          const matched = getActiveMapPhotos();
          if (matched.length > 0) fitMapToCoords(matched);
        }
        return;
      }
      // Instant client-side feedback first, followed by full-library server query (`GET /api/photos?q=...`)
      renderGallery();
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        if (isServerSearchMode()) {
          runServerSearch({ append: false });
        } else {
          renderGallery();
          if (state.filterMedia === 'map') {
            renderMapMarkers();
            const matched = getActiveMapPhotos();
            if (matched.length > 0) fitMapToCoords(matched);
          }
        }
      }, 220);
    });

    $('selectModeBtn').addEventListener('click', () => toggleSelectionMode());
    $('cancelSelectBtn').addEventListener('click', () => toggleSelectionMode(false));
    $('selectAllVisibleBtn').addEventListener('click', () => {
      for (const p of state.visibleFlatPhotos) state.selectedHashes.add(p.hash.toLowerCase());
      updateSelectionBar();
      renderGallery();
    });
    $('downloadZipBtn').addEventListener('click', () => {
      const hashes = Array.from(state.selectedHashes);
      if (hashes.length > 0) downloadSelectedAsZip(hashes);
    });
    $('addToAlbumSelectedBtn').addEventListener('click', () => {
      const hashes = Array.from(state.selectedHashes);
      if (hashes.length > 0) openAlbumPickerModal(hashes);
    });
    $('removeFromAlbumSelectedBtn').addEventListener('click', () => {
      const hashes = Array.from(state.selectedHashes);
      if (hashes.length > 0) removeSelectedFromActiveAlbum(hashes);
    });
    $('shareSelectedBtn').addEventListener('click', () => {
      const hashes = Array.from(state.selectedHashes);
      if (hashes.length > 0) openShareModal(hashes);
    });
    $('restoreSelectedBtn').addEventListener('click', () => {
      const hashes = Array.from(state.selectedHashes);
      if (hashes.length > 0) restorePhotosFromTrash(hashes);
    });
    $('deleteSelectedBtn').addEventListener('click', () => {
      const hashes = Array.from(state.selectedHashes);
      if (hashes.length === 0) return;
      if (state.filterMedia === 'trash') {
        openConfirmModal(
          `Permanently delete ${hashes.length} item(s)?`,
          'This cannot be undone and removes the originals from your server immediately.',
          () => emptyTrashOnServer(hashes),
          'Delete Forever'
        );
      } else {
        openConfirmModal(
          `Move ${hashes.length} item(s) to Trash?`,
          'Items stay in Trash for 30 days so you can restore them anytime before permanent removal.',
          () => movePhotosToTrash(hashes),
          'Move to Trash'
        );
      }
    });
    const refreshCurrentGalleryView = async () => {
      if (state.isManualSyncing || state.isLoadingPhotos) return;
      state.isManualSyncing = true;
      setSyncNowButtonState('syncing');
      try {
        if (state.filterMedia === 'trash') {
          await Promise.all([loadTrash(), loadGallery(false, { silent: true })]);
        } else if (state.filterMedia === 'protected') {
          await Promise.all([loadProtectedPhotos(), loadGallery(false, { silent: true })]);
        } else if (state.filterMedia === 'favorite') {
          await Promise.all([loadFavoritePhotos(), loadGallery(false, { silent: true })]);
        } else if (state.filterMedia === 'albums') {
          const tasks = [loadAlbums(), loadGallery(false, { silent: true })];
          if (state.activeAlbum) tasks.push(openAlbumDetail(state.activeAlbum.id));
          await Promise.all(tasks);
        } else if (state.filterMedia === 'map') {
          await Promise.all([loadPhotoMap(), loadGallery(false, { silent: true })]);
        } else {
          await loadGallery(true, { throwOnError: true });
        }
        state.lastSyncedAtMs = Date.now();
        setSyncNowButtonState('synced');
        showToast('Library synced', 'mint');
        setTimeout(() => {
          const menu = $('galleryMoreMenu');
          if (menu && !menu.classList.contains('hidden')) closeAllPopovers();
        }, 900);
      } catch (err) {
        setSyncNowButtonState('error', 'Sync failed — tap to retry');
        showToast(err?.message || 'Sync failed', 'rose');
      } finally {
        state.isManualSyncing = false;
      }
    };
    $('refreshGalleryBtn').addEventListener('click', refreshCurrentGalleryView);
    $('emptyRetryBtn').addEventListener('click', refreshCurrentGalleryView);

    // Cross-device auto-sync: whenever you switch back to this browser tab from your phone
    // (or periodically while browsing), lightweight ETag check pulls any Protected/Favorite/Trash/Upload changes.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        syncGalleryFromServerIfChanged();
      }
    });
    window.addEventListener('focus', () => {
      syncGalleryFromServerIfChanged();
    });
    setInterval(() => {
      if (document.visibilityState === 'visible') {
        syncGalleryFromServerIfChanged();
      }
    }, 20000);

    // Share modal + Manage Share Links + Cleanup + Albums + Map + Memory Viewer
    $('closeShareModalBtn').addEventListener('click', closeShareModal);
    $('shareModal').addEventListener('click', (e) => {
      if (e.target === $('shareModal')) closeShareModal();
    });
    $('shareCreateForm').addEventListener('submit', handleCreateShareLink);
    $('openManageSharesFromModalBtn').addEventListener('click', () => {
      closeShareModal();
      openManageSharesModal();
    });
    $('manageSharesBtn').addEventListener('click', openManageSharesModal);
    $('closeManageSharesBtn').addEventListener('click', closeManageSharesModal);
    $('manageSharesModal').addEventListener('click', (e) => {
      if (e.target === $('manageSharesModal')) closeManageSharesModal();
    });

    // Albums controls
    renderAlbumCategoryPills();
    $('albumCategorySelect').addEventListener('change', () => {
      syncAlbumCustomCategoryField({ focus: true });
    });
    $('newAlbumBtn').addEventListener('click', () => openAlbumModal(null, []));
    $('closeAlbumModalBtn').addEventListener('click', closeAlbumModal);
    $('albumModal').addEventListener('click', (e) => {
      if (e.target === $('albumModal')) closeAlbumModal();
    });
    $('albumForm').addEventListener('submit', handleSaveAlbum);
    $('backToAlbumsBtn').addEventListener('click', closeAlbumDetail);
    $('shareActiveAlbumBtn').addEventListener('click', () => {
      if (!state.activeAlbum) return;
      const hashes = state.activeAlbumPhotos.map((p) => p.hash);
      if (hashes.length === 0) {
        showToast('Add photos to this album first before sharing.', 'amber');
        return;
      }
      openShareModal(hashes, state.activeAlbum.name, state.activeAlbum.id);
    });
    $('editActiveAlbumBtn').addEventListener('click', () => {
      if (state.activeAlbum) openAlbumModal(state.activeAlbum);
    });
    $('deleteActiveAlbumBtn').addEventListener('click', () => {
      if (!state.activeAlbum) return;
      const alb = state.activeAlbum;
      openConfirmModal(
        `Delete album "${alb.name}"?`,
        'This deletes only the album container. All photos stay safely in your cloud library.',
        async () => {
          try {
            const res = await apiFetch(`/api/albums/${encodeURIComponent(alb.id)}`, { method: 'DELETE' });
            if (!res.ok) throw new Error('Delete failed');
            showToast(`Deleted album "${alb.name}"`, 'amber');
            closeAlbumDetail();
            await loadAlbums();
          } catch (err) {
            showToast(err.message || 'Could not delete album', 'rose');
          }
        },
        'Delete Album'
      );
    });
    $('closeAlbumPickerBtn').addEventListener('click', closeAlbumPickerModal);
    $('albumPickerModal').addEventListener('click', (e) => {
      if (e.target === $('albumPickerModal')) closeAlbumPickerModal();
    });
    $('pickerCreateNewAlbumBtn').addEventListener('click', () => {
      const hashes = state.albumPickerHashes.slice();
      closeAlbumPickerModal();
      openAlbumModal(null, hashes);
    });

    // Map controls
    document.querySelectorAll('#mapStyleControl .seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.mapStyle = btn.dataset.mapStyle || 'street';
        updateMapControlLabels();
        if (state.mapProvider === 'google') {
          applyGoogleMapStyle();
        } else if (state.mapProvider === 'openfreemap') {
          applyOpenFreeMapStyle();
        } else {
          applyLeafletBaseLayer();
        }
      });
    });
    $('mapProviderToggleBtn').addEventListener('click', () => {
      state.mapProviderUserChosen = true;
      state.mapProvider = state.mapProvider === 'google' ? 'openfreemap' : 'google';
      initAndRenderInteractiveMap({ fitBounds: true });
    });
    if ($('mapHeatmapBtn')) {
      $('mapHeatmapBtn').addEventListener('click', () => {
        state.mapHeatmapEnabled = !state.mapHeatmapEnabled;
        updateOpenFreeMapHeatmap();
      });
    }
    if ($('lbMetaEditForm')) {
      $('lbMetaEditForm').addEventListener('submit', handleSaveLightboxMetadata);
    }
    $('mapRescanBtn').addEventListener('click', () => {
      loadPhotoMap({ rescan: true });
    });
    $('mapFitBoundsBtn').addEventListener('click', () => {
      closeMapClusterSheet();
      state.selectedMapClusterId = null;
      state.selectedMapFilter = null;
      updateMapSelectedHeader();
      renderMapPlacePills();
      fitMapToCoords(getActiveMapPhotos());
      renderMapMarkers();
      renderGallery();
    });
    $('mapClearPlaceBtn').addEventListener('click', () => {
      closeMapClusterSheet();
      state.selectedMapClusterId = null;
      state.selectedMapFilter = null;
      updateMapSelectedHeader();
      renderMapPlacePills();
      fitMapToCoords(getActiveMapPhotos());
      renderMapMarkers();
      renderGallery();
    });
    if ($('mapClusterCloseBtn')) {
      $('mapClusterCloseBtn').addEventListener('click', closeMapClusterSheet);
    }
    if ($('mapClusterFilterGridBtn')) {
      $('mapClusterFilterGridBtn').addEventListener('click', () => {
        if (!activeMapClusterSheetData) return;
        const c = activeMapClusterSheetData;
        state.selectedMapClusterId = null;
        state.selectedMapFilter = {
          id: c.id,
          label: c.label,
          lat: c.lat,
          lng: c.lng,
          count: c.count,
          hashes: new Set((c.hashes || []).map((h) => String(h).toLowerCase())),
        };
        updateMapSelectedHeader();
        renderMapPlacePills();
        renderGallery();
        closeMapClusterSheet();
        const timeline = $('galleryTimeline');
        if (timeline && timeline.scrollIntoView) {
          timeline.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      });
    }
    if ($('photoMapStage')) {
      $('photoMapStage').addEventListener('click', (e) => {
        const target = e.target;
        if (
          target &&
          target.closest &&
          !target.closest('#mapClusterSheet') &&
          !target.closest('.photo-map-pin') &&
          !target.closest('#mapPinHoverCard')
        ) {
          closeMapClusterSheet();
        }
      });
    }

    // Cleanup studio controls
    $('cleanupBtn').addEventListener('click', () => openCleanupModal(true));
    $('closeCleanupModalBtn').addEventListener('click', closeCleanupModal);
    $('cleanupModal').addEventListener('click', (e) => {
      if (e.target === $('cleanupModal')) closeCleanupModal();
    });
    $('cleanupRescanBtn').addEventListener('click', () => openCleanupModal(true));
    document.querySelectorAll('#cleanupTabPills .f-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#cleanupTabPills .f-pill').forEach((b) => b.classList.remove('is-active'));
        btn.classList.add('is-active');
        state.cleanupTab = btn.dataset.cleanupTab || 'similar';
        renderCleanupStudio();
      });
    });
    $('cleanupTrashSelectedBtn').addEventListener('click', () => {
      const hashes = Array.from(state.cleanupSelectedHashes);
      if (hashes.length === 0) return;
      openConfirmModal(
        `Move ${hashes.length} photo(s) to Trash?`,
        'They remain recoverable in Trash for 30 days before permanent deletion.',
        async () => {
          await movePhotosToTrash(hashes);
          state.cleanupSelectedHashes.clear();
          await openCleanupModal(false);
        },
        'Move to Trash'
      );
    });

    $('shareCopyBtn').addEventListener('click', async () => {
      const val = $('shareUrlOutput').value;
      if (!val) return;
      try {
        await navigator.clipboard.writeText(val);
        showToast('Link copied to clipboard!', 'mint');
      } catch {
        $('shareUrlOutput').select();
        document.execCommand('copy');
        showToast('Link copied!', 'mint');
      }
    });

    // Confirm modal
    $('confirmCancelBtn').addEventListener('click', closeConfirmModal);
    $('confirmModal').addEventListener('click', (e) => {
      if (e.target === $('confirmModal')) closeConfirmModal();
    });
    $('confirmOkBtn').addEventListener('click', async () => {
      const cb = state.confirmCallback;
      closeConfirmModal();
      if (cb) await cb();
    });
    if ($('confirmSecondaryBtn')) {
      $('confirmSecondaryBtn').addEventListener('click', async () => {
        const cb = state.confirmSecondaryCallback;
        closeConfirmModal();
        if (cb) await cb();
      });
    }

    // Lightbox controls + keyboard + zoom + swipe
    $('lbCloseBtn').addEventListener('click', closeLightbox);
    $('lbQualityBtn').addEventListener('click', toggleLightboxVideoQuality);
    $('lbSlideshowBtn').addEventListener('click', toggleSlideshow);
    $('lbFavBtn').addEventListener('click', toggleLightboxFavorite);
    $('lbInfoBtn').addEventListener('click', () => $('lbInfoPanel').classList.toggle('hidden'));
    $('lbInfoCloseBtn').addEventListener('click', () => $('lbInfoPanel').classList.add('hidden'));
    $('lbShareBtn').addEventListener('click', () => {
      const photo = state.visibleFlatPhotos[state.lightboxIndex];
      if (photo) openShareModal([photo.hash], photo.originalName || '');
    });
    $('lbAlbumBtn').addEventListener('click', () => {
      const photo = state.visibleFlatPhotos[state.lightboxIndex];
      if (photo) openAlbumPickerModal([photo.hash]);
    });
    $('lbRestoreBtn').addEventListener('click', async () => {
      const photo = state.visibleFlatPhotos[state.lightboxIndex];
      if (!photo) return;
      closeLightbox();
      await restorePhotosFromTrash([photo.hash]);
    });
    $('lbPrevBtn').addEventListener('click', () => {
      if (state.lightboxIndex > 0) {
        stopSlideshow();
        state.lightboxVideoOriginal = false;
        state.lightboxIndex--;
        renderLightboxItem();
      }
    });
    $('lbNextBtn').addEventListener('click', () => {
      if (state.lightboxIndex < state.visibleFlatPhotos.length - 1) {
        stopSlideshow();
        state.lightboxVideoOriginal = false;
        state.lightboxIndex++;
        renderLightboxItem();
      }
    });
    $('lbDownloadBtn').addEventListener('click', downloadLightboxOriginal);
    if ($('lbDownloadSmallBtn')) {
      $('lbDownloadSmallBtn').addEventListener('click', () => {
        const photo = state.visibleFlatPhotos[state.lightboxIndex];
        if (!photo) return;
        $('lbMoreMenu').classList.add('hidden');
        const smallPath = photo.hasDeviceProxy
          ? `/api/photo/${encodeURIComponent(photo.hash)}/device-proxy`
          : `/api/photo/${encodeURIComponent(photo.hash)}?proxy=1&download=1`;
        const url = mediaUrlWithAuth(smallPath);
        const a = document.createElement('a');
        a.href = url;
        a.download = `small_${photo.originalName || photo.hash}`;
        document.body.appendChild(a);
        a.click();
        a.remove();
      });
    }
    $('lbProtectBtn').addEventListener('click', toggleLightboxProtect);
    $('lbDeleteBtn').addEventListener('click', async () => {
      const photo = state.visibleFlatPhotos[state.lightboxIndex];
      if (!photo) return;
      if (state.filterMedia === 'trash' || photo.deletedAt) {
        openConfirmModal(
          `Delete ${photo.originalName} permanently?`,
          'This cannot be undone and removes the full-quality copy from your Cloud immediately.',
          async () => {
            closeLightbox();
            await emptyTrashOnServer([photo.hash]);
          },
          'Delete Forever'
        );
      } else {
        const hashToTrash = photo.hash;
        const nameToTrash = photo.originalName || 'Photo';
        closeLightbox();
        await movePhotosToTrash([hashToTrash], { silentToast: true });
        showUndoToast(
          `Moved "${nameToTrash}" to Trash (30 days)`,
          'Undo',
          async () => {
            await restorePhotosFromTrash([hashToTrash]);
          },
          'amber'
        );
      }
    });

    // Lightbox image double-click zoom, wheel zoom, drag pan, pinch zoom & tap-to-toggle chrome
    const lbImg = $('lbImage');
    let lbDragStart = null;
    let lbDragged = false;
    lbImg.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      if (state.lightboxZoom > 1.05) {
        resetLightboxZoom();
      } else {
        state.lightboxZoom = 2.4;
        state.lightboxPanX = 0;
        state.lightboxPanY = 0;
        applyLightboxZoomTransform();
      }
    });
    lbImg.addEventListener('click', (e) => {
      e.stopPropagation();
      if (lbDragged) {
        lbDragged = false;
        return;
      }
      if (state.lightboxZoom <= 1.05) {
        $('lightbox').classList.toggle('is-immersive');
      }
    });
    $('lbMediaBox').addEventListener(
      'wheel',
      (e) => {
        if (lbImg.classList.contains('hidden')) return;
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.18 : 0.85;
        state.lightboxZoom = Math.min(4.5, Math.max(1, state.lightboxZoom * factor));
        applyLightboxZoomTransform();
      },
      { passive: false }
    );
    lbImg.addEventListener('mousedown', (e) => {
      if (state.lightboxZoom <= 1.05) return;
      e.preventDefault();
      lbDragStart = { x: e.clientX - state.lightboxPanX, y: e.clientY - state.lightboxPanY };
      lbDragged = false;
    });
    window.addEventListener('mousemove', (e) => {
      if (!lbDragStart) return;
      lbDragged = true;
      state.lightboxPanX = e.clientX - lbDragStart.x;
      state.lightboxPanY = e.clientY - lbDragStart.y;
      applyLightboxZoomTransform();
    });
    window.addEventListener('mouseup', () => {
      lbDragStart = null;
    });

    document.addEventListener('keydown', (e) => {
      if (!$('confirmModal').classList.contains('hidden')) {
        if (e.key === 'Escape') closeConfirmModal();
        return;
      }
      if (!$('shareModal').classList.contains('hidden')) {
        if (e.key === 'Escape') closeShareModal();
        return;
      }
      if (!$('manageSharesModal').classList.contains('hidden')) {
        if (e.key === 'Escape') closeManageSharesModal();
        return;
      }
      if (!$('albumModal').classList.contains('hidden')) {
        if (e.key === 'Escape') closeAlbumModal();
        return;
      }
      if (!$('albumPickerModal').classList.contains('hidden')) {
        if (e.key === 'Escape') closeAlbumPickerModal();
        return;
      }
      if (!$('cleanupModal').classList.contains('hidden')) {
        if (e.key === 'Escape') closeCleanupModal();
        return;
      }
      if (!$('loginModal').classList.contains('hidden')) {
        if (e.key === 'Escape') closeLoginModal();
        return;
      }
      if ($('lightbox').classList.contains('hidden')) {
        if (e.key === 'Escape' && $('mapClusterSheet') && !$('mapClusterSheet').classList.contains('hidden')) {
          closeMapClusterSheet();
        }
        return;
      }
      const tag = e.target && e.target.tagName ? e.target.tagName.toUpperCase() : '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target && e.target.isContentEditable)) {
        return;
      }
      if (e.key === 'Escape') closeLightbox();
      else if (e.key === 'ArrowLeft' && state.lightboxIndex > 0) {
        stopSlideshow();
        state.lightboxVideoOriginal = false;
        state.lightboxIndex--;
        renderLightboxItem();
      } else if (e.key === 'ArrowRight' && state.lightboxIndex < state.visibleFlatPhotos.length - 1) {
        stopSlideshow();
        state.lightboxVideoOriginal = false;
        state.lightboxIndex++;
        renderLightboxItem();
      } else if (e.key === ' ' || e.code === 'Space') {
        e.preventDefault();
        const vid = $('lbVideo');
        if (vid && !vid.classList.contains('hidden')) {
          if (vid.paused) vid.play().catch(() => {});
          else vid.pause();
        } else {
          toggleSlideshow();
        }
      } else if (e.key.toLowerCase() === 's') {
        toggleSlideshow();
      } else if (e.key.toLowerCase() === 'q') {
        toggleLightboxVideoQuality();
      } else if (e.key.toLowerCase() === 'f') {
        const favBtn = $('lbFavBtn');
        if (favBtn && !favBtn.classList.contains('hidden')) {
          toggleLightboxFavorite();
        }
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        stopSlideshow();
        $('lbDeleteBtn').click();
      } else if (e.key.toLowerCase() === 'i') {
        $('lbInfoPanel').classList.toggle('hidden');
      }
    });

    let touchStartX = 0;
    let pinchStartDist = 0;
    let pinchStartZoom = 1;
    let lastTapTs = 0;
    $('lbStage').addEventListener(
      'touchstart',
      (e) => {
        if (e.touches.length === 2) {
          const dx = e.touches[0].clientX - e.touches[1].clientX;
          const dy = e.touches[0].clientY - e.touches[1].clientY;
          pinchStartDist = Math.hypot(dx, dy);
          pinchStartZoom = state.lightboxZoom;
        } else if (e.touches.length === 1) {
          touchStartX = e.changedTouches[0].clientX;
          const now = Date.now();
          if (now - lastTapTs < 280 && !lbImg.classList.contains('hidden')) {
            if (state.lightboxZoom > 1.05) resetLightboxZoom();
            else {
              state.lightboxZoom = 2.3;
              applyLightboxZoomTransform();
            }
          }
          lastTapTs = now;
        }
      },
      { passive: true }
    );
    $('lbStage').addEventListener(
      'touchmove',
      (e) => {
        if (e.touches.length === 2 && pinchStartDist > 0 && !lbImg.classList.contains('hidden')) {
          const dx = e.touches[0].clientX - e.touches[1].clientX;
          const dy = e.touches[0].clientY - e.touches[1].clientY;
          const dist = Math.hypot(dx, dy);
          state.lightboxZoom = Math.min(4.5, Math.max(1, pinchStartZoom * (dist / pinchStartDist)));
          applyLightboxZoomTransform();
        }
      },
      { passive: true }
    );
    $('lbStage').addEventListener(
      'touchend',
      (e) => {
        if (e.touches.length < 2) pinchStartDist = 0;
        if (state.lightboxZoom > 1.05) return;
        const dx = e.changedTouches[0].clientX - touchStartX;
        if (Math.abs(dx) < 48) return;
        if (dx > 0 && state.lightboxIndex > 0) {
          stopSlideshow();
          state.lightboxVideoOriginal = false;
          state.lightboxIndex--;
          renderLightboxItem();
        } else if (dx < 0 && state.lightboxIndex < state.visibleFlatPhotos.length - 1) {
          stopSlideshow();
          state.lightboxVideoOriginal = false;
          state.lightboxIndex++;
          renderLightboxItem();
        }
      },
      { passive: true }
    );

    loadMoreObserver.observe($('loadMoreWrap'));
    initInvisibleDragAndDrop();
  }

  async function boot() {
    const bootStart = performance.now();
    initTheme();
    hydrateSunnyMascots();
    initShowcaseInteractions();
    bindEvents();

    // Register PWA Service Worker for installable fullscreen web app experience
    if ('serviceWorker' in navigator && window.isSecureContext) {
      navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
    }

    // 1. Fetch public server capabilities (/api/auth/config)
    try {
      const cfgRes = await fetchWithRetry('/api/auth/config');
      if (cfgRes.ok) {
        const cfg = await cfgRes.json();
        state.serverConfig = {
          googleEnabled: Boolean(cfg.googleEnabled),
          directNodeMedia: cfg.directNodeMedia !== false,
          gatewayUrl: cfg.gatewayUrl ? String(cfg.gatewayUrl).replace(/\/+$/, '') : null,
          hasExternalGateway: Boolean(cfg.hasExternalGateway && cfg.gatewayUrl),
          localNodeId: cfg.localNodeId || null,
        };
        const pill = $('navServerPill');
        pill.classList.add('is-online');
        $('navServerLabel').textContent = 'Online';
      }
    } catch {
      $('navServerLabel').textContent = 'Offline';
    }

    // 2. Complete OAuth PKCE callback if returning from Google, or restore saved session
    const justLoggedIn = await handleOAuthCallbackIfPresent();
    if (!justLoggedIn) {
      state.session = loadStoredSession();
    }

    if (state.session) {
      $('splashStatusText').textContent = 'Syncing your gallery…';
      const check = await verifySession();
      if (check.unauthorized) {
        saveSession(null);
      } else if (!check.ok && check.error) {
        showToast(check.error, 'amber');
      }
    }

    updateAuthUI();
    loadBillingPlans();

    const initialPath = window.location.pathname;
    const urlParams = new URLSearchParams(window.location.search);
    const billingReturn = urlParams.get('billing');

    const wantGallery =
      justLoggedIn ||
      initialPath === '/gallery' ||
      (Boolean(state.session) && initialPath !== '/about' && initialPath !== '/pricing');
    if (wantGallery && state.session) {
      switchView('gallery');
    } else {
      switchView('landing');
    }

    if (initialPath === '/pricing') {
      if (state.session) {
        switchView('gallery');
        setTimeout(() => openBillingModal(), 180);
      } else {
        setTimeout(() => {
          const sec = $('pricingSection');
          if (sec) sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 250);
      }
    } else if (state.session) {
      if (billingReturn === 'success') {
        showToast('Payment received! Refreshing your storage quota…', 'mint');
        setTimeout(() => openBillingModal('<strong>Thank you!</strong> Your subscription is being activated and your storage quota will update immediately.'), 200);
      } else if (billingReturn === 'cancelled') {
        showToast('Checkout was cancelled. Your current plan is unchanged.', 'amber');
      } else {
        // If the user clicked a paid plan before Google Sign-In, open the billing modal automatically
        try {
          const rawPending = sessionStorage.getItem(PENDING_PLAN_STORAGE_KEY);
          if (rawPending) {
            sessionStorage.removeItem(PENDING_PLAN_STORAGE_KEY);
            const pending = JSON.parse(rawPending);
            if (pending && pending.interval) setBillingInterval(pending.interval);
            if (pending && pending.planId && pending.planId !== 'free') {
              setTimeout(() => openBillingModal(), 250);
            }
          }
        } catch {}
      }
    }

    // Ensure the signature Sunny loading animation plays cleanly without abrupt flicker (~480ms min)
    const elapsed = performance.now() - bootStart;
    const minSplashMs = 480;
    setTimeout(() => {
      $('splashLoader').classList.add('is-done');
    }, Math.max(0, minSplashMs - elapsed));
  }

  document.addEventListener('DOMContentLoaded', boot);
})();
