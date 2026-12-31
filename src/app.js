/**
 * EXPRESS APPLICATION FACTORY — Connects Every Layer Together
 *
 * Where this belongs: Application wiring module (imported by `src/server.js`).
 *
 * How a request travels through PhotoHub (top to bottom):
 *   Client HTTP request
 *     -> src/server.js (HTTP/HTTPS listener)
 *     -> src/app.js (Express body parsers)
 *     -> src/routes/index.js (`/api/*` routing table)
 *        ├── Public endpoints (`publicRoutes.js`: `/api/health`, `/api/auth/*`)
 *        ├── src/middleware/authMiddleware.js (verifies JWT/API key & sets `req.userContext`)
 *        └── Protected endpoints (`accountRoutes`, `uploadRoutes`, `proxyRoutes`, `photoRoutes`)
 *     -> src/controllers/* (handles HTTP input/output for each feature)
 *     -> src/services/* & src/models/* (business logic, disk/S3 storage, JSON indexes)
 *     -> src/middleware/errorMiddleware.js (catches thrown/next(err) errors last)
 */

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { getConfig } = require('./config/env');
const {
  resolveSessionSecret,
  verifyToken,
  selectNodeForUser,
  sameHttpOrigin,
  isAssignedNodeLocal,
  UserDirectory,
  OneTimeExchangeStore,
} = require('./models/userModel');
const { exchangeGoogleCodeForProfile } = require('./services/googleOAuthService');
const { createContextService } = require('./services/contextService');
const { createNodeAllocationService } = require('./services/nodeAllocationService');
const {
  createAuthMiddleware,
  extractRequestCredential,
  findUserFolderTimingSafe,
} = require('./middleware/authMiddleware');
const { mountLegalRoutes } = require('./views/legalPages');
const { createAdminAuthMiddleware } = require('./middleware/adminAuthMiddleware');
const { createUploadMiddleware } = require('./middleware/uploadMiddleware');
const {
  getClientIp,
  timingSafeEqualStr,
  securityHeadersMiddleware,
  requestSanityMiddleware,
  sanitizeJsonBodyMiddleware,
  createRateLimiter,
  createConcurrencyGuard,
} = require('./middleware/securityMiddleware');
const { errorMiddleware } = require('./middleware/errorMiddleware');
const { createRequestIdMiddleware } = require('./services/loggerService');
const { createHealthController } = require('./controllers/healthController');
const { createAuthController } = require('./controllers/authController');
const { createAccountController } = require('./controllers/accountController');
const { createCheckController } = require('./controllers/checkController');
const { createUploadController } = require('./controllers/uploadController');
const { createProxyController } = require('./controllers/proxyController');
const { createPhotoController } = require('./controllers/photoController');
const { createShareController } = require('./controllers/shareController');
const { createAlbumController } = require('./controllers/albumController');
const { createAdminController } = require('./controllers/adminController');
const { createBillingController } = require('./controllers/billingController');
const { createStoragePoolController } = require('./controllers/storagePoolController');
const { StoragePoolService } = require('./services/storagePoolService');
const { ShareStore } = require('./services/shareService');
const { AlbumStore } = require('./services/albumService');
const { SessionStore, parseCookieHeader, SESSION_COOKIE_NAME } = require('./services/sessionStoreService');
const { BillingService } = require('./services/billingService');
const { ProxyQueueService } = require('./services/proxyQueueService');
const { configureProxyService } = require('./services/proxyService');
const { RuntimeConfigService } = require('./services/runtimeConfigService');
const { resetS3RuntimeState, destroyS3HttpAgents } = require('./services/s3Service');
const { resetHomeNodeHealthCache } = require('./services/homeNodeService');
const { SsdBufferService } = require('./services/ssdBufferService');
const { StagingDrainWorker } = require('./services/stagingDrainWorker');
const { ChunkedUploadService } = require('./services/chunkedUploadService');
const { QuotaReservationService } = require('./services/quotaReservationService');
const { PendingS3UploadStore } = require('./services/pendingS3UploadStore');
const { runStorageHygiene, runPaygDailyBillingSweep } = require('./services/storageHygieneService');
const { runMetadataBackup } = require('./services/metadataBackupService');
const { createHomeNodeRoutes } = require('./routes/homeNodeRoutes');
const { mountRoutes } = require('./routes');

