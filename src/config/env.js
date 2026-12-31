/**
 * CONFIGURATION LAYER — Reads `.env` & Builds Normalized Settings
 *
 * Where this belongs: `src/config/env.js`.
 * Where it goes: Imported by `src/app.js` at startup (via `getConfig(overrides)`)
 * and `src/models/userModel.js` (uses `sanitizeUserFolder`).
 *
 * In Node.js, `process.env` holds all environment variables (populated from `.env`
 * by `dotenv.config()`). `getConfig(overrides)` lets tests override settings in memory
 * without touching your real `.env` file.
 */

const os = require('os');
const path = require('path');
require('dotenv').config();

function resolvePath(rootDir, rawPath) {
  const trimmed = String(rawPath || '').trim();
  if (trimmed.startsWith('~/') || trimmed === '~') {
    return path.join(os.homedir(), trimmed.slice(1));
  }
  if (path.isAbsolute(trimmed)) {
    return path.normalize(trimmed);
  }
  return path.resolve(rootDir, trimmed);
}

/**
 * Parses USER_KEYS="key1:folder1,key2:folder2" into a Map of apiKey -> safe folder name.
 */
function parseUserKeys(rawUserKeys) {
  const map = new Map();
  if (!rawUserKeys || typeof rawUserKeys !== 'string') {
    return map;
  }

  const entries = rawUserKeys
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  for (const entry of entries) {
    const colonIdx = entry.indexOf(':');
    if (colonIdx === -1) {
      // If only "mingchun" is given without ":", use "mingchun" as both key and folder name
      const keyAndFolder = entry.trim();
      const safeFolder = sanitizeUserFolder(keyAndFolder);
      if (keyAndFolder && safeFolder) {
        map.set(keyAndFolder, safeFolder);
      }
    } else {
      const key = entry.slice(0, colonIdx).trim();
      const rawFolder = entry.slice(colonIdx + 1).trim();
      const safeFolder = sanitizeUserFolder(rawFolder);
      if (key && safeFolder) {
        map.set(key, safeFolder);
      }
    }
  }

  return map;
}

