/**
 * STEALTH ADMIN AUTHENTICATION MIDDLEWARE (Protects `/admin` and `/api/admin/*`)
 *
 * Allowed credentials:
 *   1. Valid `ADMIN_KEY` (`X-Admin-Key`, `?adminKey=`, or `Authorization: Bearer <ADMIN_KEY>`)
 *      or valid `ADMIN_TOKEN` (`X-Admin-Token` or `Authorization: Bearer <ADMIN_TOKEN>`)
 *   2. Signed session JWT (via `Authorization: Bearer` or HttpOnly `photohub_session` cookie)
 *      whose user has `isAdmin: true` in `users.json` OR whose verified email is in `ADMIN_EMAILS`
 *   3. Open local dev mode ONLY when neither admin credentials nor any user auth are configured
 *
 * Unauthorized & non-admin callers receive a standard **404 Not Found** response (never 403 or login redirect)
 * so the existence of `/admin` and `/api/admin/*` is hidden from regular users.
 */

const crypto = require('crypto');
const { verifyToken } = require('../models/userModel');
const { parseCookieHeader, SESSION_COOKIE_NAME } = require('../services/sessionStoreService');

function timingSafeStringEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function sendStealthNotFound(req, res) {
  res.locals.isAuthFailure = true;
  const isApi = String(req.originalUrl || req.path || '').startsWith('/api/');
  if (isApi) {
    return res.status(404).json({
      success: false,
      error: 'Not Found',
    });
  }
  return res.status(404).type('text/plain').send(`Cannot ${req.method} ${req.originalUrl || req.path}`);
}

function createAdminAuthMiddleware({
  config,
  sessionSecret,
  userDirectory = null,
  sessionStore = null,
}) {
  return function adminAuthMiddleware(req, res, next) {
    const authHeader = String(req.headers.authorization || '').trim();
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const cookies = parseCookieHeader(req.headers.cookie);
    const cookieToken = String(cookies[SESSION_COOKIE_NAME] || '').trim();

    const providedAdminKey = String(
      req.headers['x-admin-key'] || req.query.adminKey || bearer || ''
    ).trim();
    const providedAdminToken = String(
      req.headers['x-admin-token'] || bearer || ''
    ).trim();

    const hasAdminKey = Boolean(config.adminKey);
    const hasAdminToken = Boolean(config.adminToken);
    const hasAdminEmails = config.adminEmails instanceof Set && config.adminEmails.size > 0;

    if (hasAdminKey && timingSafeStringEqual(providedAdminKey, config.adminKey)) {
      req.adminContext = { authType: 'admin_key', isAdmin: true };
      return next();
    }

    if (hasAdminToken && timingSafeStringEqual(providedAdminToken, config.adminToken)) {
      req.adminContext = { authType: 'admin_token', isAdmin: true };
      return next();
    }

    // Check signed session JWT from Bearer header or HttpOnly session cookie
    const sessionToken = bearer || cookieToken;
    if (sessionToken && sessionToken.includes('.')) {
      const payload = verifyToken(sessionToken, sessionSecret);
      if (payload && payload.typ === 'session') {
        const isRevoked = Boolean(
          sessionStore && payload.sid && sessionStore.isRevoked(payload.sid)
        );
        if (!isRevoked) {
          const email = String(payload.email || '').trim().toLowerCase();
          const userRec =
            userDirectory &&
            ((payload.sub && userDirectory.getBySub(payload.sub)) ||
              (email && userDirectory.getByEmail(email)));
          const isEmailAdmin = Boolean(hasAdminEmails && email && config.adminEmails.has(email));
          const isRecordAdmin = Boolean(userRec && userRec.isAdmin === true);
          if (isEmailAdmin || isRecordAdmin) {
            req.adminContext = {
              authType: 'admin_session',
              sub: payload.sub || null,
              email: email || null,
              isAdmin: true,
            };
            return next();
          }
        }
      }
    }

    // In local dev without any auth or admin credentials configured, allow local inspection cleanly
    const anyUserAuthConfigured =
      config.userKeyMap.size > 0 ||
      Boolean(config.apiKey) ||
      Boolean(config.googleClientId) ||
      config.requireAuth;

    if (!hasAdminKey && !hasAdminToken && !hasAdminEmails && !anyUserAuthConfigured) {
      req.adminContext = { authType: 'open_local', isAdmin: true };
      return next();
    }

    // Stealth 404: hide existence of /admin and /api/admin/* from unauthenticated & non-admin callers
    return sendStealthNotFound(req, res);
  };
}

module.exports = { createAdminAuthMiddleware };
