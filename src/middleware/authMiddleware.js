/**
 * AUTHENTICATION MIDDLEWARE (Gatekeeper for Protected `/api/*` Endpoints)
 *
 * Where this belongs: `src/middleware/authMiddleware.js`.
 * Where it runs: Mounted in `src/routes/index.js` right AFTER `publicRoutes` and BEFORE
 * `accountRoutes`, `uploadRoutes`, `proxyRoutes`, and `photoRoutes`.
 * Where it goes next: Calls `contextService.getOrCreateFolderContext(...)` & `models/userModel.js`
 * to verify credentials, attaches `req.userContext = { folderName, storageDir, hashIndex, ... }`,
 * and calls `next()` so the target controller knows which user folder to read/write.
 */

const { verifyToken, resolveConfiguredUserFolder } = require('../models/userModel');
const { timingSafeEqualStr } = require('./securityMiddleware');
const { parseCookieHeader, SESSION_COOKIE_NAME } = require('../services/sessionStoreService');

const MAX_AUTH_TOKEN_LENGTH = 4096;

function extractRequestCredential(req) {
  if (!req) return '';
  const headers = req.headers || {};
  const query = req.query || {};
  const authHeader = String(headers.authorization || '').trim();
  const bearerToken = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : '';
  const cookies = parseCookieHeader(headers.cookie);
  const cookieToken = String(cookies[SESSION_COOKIE_NAME] || '').trim();
  return String(
    headers['x-api-key'] || query.apiKey || bearerToken || cookieToken || ''
  ).trim();
}

function findUserFolderTimingSafe(userKeyMap, providedKey) {
  if (!providedKey || !userKeyMap || userKeyMap.size === 0) return null;
  let matchedFolder = null;
  for (const [configuredKey, folderName] of userKeyMap.entries()) {
    if (timingSafeEqualStr(providedKey, configuredKey)) {
      matchedFolder = folderName;
    }
  }
  return matchedFolder;
}

/**
 * Authenticates `/api/*` requests via:
 * 1) Signed Google session Bearer JWT
 * 2) Multi-user API keys (`USER_KEYS`)
 * 3) Single shared `API_KEY`
 * 4) Open access only when no authentication mechanism is configured
 */
function createAuthMiddleware({ config, sessionSecret, contextService, sessionStore = null }) {
  return async function authMiddleware(req, res, next) {
    try {
      const providedKey = extractRequestCredential(req);
      if (providedKey.length > MAX_AUTH_TOKEN_LENGTH) {
        return res.status(401).json({
          success: false,
          canDelete: false,
          error: 'Unauthorized: Credentials exceed maximum allowed length.',
        });
      }

      // 1. Signed Google/Apple session Bearer/Cookie JWT token
      const sessionPayload = providedKey
        ? verifyToken(providedKey, sessionSecret)
        : null;
      if (
        sessionPayload &&
        sessionPayload.typ === 'session' &&
        (sessionPayload.folderName !== undefined || sessionPayload.email)
      ) {
        if (sessionStore && sessionPayload.sid && sessionStore.isRevoked(sessionPayload.sid)) {
          return res.status(401).json({
            success: false,
            canDelete: false,
            error: 'Session has been revoked. Please sign in again.',
          });
        }
        if (sessionStore && sessionPayload.sid) {
          sessionStore.touch(sessionPayload.sid);
        }
        const configuredFolder = resolveConfiguredUserFolder(
          sessionPayload.email,
          config
        );
        const effectiveFolder = configuredFolder.matched
          ? configuredFolder.folderName
          : (sessionPayload.folderName === '__ROOT__' || !sessionPayload.folderName
              ? null
              : sessionPayload.folderName);

        if (!effectiveFolder) {
          await contextService.ensureDefaultHashIndexReady();
          req.userContext = {
            folderName: null,
            storageDir: config.storageDir,
            hashIndex: contextService.defaultHashIndex,
            sub: sessionPayload.sub || null,
            email: sessionPayload.email || null,
            name: sessionPayload.name || null,
            nodeId: sessionPayload.nodeId || 'primary',
            sid: sessionPayload.sid || null,
            authType: 'google_session',
          };
          return next();
        }

        const folderCtx = await contextService.getOrCreateFolderContext(effectiveFolder);
        req.userContext = {
          ...folderCtx,
          sub: sessionPayload.sub || null,
          email: sessionPayload.email || null,
          name: sessionPayload.name || null,
          nodeId: sessionPayload.nodeId || 'primary',
          sid: sessionPayload.sid || null,
          authType: 'google_session',
        };
        return next();
      }

      // 2. Multi-user key map (USER_KEYS) with timing-safe comparison
      const matchedUserFolder = findUserFolderTimingSafe(config.userKeyMap, providedKey);
      if (matchedUserFolder !== null) {
        const folderCtx = await contextService.getOrCreateFolderContext(matchedUserFolder);
        req.userContext = {
          ...folderCtx,
          apiKey: providedKey,
          nodeId: 'primary',
          authType: 'api_key',
        };
        return next();
      }

      // 3. Single shared API_KEY with timing-safe comparison
      if (config.apiKey && timingSafeEqualStr(providedKey, config.apiKey)) {
        req.userContext = {
          folderName: null,
          apiKey: providedKey,
          storageDir: config.storageDir,
          hashIndex: contextService.defaultHashIndex,
          nodeId: 'primary',
          authType: 'api_key',
        };
        return next();
      }

      // 4. Open access when no authentication mechanism is configured
      const authRequired =
        config.userKeyMap.size > 0 ||
        Boolean(config.apiKey) ||
        Boolean(config.googleClientId) ||
        Boolean(config.gatewayUrl) ||
        config.requireAuth;
      if (!authRequired) {
        req.userContext = {
          folderName: null,
          storageDir: config.storageDir,
          hashIndex: contextService.defaultHashIndex,
          nodeId: 'primary',
          authType: 'open',
        };
        return next();
      }

      return res.status(401).json({
        success: false,
        canDelete: false,
        error: 'Unauthorized: Sign in with Google or provide a valid session token.',
      });
    } catch (err) {
      return next(err);
    }
  };
}

module.exports = {
  createAuthMiddleware,
  extractRequestCredential,
  findUserFolderTimingSafe,
};