async function createApp(configOverrides = {}) {
  const config = getConfig(configOverrides);
  let proxyQueue = null;
  const runtimeConfigService = new RuntimeConfigService({
    config,
    onConfigApplied: (nextCfg) => {
      resetS3RuntimeState();
      resetHomeNodeHealthCache();
      configureProxyService(nextCfg.videoTranscode);
      if (proxyQueue && nextCfg.videoTranscode && nextCfg.videoTranscode.proxyQueueConcurrency) {
        proxyQueue.setConcurrency(nextCfg.videoTranscode.proxyQueueConcurrency);
      }
    },
  });
  await runtimeConfigService.init();

  const sessionSecret = await resolveSessionSecret(
    config.authSessionSecret,
    config.dataDir
  );

  // Initialize models and domain services
  const userDirectory = new UserDirectory(config.dataDir);
  await userDirectory.init();
  const exchangeStore = new OneTimeExchangeStore();
  const googleExchangeFn =
    configOverrides.exchangeGoogleCodeForProfile || exchangeGoogleCodeForProfile;

  const quotaReservationService = new QuotaReservationService({
    defaultTtlMs: (config.quotaReservationTtlMinutes || 20) * 60 * 1000,
  });
  const pendingS3UploadStore = new PendingS3UploadStore(config.dataDir);
  await pendingS3UploadStore.init();

  const storagePoolService = new StoragePoolService(config.dataDir);
  await storagePoolService.init();

  const contextService = createContextService(config, {
    userDirectory,
    quotaReservationService,
    storagePoolService,
  });
  await contextService.init();

  const shareStore = new ShareStore(config.dataDir);
  await shareStore.init();

  const albumStore = new AlbumStore(config.dataDir);
  await albumStore.init();

  const sessionStore = new SessionStore(config.dataDir);
  await sessionStore.init();

  const billingService = new BillingService({ config, userDirectory });
  await billingService.init();

  configureProxyService(config.videoTranscode);
  const ssdBufferService = new SsdBufferService(config);
  await ssdBufferService.init();
  const stagingDrainWorker = new StagingDrainWorker({
    config,
    contextService,
    ssdBufferService,
  });
  await stagingDrainWorker.start();

  const queueConcurrency =
    (config.videoTranscode && config.videoTranscode.proxyQueueConcurrency) ||
    (config.videoTranscode && config.videoTranscode.hwaccel === 'nvenc' ? 3 : 1);
  proxyQueue = new ProxyQueueService({ concurrency: queueConcurrency, config });
  const chunkedUploadService = new ChunkedUploadService({
    quotaReservationService,
    ssdBufferService,
    stagingDrainWorker,
  });

  const nodeAllocationService = createNodeAllocationService({
    config,
    sessionSecret,
    userDirectory,
    contextService,
  });

  // Build Express application and parse JSON/binary bodies before route handlers run
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy); // Respect X-Forwarded-* headers when running behind Nginx/Cloudflare/Caddy
  app.locals.config = config;
  app.locals.runtimeConfigService = runtimeConfigService;
  app.locals.hashIndex = contextService.defaultHashIndex;
  app.locals.folderContexts = contextService.folderContexts;
  app.locals.flushAllIndexes = contextService.flushAllIndexes;
  app.locals.ssdBufferService = ssdBufferService;
  app.locals.stagingDrainWorker = stagingDrainWorker;
  app.locals.stopBackgroundWorkers = async (timeoutMs = 5000) => {
    await stagingDrainWorker.stop(timeoutMs).catch(() => {});
    ssdBufferService.close();
    destroyS3HttpAgents();
  };
  app.locals.isShuttingDown = false;
  app.locals.proxyQueue = proxyQueue;
  app.locals.sessionSecret = sessionSecret;
  app.locals.quotaReservationService = quotaReservationService;
  app.locals.pendingS3UploadStore = pendingS3UploadStore;
  app.locals.billingService = billingService;
  app.locals.runStorageHygiene = (opts = {}) =>
    runStorageHygiene({
      config,
      contextService,
      chunkedUploadService,
      pendingS3UploadStore,
      userDirectory,
      billingService,
      ...opts,
    });
  app.locals.runPaygDailyBillingSweep = (opts = {}) =>
    runPaygDailyBillingSweep({
      config,
      contextService,
      userDirectory,
      billingService,
      ...opts,
    });
  app.locals.runMetadataBackup = (opts = {}) =>
    runMetadataBackup({ config, contextService, ...opts });

  // Periodic background storage hygiene & daily PAYG billing sweep (every 6h, `.unref()` so tests/CLI exit immediately)
  const hygieneTimer = setInterval(() => {
    runStorageHygiene({
      config,
      contextService,
      chunkedUploadService,
      pendingS3UploadStore,
      userDirectory,
      billingService,
    }).catch(() => {});
  }, 6 * 60 * 60 * 1000);
  if (typeof hygieneTimer.unref === 'function') {
    hygieneTimer.unref();
  }

  // Automatic daily crash-safe metadata backup (SQLite VACUUM INTO + JSON -> <STORAGE_DIR>/.photohub-backups/)
  const backupEnabled =
    String(process.env.METADATA_BACKUP_ENABLED ?? 'true').trim().toLowerCase() !== 'false';
  const backupIntervalHours = Math.max(
    1,
    Number(process.env.METADATA_BACKUP_INTERVAL_HOURS || 24) || 24
  );
  if (backupEnabled) {
    const backupTimer = setInterval(() => {
      runMetadataBackup({ config, contextService }).catch(() => {});
    }, backupIntervalHours * 60 * 60 * 1000);
    if (typeof backupTimer.unref === 'function') {
      backupTimer.unref();
    }
  }

  // Global request correlation ID, security headers & malformed URL/null-byte protection
  app.use(createRequestIdMiddleware());
  app.use(securityHeadersMiddleware);
  app.use(requestSanityMiddleware);

  // Middleware: parsers transform incoming bytes into `req.body` or `req.files`
  const uploadMiddleware = createUploadMiddleware(config);
  const authMiddleware = createAuthMiddleware({
    config,
    sessionSecret,
    contextService,
    sessionStore,
  });
  const adminAuthMiddleware = createAdminAuthMiddleware({
    config,
    sessionSecret,
    userDirectory,
    sessionStore,
  });

  // Security rate limiters & per-user heavy-operation concurrency guards
  // Verified authenticated users get isolated per-user buckets (so family members sharing one Wi-Fi IP
  // never block each other) and a high-throughput media bucket for first-time bulk uploads (1k+ items).
  const isOpenLocalMode =
    !config.requireAuth &&
    !config.apiKey &&
    config.userKeyMap.size === 0 &&
    !config.googleClientId;

  const BULK_MEDIA_PATH_RE =
    /^\/(?:web-node\/)?(?:upload(?:\/|$)|check(?:\/|$)|proxy(?:\/|$)|photo\/[^/]+(?:\/(?:preview|video-proxy))?$)/;

  const isBulkMediaTransferPath = (req) => {
    const p = String((req && req.path) || '');
    if (p.startsWith('/photo/') && !p.endsWith('/preview') && !p.endsWith('/video-proxy')) {
      return req.method === 'GET' || req.method === 'HEAD';
    }
    if (p.startsWith('/web-node/photo/') && !p.endsWith('/preview') && !p.endsWith('/video-proxy')) {
      return req.method === 'GET' || req.method === 'HEAD';
    }
    return BULK_MEDIA_PATH_RE.test(p);
  };

  const resolveVerifiedRateLimitIdentity = (req) => {
    if (req && req._rlIdentity) return req._rlIdentity;
    let identity = { authenticated: false, key: `ip:${getClientIp(req)}` };

    const candidateKey = extractRequestCredential(req);
    if (candidateKey) {
      if (candidateKey.includes('.')) {
        const payload = verifyToken(candidateKey, sessionSecret);
        if (payload && payload.typ === 'session') {
          const userId = String(payload.sub || payload.email || payload.folderName || 'session').slice(0, 80);
          identity = { authenticated: true, key: `user:${userId}` };
        }
      }
      if (!identity.authenticated) {
        const matchedFolder = findUserFolderTimingSafe(config.userKeyMap, candidateKey);
        if (matchedFolder !== null) {
          identity = { authenticated: true, key: `user:${matchedFolder}` };
        }
      }
      if (!identity.authenticated && config.apiKey && timingSafeEqualStr(candidateKey, config.apiKey)) {
        identity = { authenticated: true, key: 'user:__ROOT__' };
      }
    }

    if (req) req._rlIdentity = identity;
    return identity;
  };

  const rlCfg = config.rateLimit || {};
  const rlEnabled = rlCfg.enabled !== false;
  const securityGuards = {
    generalApiLimiter: createRateLimiter({
      windowMs: 60_000,
      max: rlCfg.apiMaxPerMin || 1500,
      enabled: rlEnabled,
      keyGenerator: (req) => resolveVerifiedRateLimitIdentity(req).key,
      skip: (req) => {
        if (
          req.path === '/health' ||
          req.path === '/api/health' ||
          req.path === '/ready' ||
          req.path === '/api/ready'
        ) {
          return true;
        }
        if (
          isBulkMediaTransferPath(req) &&
          (resolveVerifiedRateLimitIdentity(req).authenticated || isOpenLocalMode)
        ) {
          return true;
        }
        return false;
      },
      message: 'Rate limit exceeded. Please slow down and try again shortly.',
    }),
    mediaTransferLimiter: createRateLimiter({
      windowMs: 60_000,
      max: rlCfg.mediaMaxPerMin || 6000,
      enabled: rlEnabled,
      keyGenerator: (req) => resolveVerifiedRateLimitIdentity(req).key,
      skip: (req) =>
        !(
          isBulkMediaTransferPath(req) &&
          (resolveVerifiedRateLimitIdentity(req).authenticated || isOpenLocalMode)
        ),
      message: 'Bulk upload rate limit exceeded. Pausing briefly before retrying.',
    }),
    authBruteForceLimiter: createRateLimiter({
      windowMs: 15 * 60_000,
      max: rlCfg.authFailMaxPer15Min || 25,
      enabled: rlEnabled,
      countFailuresOnly: true,
      message: 'Too many failed authentication attempts. Please try again later.',
    }),
    sharePasscodeLimiter: createRateLimiter({
      windowMs: 15 * 60_000,
      max: rlCfg.shareFailMaxPer15Min || 15,
      enabled: rlEnabled,
      countFailuresOnly: true,
      keyGenerator: (req) => `${getClientIp(req)}:${String((req.params && req.params.token) || req.path).slice(0, 64)}`,
      message: 'Too many incorrect passcode attempts. Please try again later.',
    }),
    heavyOpLimiter: createRateLimiter({
      windowMs: 60_000,
      max: rlCfg.heavyMaxPerMin || 30,
      enabled: rlEnabled,
      keyGenerator: (req) => resolveVerifiedRateLimitIdentity(req).key,
      message: 'Too many heavy requests. Please wait a moment and try again.',
    }),
    poolJoinLimiter: createRateLimiter({
      windowMs: 60_000,
      max: rlCfg.poolJoinMaxPerMin || 20,
      enabled: rlEnabled,
      keyGenerator: (req) => resolveVerifiedRateLimitIdentity(req).key,
      message: 'Too many pool join attempts. Please wait a moment and try again.',
    }),
    mapRescanLimiter: createRateLimiter({
      windowMs: 60_000,
      max: rlCfg.heavyMaxPerMin || 30,
      enabled: rlEnabled,
      keyGenerator: (req) => resolveVerifiedRateLimitIdentity(req).key,
      skip: (req) => req.query.rescan !== '1' && req.query.rescan !== 'true',
      message: 'Too many GPS rescan requests. Please wait a moment.',
    }),
    zipConcurrencyGuard: createConcurrencyGuard({
      maxConcurrent: 2,
      message: 'Too many simultaneous ZIP downloads. Please wait for one to finish.',
    }),
    cleanupConcurrencyGuard: createConcurrencyGuard({
      maxConcurrent: 1,
      message: 'A Smart Cleanup scan is already running for your account.',
    }),
    mapRescanConcurrencyGuard: createConcurrencyGuard({
      maxConcurrent: 1,
      skip: (req) => req.query.rescan !== '1' && req.query.rescan !== 'true',
      message: 'A GPS scan is already running for your account.',
    }),
    // `proxyService.js` already serializes CPU/RAM safely via `sharpGate(2)` & `ffmpegGate(1)`,
    // so allow up to 12 queued proxy requests per user before rejecting with 429.
    proxyGenConcurrencyGuard: createConcurrencyGuard({
      maxConcurrent: 12,
      message: 'Too many simultaneous proxy generation requests.',
    }),
  };

  // Raw-body billing webhooks MUST be mounted before `express.json()` so HMAC signatures hash exact raw bytes
  app.post(
    '/api/billing/webhook/:provider',
    express.raw({ type: '*/*', limit: '1mb' }),
    (req, res, next) => controllers.billingController.handleWebhook(req, res, next)
  );

  // Home Storage Node internal `/files/*` streaming routes MUST be mounted before `express.json()`
  // so raw binary `PUT /files/*` uploads stream straight to disk without body-parser interference.
  app.use('/', createHomeNodeRoutes({ config }));

  // Allow larger JSON payload ONLY on base64 proxy registration; tighten all other JSON endpoints to 2 MB to prevent OOM floods
  app.use(['/api/proxy/register', '/api/web-node/proxy/register'], express.json({ limit: '25mb' }));
  app.use(express.json({ limit: '2mb' }));
  app.use(sanitizeJsonBodyMiddleware);
  // Layered API flood guards (general API + high-throughput authenticated media bucket) & brute-force guard
  app.use('/api', securityGuards.generalApiLimiter);
  app.use('/api', securityGuards.mediaTransferLimiter);
  app.use('/api/web-node', securityGuards.authBruteForceLimiter);
  // Raw binary `/api/upload` bodies stream directly to storage inside `uploadController.uploadDirect`
  // after `authMiddleware` resolves `req.userContext.storageDir` (avoids 100MB+ RAM buffering).

  // Controllers: thin HTTP handlers injected with config/services (Dependency Injection)
  const controllers = {
    healthController: createHealthController({ config, contextService, nodeAllocationService }),
    authController: createAuthController({
      config,
      sessionSecret,
      userDirectory,
      exchangeStore,
      googleExchangeFn,
      appleVerifyFn: configOverrides.verifyAppleIdentityToken || null,
      sessionStore,
      contextService,
      nodeAllocationService,
    }),
    accountController: createAccountController({
      config,
      contextService,
      userDirectory,
      albumStore,
      shareStore,
      sessionStore,
      ssdBufferService,
      stagingDrainWorker,
    }),
    checkController: createCheckController(),
    uploadController: createUploadController({
      config,
      contextService,
      proxyQueue,
      chunkedUploadService,
      quotaReservationService,
      pendingS3UploadStore,
      ssdBufferService,
      stagingDrainWorker,
    }),
    proxyController: createProxyController({ config }),
    photoController: createPhotoController({
      config,
      ssdBufferService,
      stagingDrainWorker,
    }),
    albumController: createAlbumController({ albumStore }),
    shareController: createShareController({ config, shareStore, contextService, albumStore }),
    billingController: createBillingController({ config, billingService, contextService, userDirectory }),
    storagePoolController: createStoragePoolController({ config, storagePoolService, contextService, userDirectory }),
    adminController: createAdminController({
      config,
      runtimeConfigService,
      pendingS3UploadStore,
      billingService,
      quotaReservationService,
      contextService,
      userDirectory,
      nodeAllocationService,
      shareStore,
      albumStore,
      proxyQueue,
      chunkedUploadService,
    }),
  };

  // Allow browser web gallery sessions on gateway/web-port/storage-node origins to call `/api/*` cleanly
  const allowedOrigins = new Set();
  const tryAddOrigin = (rawUrl) => {
    if (!rawUrl) return;
    try {
      const parsed = new URL(rawUrl);
      allowedOrigins.add(parsed.origin);
      if (config.webPort > 0) {
        allowedOrigins.add(`${parsed.protocol}//${parsed.hostname}:${config.webPort}`);
        if (parsed.protocol === 'https:') {
          allowedOrigins.add(`http://${parsed.hostname}:${config.webPort}`);
        }
      }
    } catch {
      // ignore invalid URL
    }
  };
  tryAddOrigin(config.publicUrl);
  tryAddOrigin(config.publicWebUrl);
  tryAddOrigin(config.gatewayUrl);
  tryAddOrigin(config.clientGatewayUrl);
  for (const rawOrigin of config.corsAllowedOrigins || []) {
    tryAddOrigin(rawOrigin);
  }
  for (const node of config.storageNodes || []) {
    tryAddOrigin(node && node.url);
  }
  const isAllowedCorsOrigin = (origin, req) => {
    if (!origin) return false;
    if (allowedOrigins.size === 0 || allowedOrigins.has(origin)) return true;
    try {
      const parsed = new URL(origin);
      const host = parsed.hostname.toLowerCase();
      if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') {
        return true;
      }
      if (req && req.headers && req.headers.host) {
        const reqHost = String(req.headers.host).split(':')[0].toLowerCase();
        if (reqHost && host === reqHost) return true;
      }
    } catch {
      // ignore invalid origin
    }
    return false;
  };
  app.use('/api', (req, res, next) => {
    const origin = req.headers.origin;
    if (origin && isAllowedCorsOrigin(origin, req)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Authorization,Content-Type,Accept,Range,Cache-Control,X-API-Key,If-None-Match,X-File-Name,X-File-Sha256,X-File-Hash,X-Created-At,X-Photo-Date,X-Photo-Created-At,X-Photo-Favorite,X-Verify-Checksum,X-Share-Passcode,X-Upload-Source,X-Skip-Auto-Proxy,X-Chunk-Sha256,X-Gps-Lat,X-Gps-Lng,X-Location-Label,X-Live-Group-Id,X-Asset-Role,X-Is-Motion-Photo,X-Motion-Photo-Format'
      );
      res.setHeader(
        'Access-Control-Expose-Headers',
        'ETag,X-Photo-Variant,X-Master-Sha256,X-Thumb-Cache,X-Cache,X-Storage-State,Content-Disposition,Content-Range,Accept-Ranges,Content-Length,Retry-After'
      );
      res.setHeader('Access-Control-Max-Age', '86400');
      if (req.method === 'OPTIONS') {
        return res.status(204).end();
      }
    }
    return next();
  });

  // External user-backend (`GATEWAY_URL`) helper for storage worker nodes and standalone webpage hosts:
  // caches live `/api/auth/resolve` results for 30s per token hash so thumbnail/media bursts stay fast.
  const gatewayResolveCache = new Map(); // sha256(token) -> { nodeId, serverUrl, user, refreshedToken, expiresAt }
  const getExternalGatewayForReq = (reqBaseUrl) => {
    const gw = String(config.gatewayUrl || '').trim().replace(/\/+$/, '');
    if (!gw) return null;
    if (reqBaseUrl && sameHttpOrigin(gw, reqBaseUrl)) return null;
    if (config.publicUrl && sameHttpOrigin(gw, config.publicUrl)) return null;
    return gw;
  };
  const resolveNodeViaExternalGateway = async (externalGateway, token, { bypassCache = false } = {}) => {
    const tokenKey = crypto.createHash('sha256').update(String(token || '')).digest('hex');
    const now = Date.now();
    if (!bypassCache) {
      const cached = gatewayResolveCache.get(tokenKey);
      if (cached && cached.expiresAt > now) {
        return { ok: true, status: 200, data: cached };
      }
    }
    try {
      const upstream = await fetch(`${externalGateway}/api/auth/resolve`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(5000),
      });
      if (upstream.status === 401) {
        gatewayResolveCache.delete(tokenKey);
        return { ok: false, status: 401, data: null };
      }
      const remote = await upstream.json().catch(() => null);
      if (!upstream.ok || !remote || !remote.success || !remote.serverUrl) {
        return { ok: false, status: upstream.status || 502, data: null };
      }
      const entry = {
        nodeId: remote.nodeId || 'primary',
        serverUrl: String(remote.serverUrl).replace(/\/+$/, ''),
        user: remote.user || null,
        refreshedToken: remote.refreshedToken || null,
        expiresAt: now + 30_000,
      };
      if (gatewayResolveCache.size > 500) {
        const oldestKey = gatewayResolveCache.keys().next().value;
        if (oldestKey) gatewayResolveCache.delete(oldestKey);
      }
      gatewayResolveCache.set(tokenKey, entry);
      return { ok: true, status: 200, data: entry };
    } catch {
      return { ok: false, status: 502, data: null };
    }
  };

  // Allow zero-secret standalone webpage hosts (`GATEWAY_URL` configured without duplicating `AUTH_SESSION_SECRET`)
  // to still resolve the signed-in user's assigned storage node via the existing user backend.
  app.use(async (req, res, next) => {
    if (
      req.path !== '/api/auth/resolve' &&
      req.path !== '/api/auth/resolve-node'
    ) {
      return next();
    }
    const reqBaseUrl = contextService.resolveRequestBaseUrl(req);
    const externalGateway = getExternalGatewayForReq(reqBaseUrl);
    if (!externalGateway) return next();

    const authHeader = String(req.headers.authorization || '').trim();
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const token = String(bearer || req.query.apiKey || '').trim();
    if (!token) return next();

    // If the token verifies with our local AUTH_SESSION_SECRET, let the normal controller handle it
    const localPayload = verifyToken(token, sessionSecret);
    if (localPayload && localPayload.typ === 'session') return next();

    const remote = await resolveNodeViaExternalGateway(externalGateway, token, { bypassCache: true });
    if (remote.status === 401) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: Sign in with Google or provide a valid session token.',
      });
    }
    if (!remote.ok || !remote.data) {
      return res.status(502).json({
        success: false,
        error: `User backend (${externalGateway}) is currently unreachable.`,
      });
    }
    return res.json({
      success: true,
      serverUrl: remote.data.serverUrl,
      nodeId: remote.data.nodeId,
      // Because local AUTH_SESSION_SECRET didn't verify this token, never route to local disk
      isLocalNode: false,
      resolvedViaGateway: true,
      ...(remote.data.refreshedToken ? { refreshedToken: remote.data.refreshedToken } : {}),
      user: remote.data.user,
    });
  });

  // Same-origin Gateway proxy for web gallery users assigned to a remote STORAGE_NODE
  // (eliminates CORS, HTTPS->HTTP mixed-content blocks, and private LAN/Tailscale node reachability issues).
  const WEB_PROXY_ALLOWED_PATH_RE =
    /^\/(whoami|me|storage(?:\/(?:buffer-status|drain\/retry-failed))?|storage-pools?(?:\/(?:invite(?:\/rotate)?|invites|join(?:\/[^/]+)?|leave|members\/[^/]+|[^/]+\/invite(?:\/rotate)?))?|auth\/sessions(?:\/revoke)?|account(?:\/delete)?|billing\/(?:plans|status|checkout|topup|cancel)|photos(?:\/(?:delete|protect-original|favorite|trash|trash\/restore|trash\/empty|download-zip|memories|map|cleanup-suggestions|[^/]+\/original))?|photo\/[^/]+(?:\/(?:preview|video-proxy|device-proxy|protect-original|favorite|metadata))?|proxy\/(?:generate|register|[^/]+\/video)|albums(?:\/[^/]+(?:\/photos(?:\/remove)?)?)?|shares(?:\/[^/]+(?:\/rotate)?)?|upload(?:\/(?:presign|confirm|check-hashes|gateway-put|multipart\/(?:init|part-urls|complete|abort)|chunked\/(?:init|[^/]+(?:\/(?:complete|part\/\d+))?)))?|check(?:\/[^/]+)?)$/;
  app.use(async (req, res, next) => {
    if (!req.path.startsWith('/api/web-node/')) return next();
    const subPath = req.path.slice('/api/web-node'.length);
    if (!WEB_PROXY_ALLOWED_PATH_RE.test(subPath) || subPath.includes('..')) {
      return res.status(404).json({ success: false, error: 'Unsupported web proxy endpoint.' });
    }

    const authHeader = String(req.headers.authorization || '').trim();
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const cookies = parseCookieHeader(req.headers.cookie);
    const cookieToken = String(cookies[SESSION_COOKIE_NAME] || '').trim();
    const token = String(bearer || req.query.apiKey || cookieToken || '').trim();
    const payload = token ? verifyToken(token, sessionSecret) : null;
    if (payload && payload.sid && sessionStore.isRevoked(payload.sid)) {
      return res.status(401).json({
        success: false,
        error: 'Session has been revoked. Please sign in again.',
      });
    }
    const hasValidLocalSession = Boolean(payload && payload.typ === 'session');

    // Resolve the user's CURRENT allocated node live (honors external GATEWAY_URL, updated USER_NODE_MAP /
    // STORAGE_NODES, and saved users.json assignedUrl even if the user's 30-day JWT was minted earlier!).
    const reqBaseUrl = contextService.resolveRequestBaseUrl(req);
    const localNodeId = contextService.resolveEffectiveLocalNodeId(null, reqBaseUrl);
    const externalGateway = getExternalGatewayForReq(reqBaseUrl);

    let targetNode = null;
    if (externalGateway && token) {
      const remote = await resolveNodeViaExternalGateway(externalGateway, token);
      if (remote.status === 401) {
        return res.status(401).json({
          success: false,
          error: 'Unauthorized: Sign in with Google or provide a valid session token.',
        });
      }
      if (remote.ok && remote.data && remote.data.serverUrl) {
        targetNode = {
          id: remote.data.nodeId || 'primary',
          url: remote.data.serverUrl,
        };
      }
    }

    if (!hasValidLocalSession && !targetNode) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: Sign in with Google or provide a valid session token.',
      });
    }

    if (!targetNode) {
      const existingUser =
        (payload.sub && userDirectory.getBySub(payload.sub)) ||
        (payload.email && userDirectory.getByEmail(payload.email)) ||
        null;
      const resolved =
        payload.email || payload.sub
          ? selectNodeForUser({
              sub: payload.sub || existingUser?.sub,
              email: payload.email || existingUser?.email,
              publicBaseUrl: reqBaseUrl,
              config,
              existingNodeId: existingUser?.nodeId || payload.nodeId,
              existingAssignedUrl: existingUser?.assignedUrl || null,
            })
          : { nodeId: payload.nodeId || 'primary', serverUrl: reqBaseUrl };

      targetNode = {
        id: resolved.nodeId || 'primary',
        url: resolved.serverUrl || reqBaseUrl,
      };
    }

    const isLocalTarget =
      hasValidLocalSession &&
      (isAssignedNodeLocal({
        nodeId: targetNode.id,
        serverUrl: targetNode.url,
        localNodeId,
        publicBaseUrl: reqBaseUrl,
      }) ||
        Boolean(
          config.publicUrl &&
            isAssignedNodeLocal({
              nodeId: targetNode.id,
              serverUrl: targetNode.url,
              localNodeId,
              publicBaseUrl: config.publicUrl,
            })
        ));

    if (isLocalTarget) {
      // Rewrite cleanly to local `/api/*` so local routes serve it directly with zero extra hop
      req.url = `/api${req.url.slice('/api/web-node'.length)}`;
      return next();
    }

    const queryIdx = req.url.indexOf('?');
    const qsParams = new URLSearchParams(queryIdx >= 0 ? req.url.slice(queryIdx + 1) : '');
    qsParams.delete('apiKey');
    const cleanQs = qsParams.toString();
    const upstreamUrl = `${targetNode.url.replace(/\/+$/, '')}/api${subPath}${cleanQs ? `?${cleanQs}` : ''}`;

    const upstreamHeaders = {
      Authorization: `Bearer ${token}`,
    };
    const forwardReqHeaders = [
      'accept',
      'if-none-match',
      'range',
      'x-file-name',
      'x-file-sha256',
      'x-file-hash',
      'x-created-at',
      'x-photo-date',
      'x-photo-created-at',
      'x-photo-favorite',
      'x-verify-checksum',
      'x-upload-source',
      'x-skip-auto-proxy',
      'x-chunk-sha256',
      'x-gps-lat',
      'x-gps-lng',
      'x-location-label',
    ];
    for (const h of forwardReqHeaders) {
      if (req.headers[h] !== undefined) upstreamHeaders[h] = String(req.headers[h]);
    }

    const fetchOpts = {
      method: req.method,
      headers: upstreamHeaders,
      redirect: 'manual',
    };
    if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      if (contentType.includes('application/json')) {
        upstreamHeaders['Content-Type'] = 'application/json';
        fetchOpts.body = JSON.stringify(req.body || {});
      } else {
        // Stream raw binary upload straight through to the remote storage node with zero RAM buffering
        upstreamHeaders['Content-Type'] = req.headers['content-type'] || 'application/octet-stream';
        if (req.headers['content-length']) {
          upstreamHeaders['Content-Length'] = String(req.headers['content-length']);
        }
        fetchOpts.body = Readable.toWeb(req);
        fetchOpts.duplex = 'half';
      }
    }

    const abortController = new AbortController();
    fetchOpts.signal = abortController.signal;
    const onClientClose = () => {
      if (!res.writableEnded) abortController.abort();
    };
    res.on('close', onClientClose);

    try {
      const upstreamRes = await fetch(upstreamUrl, fetchOpts);
      res.status(upstreamRes.status);
      // Node's fetch (undici) transparently decompresses gzip/br/deflate response bodies,
      // so forwarding the upstream compressed Content-Length would truncate decompressed JSON!
      const upstreamContentEncoding = String(upstreamRes.headers.get('content-encoding') || '').trim().toLowerCase();
      const bodyWasDecompressed = Boolean(upstreamContentEncoding && upstreamContentEncoding !== 'identity');
      const passthroughHeaders = [
        'content-type',
        'content-length',
        'content-range',
        'accept-ranges',
        'content-disposition',
        'etag',
        'last-modified',
        'cache-control',
        'vary',
        'x-photo-variant',
        'x-master-sha256',
        'x-thumb-cache',
        'retry-after',
        'location',
      ];
      for (const h of passthroughHeaders) {
        if (h === 'content-length' && bodyWasDecompressed) continue;
        const val = upstreamRes.headers.get(h);
        if (val !== null) res.setHeader(h, val);
      }

      if (
        upstreamRes.status === 204 ||
        upstreamRes.status === 304 ||
        (upstreamRes.status >= 300 && upstreamRes.status < 400) ||
        !upstreamRes.body
      ) {
        res.off('close', onClientClose);
        return res.end();
      }

      const nodeStream = Readable.fromWeb(upstreamRes.body);
      nodeStream.on('error', () => {
        if (!res.headersSent) {
          res.status(502).end();
        } else if (!res.writableEnded) {
          res.end();
        }
      });
      res.on('finish', () => res.off('close', onClientClose));
      return nodeStream.pipe(res);
    } catch (err) {
      res.off('close', onClientClose);
      if (abortController.signal.aborted) return;
      console.warn(`[WebProxy] Failed to reach storage node ${targetNode.id} (${targetNode.url}):`, err.message);
      if (!res.headersSent) {
        return res.status(502).json({
          success: false,
          error: `Assigned storage node (${targetNode.id}) is currently unreachable.`,
        });
      }
      return res.end();
    }
  });

  // Mount web frontend (landing showcase + responsive authenticated photo gallery)
  const webDir = path.join(__dirname, 'views', 'web');
  const webIndexPath = path.join(webDir, 'index.html');
  app.use(
    '/web',
    express.static(webDir, {
      dotfiles: 'ignore',
      maxAge: 0,
      index: false,
    })
  );
  const googleVerifyFile = path.join(__dirname, '..', 'google9fbaf3843fb871e7.html');
  app.get('/google9fbaf3843fb871e7.html', (req, res, next) => {
    if (fs.existsSync(googleVerifyFile)) {
      return res.sendFile(googleVerifyFile);
    }
    return next();
  });
  const sendWebApp = (req, res) => res.sendFile(webIndexPath, { dotfiles: 'allow' });
  app.get('/manifest.webmanifest', (req, res) => {
    res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    return res.sendFile(path.join(webDir, 'manifest.webmanifest'), { dotfiles: 'allow' });
  });
  app.get('/sw.js', (req, res) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Service-Worker-Allowed', '/');
    res.setHeader('Cache-Control', 'no-cache');
    return res.sendFile(path.join(webDir, 'sw.js'), { dotfiles: 'allow' });
  });
  // Android App Links Digital Asset Links (direct HTTP 200, no redirects)
  app.get('/.well-known/assetlinks.json', (req, res) => {
    const fingerprints = Array.isArray(config.androidAppLinkSha256Fingerprints)
      ? config.androidAppLinkSha256Fingerprints
      : [];
    res.status(200);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300');
    return res.send(
      JSON.stringify(
        [
          {
            relation: ['delegate_permission/common.handle_all_urls'],
            target: {
              namespace: 'android_app',
              package_name: 'com.photohub.compressor',
              sha256_cert_fingerprints: fingerprints,
            },
          },
        ],
        null,
        2
      )
    );
  });

  // Web fallback page for Shared Storage Pool invite links
  const joinStorageHtmlPath = path.join(__dirname, 'views', 'joinStoragePage.html');
  app.get('/join-storage', (req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    return res.sendFile(joinStorageHtmlPath, { dotfiles: 'allow' });
  });

  mountLegalRoutes(app);

  app.get('/s/:token', controllers.shareController.getSharePage);
  app.get('/', sendWebApp);
  app.get('/auth/callback', sendWebApp);
  app.get('/gallery', sendWebApp);
  app.get('/about', sendWebApp);
  app.get('/pricing', sendWebApp);

  // Mount `/admin` (stealth 404 for unauthenticated/non-admin callers), all `/api/*` routes, and errorMiddleware LAST
  app.get('/admin', adminAuthMiddleware, controllers.adminController.getDashboardPage);
  app.use('/admin', adminAuthMiddleware, (_req, res) => res.status(404).type('text/plain').send('Not Found'));
  mountRoutes(app, { authMiddleware, adminAuthMiddleware, uploadMiddleware, controllers, securityGuards });
  app.use(errorMiddleware);

  return app;
}

module.exports = { createApp };