function sanitizeUserFolder(rawFolder) {
  const normalized = String(rawFolder || '')
    .trim()
    .replace(/\\/g, '/')
    .split('/')
    .map((segment) => segment.replace(/[<>:"|?*\x00-\x1F]/g, '_').trim())
    .filter((segment) => segment && segment !== '.' && segment !== '..')
    .join('/');
  return normalized;
}

function parseListCsv(raw) {
  if (raw instanceof Set) {
    return new Set([...raw].map((s) => String(s || '').trim().toLowerCase()).filter(Boolean));
  }
  if (Array.isArray(raw)) {
    return new Set(raw.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean));
  }
  if (!raw || typeof raw !== 'string') return new Set();
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

/**
 * Strict fail-closed check: returns `true` ONLY when `HOME_NODE_ALLOWED_USERS` is non-empty
 * AND the caller's lowercased email, user ID (`id`/`sub`), or folder key is in the allowlist.
 */
function canUseHomeNode(user, config) {
  const allowed = config && config.homeNodeAllowedUsers;
  if (!(allowed instanceof Set) || allowed.size === 0) {
    return false;
  }
  if (!user || typeof user !== 'object') {
    return false;
  }
  const candidates = [
    user.email,
    user.userEmail,
    user.id,
    user.sub,
    user.userSub,
    user.folderName,
  ];
  for (const raw of candidates) {
    const clean = String(raw || '').trim().toLowerCase();
    if (clean && allowed.has(clean)) {
      return true;
    }
  }
  return false;
}

/**
 * Normalizes a storage node URL without forcing HTTPS.
 * Explicit `http://` or `https://` schemes are preserved; scheme-less hosts default
 * to `http://` (or `https://` if port `:443`) so LAN/VPN/IP storage nodes work over HTTP.
 */
function normalizeNodeUrl(rawUrl, defaultProtocol = 'http') {
  const trimmed = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  const proto = /:443(?:\/|$)/.test(trimmed) ? 'https' : defaultProtocol;
  return `${proto}://${trimmed}`;
}

/**
 * Parses STORAGE_NODES="node1=https://s1.example.com,node2=http://192.168.1.50:3000"
 * into [{ id, url }].
 */
function parseStorageNodes(rawNodes) {
  if (Array.isArray(rawNodes)) {
    return rawNodes
      .map((item) => ({
        id: String(item.id || '').trim(),
        url: normalizeNodeUrl(item.url, 'http'),
      }))
      .filter((item) => item.id && item.url);
  }
  if (!rawNodes || typeof rawNodes !== 'string') return [];

  const nodes = [];
  const seen = new Set();
  for (const entry of rawNodes.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    const id = (eqIdx !== -1 ? trimmed.slice(0, eqIdx) : `node${nodes.length + 1}`).trim();
    const rawUrl = eqIdx !== -1 ? trimmed.slice(eqIdx + 1) : trimmed;
    const url = normalizeNodeUrl(rawUrl, 'http');
    if (id && url && !seen.has(id)) {
      seen.add(id);
      nodes.push({ id, url });
    }
  }
  return nodes;
}

/**
 * Parses comma-separated pairs like "alice@gmail.com=node2" or "mingchun:50".
 */
function parsePairMap(raw, valueTransform = (v) => v) {
  const map = new Map();
  if (raw instanceof Map) {
    for (const [k, v] of raw.entries()) {
      const cleanKey = String(k || '').trim().toLowerCase();
      if (cleanKey) map.set(cleanKey, valueTransform(v));
    }
    return map;
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      const cleanKey = String(k || '').trim().toLowerCase();
      if (cleanKey) map.set(cleanKey, valueTransform(v));
    }
    return map;
  }
  if (!raw || typeof raw !== 'string') return map;

  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    const sepIdx = eqIdx !== -1 ? eqIdx : trimmed.indexOf(':');
    if (sepIdx === -1) continue;
    const key = trimmed.slice(0, sepIdx).trim().toLowerCase();
    const val = trimmed.slice(sepIdx + 1).trim();
    if (key && val !== '') {
      map.set(key, valueTransform(val));
    }
  }
  return map;
}

function normalizeNodeAllocationMode(rawMode) {
  const clean = String(rawMode || 'ordered').trim().toLowerCase();
  if (clean === 'hash' || clean === 'rendezvous') return 'hash';
  return 'ordered';
}

function gbToBytes(rawGb) {
  const num = Number(rawGb);
  if (!Number.isFinite(num) || num <= 0) return 0;
  // Use SI base-10 GB (1000^3) to match iOS ByteCountFormatter (.file), so 5000 GB displays as 5 TB
  return Math.round(num * 1000 * 1000 * 1000);
}

function parseTrustProxy(rawValue) {
  if (rawValue === undefined || rawValue === null || rawValue === '') return 1;
  if (typeof rawValue === 'boolean') return rawValue;
  if (typeof rawValue === 'number' && Number.isFinite(rawValue)) return Math.max(0, Math.floor(rawValue));
  const trimmed = String(rawValue).trim();
  if (!trimmed) return 1;
  const lower = trimmed.toLowerCase();
  if (lower === 'true') return true;
  if (lower === 'false') return false;
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  return trimmed;
}

function getConfig(overrides = {}) {
  const rootDir = path.resolve(__dirname, '..', '..');
  const defaultStorage =
    process.platform === 'linux' ? '/home/ubuntu/gdrive/photoHUB' : './uploads';

  const storageDir = resolvePath(
    rootDir,
    overrides.storageDir || process.env.STORAGE_DIR || defaultStorage
  );
  const dataDir = resolvePath(
    rootDir,
    overrides.dataDir || process.env.DATA_DIR || './data'
  );

  const rawUserKeys = overrides.userKeys ?? process.env.USER_KEYS ?? '';
  const userKeyMap =
    rawUserKeys instanceof Map ? rawUserKeys : parseUserKeys(rawUserKeys);

  const rawEnvMaxMb = Number(process.env.MAX_FILE_SIZE_MB);
  const effectiveMaxMb =
    overrides.maxFileSizeMb !== undefined
      ? Number(overrides.maxFileSizeMb)
      : Number.isFinite(rawEnvMaxMb) && rawEnvMaxMb >= 5000
        ? rawEnvMaxMb
        : 50000;

  const DEFAULT_FREE_QUOTA_BYTES_FALLBACK = 20 * 1024 * 1024 * 1024; // 20 GiB
  const freeTierQuotaBytes = (() => {
    if (overrides.freeTierQuotaBytes !== undefined) {
      return Math.max(0, Number(overrides.freeTierQuotaBytes) || 0);
    }
    if (overrides.defaultFreeQuotaBytes !== undefined) {
      return Math.max(0, Number(overrides.defaultFreeQuotaBytes) || 0);
    }
    if (process.env.DEFAULT_FREE_QUOTA_BYTES !== undefined && String(process.env.DEFAULT_FREE_QUOTA_BYTES).trim() !== '') {
      return Math.max(0, Number(process.env.DEFAULT_FREE_QUOTA_BYTES) || 0);
    }
    if (overrides.freeTierQuotaGb !== undefined) {
      return gbToBytes(overrides.freeTierQuotaGb);
    }
    if (overrides.defaultFreeQuotaGb !== undefined) {
      return Math.max(0, Math.round(Number(overrides.defaultFreeQuotaGb) * 1024 * 1024 * 1024) || 0);
    }
    if (process.env.DEFAULT_FREE_QUOTA_GB !== undefined && String(process.env.DEFAULT_FREE_QUOTA_GB).trim() !== '') {
      return Math.max(0, Math.round(Number(process.env.DEFAULT_FREE_QUOTA_GB) * 1024 * 1024 * 1024) || 0);
    }
    if (process.env.FREE_TIER_QUOTA_GB !== undefined && String(process.env.FREE_TIER_QUOTA_GB).trim() !== '') {
      return gbToBytes(process.env.FREE_TIER_QUOTA_GB);
    }
    return DEFAULT_FREE_QUOTA_BYTES_FALLBACK;
  })();

  const defaultQuotaBytes =
    overrides.defaultQuotaBytes !== undefined
      ? Math.max(0, Number(overrides.defaultQuotaBytes) || 0)
      : gbToBytes(overrides.defaultQuotaGb ?? process.env.DEFAULT_QUOTA_GB ?? 0);

  const s3OrphanMaxAgeMinutes = Math.max(
    1,
    Number(overrides.s3OrphanMaxAgeMinutes ?? process.env.S3_ORPHAN_MAX_AGE_MINUTES ?? 60) || 60
  );
  const quotaReservationTtlMinutes = Math.max(
    1,
    Number(overrides.quotaReservationTtlMinutes ?? process.env.QUOTA_RESERVATION_TTL_MINUTES ?? 20) || 20
  );

  const userQuotaMap = parsePairMap(
    overrides.userQuotas ?? process.env.USER_QUOTAS ?? '',
    (v) => gbToBytes(v)
  );
  if (overrides.userQuotaBytes) {
    for (const [k, v] of parsePairMap(overrides.userQuotaBytes, (x) => Math.max(0, Number(x) || 0))) {
      userQuotaMap.set(k, v);
    }
  }

  const userFolderMap = parsePairMap(
    overrides.userFolders ?? process.env.USER_FOLDERS ?? '',
    (v) => {
      const trimmed = String(v || '').trim();
      if (trimmed === '/' || trimmed.toLowerCase() === 'root' || trimmed === '.') {
        return '__ROOT__';
      }
      return sanitizeUserFolder(trimmed);
    }
  );

  const publicUrl = String(overrides.publicUrl ?? process.env.PUBLIC_URL ?? '')
    .trim()
    .replace(/\/+$/, '');
  const clientGatewayUrl = String(
    overrides.clientGatewayUrl ?? process.env.CLIENT_GATEWAY_URL ?? publicUrl
  )
    .trim()
    .replace(/\/+$/, '');
  const rawFallbackGateways =
    overrides.clientFallbackGatewayUrls ?? process.env.CLIENT_FALLBACK_GATEWAY_URLS ?? '';
  const clientFallbackGatewayUrls = Array.isArray(rawFallbackGateways)
    ? rawFallbackGateways.map((u) => String(u || '').trim().replace(/\/+$/, '')).filter(Boolean)
    : String(rawFallbackGateways)
        .split(',')
        .map((u) => u.trim().replace(/\/+$/, ''))
        .filter(Boolean);

  return {
    port: Number(overrides.port ?? process.env.PORT ?? 3000),
    webPort: Number(overrides.webPort ?? process.env.WEB_PORT ?? 4000),
    protocol: String(overrides.protocol ?? process.env.PROTOCOL ?? 'http')
      .trim()
      .toLowerCase(),
    sslCertPath: (overrides.sslCertPath ?? process.env.SSL_CERT_PATH ?? '').trim(),
    sslKeyPath: (overrides.sslKeyPath ?? process.env.SSL_KEY_PATH ?? '').trim(),
    publicUrl,
    clientGatewayUrl,
    clientFallbackGatewayUrls,
    publicWebUrl: String(overrides.publicWebUrl ?? process.env.PUBLIC_WEB_URL ?? '')
      .trim()
      .replace(/\/+$/, ''),
    // Optional URL of the existing PhotoHub VPS / Auth Gateway backend (e.g. https://photohub.yourdomain.com).
    // When set on a storage node or standalone webpage host, the webpage signs in through this existing user
    // backend and fetches each user's assigned storage node from it automatically.
    gatewayUrl: normalizeNodeUrl(
      overrides.gatewayUrl ?? process.env.GATEWAY_URL ?? process.env.AUTH_GATEWAY_URL ?? '',
      'https'
    ),
    // Allow browsers on the web gallery to fetch thumbnails/media directly from their allocated HTTPS storage node
    // (automatically falls back to the VPS Gateway `/api/web-node/*` proxy if unreachable or HTTP-only).
    directNodeMedia:
      String(overrides.directNodeMedia ?? process.env.DIRECT_NODE_MEDIA ?? 'true')
        .trim()
        .toLowerCase() !== 'false',
    corsAllowedOrigins: String(
      overrides.corsAllowedOrigins ?? process.env.CORS_ALLOWED_ORIGINS ?? ''
    )
      .split(',')
      .map((s) => s.trim().replace(/\/+$/, ''))
      .filter(Boolean),
    storageDir,
    dataDir,
    hashIndexFile: path.join(dataDir, 'hash-index.json'),
    apiKey: (overrides.apiKey ?? process.env.API_KEY ?? '').trim(),
    userKeyMap, // Map<apiKey, folderName>
    userFolderMap, // Map<lowercaseEmail, safeFolder | '__ROOT__'>
    requireAuth:
      String(overrides.requireAuth ?? process.env.REQUIRE_AUTH ?? 'false')
        .trim()
        .toLowerCase() === 'true',
    googleClientId: String(
      overrides.googleClientId ?? process.env.GOOGLE_CLIENT_ID ?? ''
    ).trim(),
    googleClientSecret: String(
      overrides.googleClientSecret ?? process.env.GOOGLE_CLIENT_SECRET ?? ''
    ).trim(),
    googleMapsApiKey: String(
      overrides.googleMapsApiKey ?? process.env.GOOGLE_MAPS_API_KEY ?? ''
    ).trim(),
    allowedGoogleDomains:
      overrides.allowedGoogleDomains instanceof Set
        ? overrides.allowedGoogleDomains
        : parseListCsv(
            overrides.allowedGoogleDomains ?? process.env.ALLOWED_GOOGLE_DOMAINS ?? ''
          ),
    allowedGoogleEmails:
      overrides.allowedGoogleEmails instanceof Set
        ? overrides.allowedGoogleEmails
        : parseListCsv(
            overrides.allowedGoogleEmails ?? process.env.ALLOWED_GOOGLE_EMAILS ?? ''
          ),
    authSessionSecret: String(
      overrides.authSessionSecret ?? process.env.AUTH_SESSION_SECRET ?? ''
    ).trim(),
    sessionTtlSeconds: Math.max(
      60,
      Number(overrides.sessionTtlSeconds ?? process.env.AUTH_SESSION_TTL_SECONDS ?? 30 * 24 * 3600) || 30 * 24 * 3600
    ),
    nodeId: String(overrides.nodeId ?? process.env.NODE_ID ?? '').trim(),
    storageNodes: parseStorageNodes(
      overrides.storageNodes ?? process.env.STORAGE_NODES ?? ''
    ),
    nodeAllocationMode: normalizeNodeAllocationMode(
      overrides.nodeAllocationMode ?? process.env.NODE_ALLOCATION_MODE ?? 'ordered'
    ),
    userNodeMap: parsePairMap(
      overrides.userNodeMap ?? process.env.USER_NODE_MAP ?? '',
      (v) => String(v).trim()
    ),
    freeTierQuotaBytes,
    defaultQuotaBytes,
    userQuotaMap, // Map<lowercaseIdentifier, quotaBytes>
    s3OrphanMaxAgeMinutes,
    quotaReservationTtlMinutes,
    serverCapacityBytes: gbToBytes(
      overrides.serverCapacityGb ?? process.env.SERVER_CAPACITY_GB ?? 0
    ),
    minFreeDiskBytes: gbToBytes(
      overrides.minFreeDiskGb ?? process.env.MIN_FREE_DISK_GB ?? 0
    ),
    maxUsers: Math.max(
      0,
      Math.floor(Number(overrides.maxUsers ?? process.env.MAX_USERS ?? 0) || 0)
    ),
    adminKey: String(overrides.adminKey ?? process.env.ADMIN_KEY ?? '').trim(),
    adminToken: String(overrides.adminToken ?? process.env.ADMIN_TOKEN ?? '').trim(),
    adminEmails:
      overrides.adminEmails instanceof Set
        ? overrides.adminEmails
        : parseListCsv(overrides.adminEmails ?? process.env.ADMIN_EMAILS ?? ''),
    maxFileSizeBytes: effectiveMaxMb * 1024 * 1024,
    // Cap RAM-buffered multipart uploads (large videos stream via raw binary or chunked upload)
    maxMultipartFileBytes: Math.min(
      effectiveMaxMb * 1024 * 1024,
      Math.max(
        10,
        Number(overrides.maxMultipartMb ?? process.env.MAX_MULTIPART_MB ?? 150) || 150
      ) *
        1024 *
        1024
    ),
    // Backend abuse / DoS & brute-force rate-limiting guardrails
    rateLimit: {
      enabled:
        String(overrides.rateLimitEnabled ?? process.env.RATE_LIMIT_ENABLED ?? 'true')
          .trim()
          .toLowerCase() !== 'false',
      apiMaxPerMin: Math.max(
        30,
        Number(overrides.rateLimitApiMaxPerMin ?? process.env.RATE_LIMIT_MAX_PER_MIN ?? 1500) || 1500
      ),
      mediaMaxPerMin: Math.max(
        60,
        Number(overrides.rateLimitMediaMaxPerMin ?? process.env.MEDIA_RATE_LIMIT_MAX_PER_MIN ?? 6000) || 6000
      ),
      authFailMaxPer15Min: Math.max(
        3,
        Number(overrides.rateLimitAuthFailMax ?? process.env.AUTH_FAIL_MAX_PER_15M ?? 25) || 25
      ),
      shareFailMaxPer15Min: Math.max(
        3,
        Number(overrides.rateLimitShareFailMax ?? process.env.SHARE_FAIL_MAX_PER_15M ?? 15) || 15
      ),
      heavyMaxPerMin: Math.max(
        5,
        Number(overrides.rateLimitHeavyMaxPerMin ?? process.env.HEAVY_OP_MAX_PER_MIN ?? 30) || 30
      ),
    },
    // Express `trust proxy` setting (default 1 hop; use 2 for Cloudflare + Nginx/Caddy, boolean, or 'loopback')
    trustProxy: parseTrustProxy(overrides.trustProxy ?? process.env.TRUST_PROXY),
    // Optional Sign in with Apple client IDs (comma-separated iOS Bundle ID / Services ID, e.g. com.photohub.compressor)
    appleClientIds: String(overrides.appleClientId ?? process.env.APPLE_CLIENT_ID ?? '')
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean),
    // Android App Links SHA-256 cert fingerprints (comma-separated, e.g. local release keystore + Google Play App Signing)
    androidAppLinkSha256Fingerprints: (() => {
      const raw =
        overrides.androidAppLinkSha256Fingerprints ??
        process.env.ANDROID_APP_LINK_SHA256_FINGERPRINTS ??
        '';
      if (Array.isArray(raw)) {
        return raw.map((s) => String(s || '').trim()).filter(Boolean);
      }
      return String(raw)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    })(),
    // Set SCAN_STORAGE_ON_STARTUP=false if using a large remote rclone/gdrive mount to avoid slow startup scans
    scanStorageOnStartup:
      String(
        overrides.scanStorageOnStartup ??
          process.env.SCAN_STORAGE_ON_STARTUP ??
          'true'
      ).toLowerCase() !== 'false',
    // Storage mode: 'disk' (default: direct to server STORAGE_DIR) or 's3' (all originals & proxies in MEGA S4 / S3 / MinIO / R2)
    storageBackend: (() => {
      const raw = String(overrides.storageBackend ?? process.env.STORAGE_BACKEND ?? 'disk')
        .trim()
        .toLowerCase();
      if (raw === 's3' || raw === 's4' || raw === 'mega-s4' || raw === 'megas4' || raw === 'object') {
        return 's3';
      }
      return 'disk';
    })(),
    // Server-driven hybrid routing mode: 's3' | 'home_node' | 'hybrid' (default 's3')
    storageMode: (() => {
      const raw = String(overrides.storageMode ?? process.env.STORAGE_MODE ?? 's3')
        .trim()
        .toLowerCase();
      if (raw === 'home_node' || raw === 'hybrid' || raw === 's3') return raw;
      return 's3';
    })(),
    // Internal Home Storage Node (Tailscale/VPN) — NEVER exposed to non-admin clients
    homeNode: {
      url: normalizeNodeUrl(overrides.homeNodeUrl ?? process.env.HOME_NODE_URL ?? '', 'http'),
      apiKey: String(overrides.homeNodeApiKey ?? process.env.HOME_NODE_API_KEY ?? '').trim(),
    },
    // Fail-closed allowlist of emails / user IDs permitted to use the Home Storage Node
    homeNodeAllowedUsers: parseListCsv(
      overrides.homeNodeAllowedUsers ?? process.env.HOME_NODE_ALLOWED_USERS ?? ''
    ),
    blockHomeNodePoolSharing:
      String(
        overrides.blockHomeNodePoolSharing ??
          process.env.BLOCK_HOME_NODE_POOL_SHARING ??
          'false'
      ).toLowerCase() === 'true',
    hybridPrimaryTarget: (() => {
      const raw = String(overrides.hybridPrimaryTarget ?? process.env.HYBRID_PRIMARY_TARGET ?? 'home_node')
        .trim()
        .toLowerCase();
      return raw === 's3' ? 's3' : 'home_node';
    })(),
    hybridFallbackToS3:
      String(
        overrides.hybridFallbackToS3 ??
          process.env.HYBRID_FALLBACK_TO_S3 ??
          'true'
      ).toLowerCase() !== 'false',
    // Device-proxy mirror storage target: 'same_as_original' (default) or 'home_node'
    deviceProxyTarget: (() => {
      const raw = String(overrides.deviceProxyTarget ?? process.env.DEVICE_PROXY_TARGET ?? 'same_as_original')
        .trim()
        .toLowerCase();
      return raw === 'home_node' ? 'home_node' : 'same_as_original';
    })(),
    deviceProxyMaxBytes:
      Math.max(
        1,
        Number(overrides.deviceProxyMaxMb ?? process.env.DEVICE_PROXY_MAX_MB ?? 50) || 50
      ) *
      1024 *
      1024,
    // Optional S3 / MEGA S4 / MinIO / R2 configuration (leave STORAGE_BACKEND=disk to store directly on server)
    s3: {
      endpoint: (overrides.s3Endpoint ?? process.env.S3_ENDPOINT ?? '').trim(),
      region: (overrides.s3Region ?? process.env.S3_REGION ?? 'us-east-1').trim(),
      bucket: (overrides.s3Bucket ?? process.env.S3_BUCKET ?? '').trim(),
      prefix: String(overrides.s3Prefix ?? process.env.S3_PREFIX ?? '')
        .trim()
        .replace(/^\/+|\/+$/g, ''),
      accessKeyId: (overrides.s3AccessKeyId ?? process.env.S3_ACCESS_KEY_ID ?? '').trim(),
      secretAccessKey: (overrides.s3SecretAccessKey ?? process.env.S3_SECRET_ACCESS_KEY ?? '').trim(),
      forcePathStyle:
        String(
          overrides.s3ForcePathStyle ??
            process.env.S3_FORCE_PATH_STYLE ??
            'true'
        ).toLowerCase() !== 'false',
      // Stream S3 reads through the backend (true) or 302 redirect directly to S3 presigned GET (false)
      streamProxy:
        String(
          overrides.s3StreamProxy ??
            process.env.S3_STREAM_PROXY ??
            'true'
        ).toLowerCase() !== 'false',
      // Confirm mode for /api/upload/confirm: 'head' (zero-gateway HeadObject) or 'stream' (full SHA-256 download)
      confirmVerifyMode: (() => {
        const raw = String(
          overrides.s3ConfirmVerifyMode ??
            process.env.S3_CONFIRM_VERIFY_MODE ??
            ''
        ).trim().toLowerCase();
        if (raw === 'head' || raw === 'stream') return raw;
        const hasS3Creds = Boolean(
          String(overrides.s3Endpoint ?? process.env.S3_ENDPOINT ?? '').trim() &&
          String(overrides.s3Bucket ?? process.env.S3_BUCKET ?? '').trim() &&
          String(overrides.s3AccessKeyId ?? process.env.S3_ACCESS_KEY_ID ?? '').trim() &&
          String(overrides.s3SecretAccessKey ?? process.env.S3_SECRET_ACCESS_KEY ?? '').trim()
        );
        const backendRaw = String(overrides.storageBackend ?? process.env.STORAGE_BACKEND ?? 'disk').trim().toLowerCase();
        const isDirectS3 = backendRaw === 's3' || backendRaw === 's4' || backendRaw === 'mega-s4' || backendRaw === 'megas4' || backendRaw === 'object';
        return (isDirectS3 || hasS3Creds) ? 'head' : 'stream';
      })(),
      multipartThresholdBytes:
        Math.max(
          5,
          Number(overrides.s3MultipartThresholdMb ?? process.env.S3_MULTIPART_THRESHOLD_MB ?? 64) || 64
        ) *
        1024 *
        1024,
      multipartPartSizeBytes:
        Math.max(
          5,
          Number(overrides.s3MultipartPartSizeMb ?? process.env.S3_MULTIPART_PART_SIZE_MB ?? 16) || 16
        ) *
        1024 *
        1024,
      maxSockets: Math.max(
        4,
        Math.floor(Number(overrides.s3MaxSockets ?? process.env.S3_MAX_SOCKETS ?? 128) || 128)
      ),
      checksumMode: (() => {
        const raw = String(
          overrides.s3ChecksumMode ?? process.env.S3_CHECKSUM_MODE ?? 'WHEN_REQUIRED'
        )
          .trim()
          .toUpperCase();
        return raw === 'WHEN_SUPPORTED' ? 'WHEN_SUPPORTED' : 'WHEN_REQUIRED';
      })(),
    },
    // Plain SSD Staging Write-Back Buffer + LRU Read Cache in front of S3 / Garage S3
    ssdBuffer: (() => {
      const enabled =
        String(overrides.s3SsdBufferEnabled ?? process.env.S3_SSD_BUFFER_ENABLED ?? 'false')
          .trim()
          .toLowerCase() === 'true';
      const rawStagingDir = overrides.vpsStagingDir ?? process.env.VPS_STAGING_DIR ?? '';
      const rawCacheDir = overrides.vpsCacheDir ?? process.env.VPS_CACHE_DIR ?? '';
      const stagingDir = rawStagingDir
        ? resolvePath(rootDir, rawStagingDir)
        : path.join(dataDir, 'staging');
      const cacheDir = rawCacheDir
        ? resolvePath(rootDir, rawCacheDir)
        : path.join(dataDir, 'cache');

      const GIB = 1024 * 1024 * 1024;
      const MIB = 1024 * 1024;
      const stagingMaxBytes =
        overrides.vpsStagingMaxBytes !== undefined
          ? Math.max(1024, Math.floor(Number(overrides.vpsStagingMaxBytes) || 0))
          : Math.max(
              1024,
              Math.round((Number(overrides.vpsStagingMaxGb ?? process.env.VPS_STAGING_MAX_GB ?? 20) || 20) * GIB)
            );
      const cacheMaxBytes =
        overrides.vpsCacheMaxBytes !== undefined
          ? Math.max(0, Math.floor(Number(overrides.vpsCacheMaxBytes) || 0))
          : Math.max(
              0,
              Math.round((Number(overrides.vpsCacheMaxGb ?? process.env.VPS_CACHE_MAX_GB ?? 30) || 30) * GIB)
            );
      const minFreeBytes =
        overrides.vpsMinFreeBytes !== undefined
          ? Math.max(0, Math.floor(Number(overrides.vpsMinFreeBytes) || 0))
          : Math.max(
              0,
              Math.round((Number(overrides.vpsMinFreeGb ?? process.env.VPS_MIN_FREE_GB ?? 10) || 10) * GIB)
            );
      const cachePinDeviceProxies =
        String(overrides.cachePinDeviceProxies ?? process.env.CACHE_PIN_DEVICE_PROXIES ?? 'true')
          .trim()
          .toLowerCase() !== 'false';
      const drainConcurrency = Math.max(
        1,
        Math.floor(Number(overrides.stagingDrainConcurrency ?? process.env.STAGING_DRAIN_CONCURRENCY ?? 2) || 2)
      );
      const drainLargeThresholdBytes =
        overrides.stagingDrainLargeThresholdBytes !== undefined
          ? Math.max(1024, Math.floor(Number(overrides.stagingDrainLargeThresholdBytes) || 0))
          : Math.max(
              1,
              Number(overrides.stagingDrainLargeThresholdMb ?? process.env.STAGING_DRAIN_LARGE_THRESHOLD_MB ?? 50) || 50
            ) * MIB;
      const drainLargeConcurrency = Math.max(
        1,
        Math.floor(
          Number(overrides.stagingDrainLargeConcurrency ?? process.env.STAGING_DRAIN_LARGE_CONCURRENCY ?? 1) || 1
        )
      );
      const drainPollMs = Math.max(
        50,
        Math.floor(Number(overrides.stagingDrainPollMs ?? process.env.STAGING_DRAIN_POLL_MS ?? 5000) || 5000)
      );
      const drainMaxRetries = Math.max(
        1,
        Math.floor(Number(overrides.stagingDrainMaxRetries ?? process.env.STAGING_DRAIN_MAX_RETRIES ?? 12) || 12)
      );
      const multipartPartSizeBytes =
        overrides.stagingMultipartPartSizeBytes !== undefined
          ? Math.max(5 * MIB, Math.floor(Number(overrides.stagingMultipartPartSizeBytes) || 5 * MIB))
          : Math.max(
              5,
              Number(overrides.stagingMultipartPartSizeMb ?? process.env.STAGING_MULTIPART_PART_SIZE_MB ?? 8) || 8
            ) * MIB;
      const multipartQueueSize = Math.max(
        1,
        Math.min(
          16,
          Math.floor(Number(overrides.stagingMultipartQueueSize ?? process.env.STAGING_MULTIPART_QUEUE_SIZE ?? 4) || 4)
        )
      );

      return {
        enabled,
        stagingDir,
        cacheDir,
        stagingMaxBytes,
        cacheMaxBytes,
        minFreeBytes,
        cachePinDeviceProxies,
        drainConcurrency,
        drainLargeThresholdBytes,
        drainLargeConcurrency,
        drainPollMs,
        drainMaxRetries,
        multipartPartSizeBytes,
        multipartQueueSize,
        // Test-only hooks (undefined in production)
        statfsFn: typeof overrides.ssdBufferStatfsFn === 'function' ? overrides.ssdBufferStatfsFn : null,
        backoffScheduleMs: Array.isArray(overrides.stagingDrainBackoffMs) ? overrides.stagingDrainBackoffMs : null,
        tmpMaxAgeMs:
          overrides.ssdBufferTmpMaxAgeMs !== undefined
            ? Math.max(0, Number(overrides.ssdBufferTmpMaxAgeMs) || 0)
            : 60 * 60 * 1000,
      };
    })(),
    billing: (() => {
      const stripeSecretKey = String(overrides.stripeSecretKey ?? process.env.STRIPE_SECRET_KEY ?? '').trim();
      const rawProvider = String(overrides.billingProvider ?? process.env.BILLING_PROVIDER ?? '')
        .trim()
        .toLowerCase();
      const provider = rawProvider || (stripeSecretKey ? 'stripe' : 'manual');
      const paygRateRaw = Number(
        overrides.paygRateSenPerGbMonth ?? process.env.PAYG_RATE_SEN_PER_GB_MONTH ?? 4.5
      );
      const paygMaxGbRaw = Number(
        overrides.paygMaxQuotaGb ?? process.env.PAYG_MAX_QUOTA_GB ?? 5120
      );
      const paygRunwayRaw = Number(
        overrides.paygMinRunwayDays ?? process.env.PAYG_MIN_RUNWAY_DAYS ?? 3
      );
      return {
        provider,
        currency: String(overrides.billingCurrency ?? process.env.BILLING_CURRENCY ?? 'MYR')
          .trim()
          .toUpperCase(),
        plansJson: overrides.billingPlansJson ?? process.env.BILLING_PLANS_JSON ?? '',
        paygRateSenPerGbMonth: Number.isFinite(paygRateRaw) && paygRateRaw > 0 ? paygRateRaw : 4.5,
        paygMaxQuotaGb: Number.isFinite(paygMaxGbRaw) && paygMaxGbRaw > 0 ? Math.floor(paygMaxGbRaw) : 5120,
        paygMinRunwayDays: Number.isFinite(paygRunwayRaw) && paygRunwayRaw >= 1 ? Math.floor(paygRunwayRaw) : 3,
        stripeSecretKey,
        stripeWebhookSecret: String(overrides.stripeWebhookSecret ?? process.env.STRIPE_WEBHOOK_SECRET ?? '').trim(),
        stripePrices: {
          plus_monthly: String(overrides.stripePricePlusMonthly ?? process.env.STRIPE_PRICE_PLUS_MONTHLY ?? '').trim(),
          plus_yearly: String(overrides.stripePricePlusYearly ?? process.env.STRIPE_PRICE_PLUS_YEARLY ?? '').trim(),
          pro_monthly: String(overrides.stripePriceProMonthly ?? process.env.STRIPE_PRICE_PRO_MONTHLY ?? '').trim(),
          pro_yearly: String(overrides.stripePriceProYearly ?? process.env.STRIPE_PRICE_PRO_YEARLY ?? '').trim(),
          ultra_monthly: String(overrides.stripePriceUltraMonthly ?? process.env.STRIPE_PRICE_ULTRA_MONTHLY ?? '').trim(),
          ultra_yearly: String(overrides.stripePriceUltraYearly ?? process.env.STRIPE_PRICE_ULTRA_YEARLY ?? '').trim(),
        },
        chipApiKey: String(overrides.chipApiKey ?? process.env.CHIP_API_KEY ?? '').trim(),
        chipBrandId: String(overrides.chipBrandId ?? process.env.CHIP_BRAND_ID ?? '').trim(),
        chipWebhookSecret: String(overrides.chipWebhookSecret ?? process.env.CHIP_WEBHOOK_SECRET ?? '').trim(),
        billplzApiKey: String(overrides.billplzApiKey ?? process.env.BILLPLZ_API_KEY ?? '').trim(),
        billplzCollectionId: String(overrides.billplzCollectionId ?? process.env.BILLPLZ_COLLECTION_ID ?? '').trim(),
        billplzXSignatureKey: String(overrides.billplzXSignatureKey ?? process.env.BILLPLZ_X_SIGNATURE_KEY ?? '').trim(),
      };
    })(),
    // Hardware-accelerated video proxy transcoding (NVIDIA NVENC on GPU storage nodes, auto CPU fallback on VPS)
    videoTranscode: (() => {
      const rawMode = String(overrides.videoHwaccel ?? process.env.VIDEO_HWACCEL ?? 'auto')
        .trim()
        .toLowerCase();
      let hwaccel = 'auto';
      if (rawMode === 'nvenc' || rawMode === 'cuda' || rawMode === 'nvidia' || rawMode === 'gpu' || rawMode === 'h264_nvenc') {
        hwaccel = 'nvenc';
      } else if (rawMode === 'cpu' || rawMode === 'none' || rawMode === 'off' || rawMode === 'software' || rawMode === 'libx264') {
        hwaccel = 'cpu';
      }

      const rawPreset = String(overrides.nvencPreset ?? process.env.NVENC_PRESET ?? 'p4')
        .trim()
        .toLowerCase();
      const nvencPreset = /^p[1-7]$/.test(rawPreset) ? rawPreset : 'p4';

      const rawFfmpegConc = Number(overrides.ffmpegConcurrency ?? process.env.FFMPEG_CONCURRENCY ?? 0);
      const ffmpegConcurrency =
        Number.isFinite(rawFfmpegConc) && rawFfmpegConc > 0
          ? Math.min(8, Math.max(1, Math.floor(rawFfmpegConc)))
          : 0; // 0 = auto (3 when NVENC active, 1 on CPU)

      const rawQueueConc = Number(overrides.proxyQueueConcurrency ?? process.env.PROXY_QUEUE_CONCURRENCY ?? 0);
      const proxyQueueConcurrency =
        Number.isFinite(rawQueueConc) && rawQueueConc > 0
          ? Math.min(8, Math.max(1, Math.floor(rawQueueConc)))
          : 0; // 0 = auto (3 when NVENC requested/active, 2 on CPU)

      return {
        hwaccel,
        nvencPreset,
        ffmpegConcurrency,
        proxyQueueConcurrency,
      };
    })(),
  };
}

module.exports = { getConfig, resolvePath, parseUserKeys, sanitizeUserFolder, normalizeNodeUrl, gbToBytes, canUseHomeNode };
