/**
 * MASTER ROUTER — Connects Express `/api` URLs to Route Modules
 *
 * Where this belongs: `src/routes/index.js`.
 * Where it comes from: Called once during startup by `src/app.js`.
 * Where requests go next:
 *   1. `/api/health`, `/api/auth/config`, `/api/auth/google/*`, `/api/auth/exchange` -> `publicRoutes` (NO login needed)
 *   2. Everything below runs `authMiddleware` first -> rejects invalid callers with 401
 *   3. Valid requests continue into `accountRoutes`, `uploadRoutes`, `proxyRoutes`, or `photoRoutes`
 */

const { createPublicRoutes } = require('./publicRoutes');
const { createAdminRoutes } = require('./adminRoutes');
const { createAccountRoutes } = require('./accountRoutes');
const { createUploadRoutes } = require('./uploadRoutes');
const { createProxyRoutes } = require('./proxyRoutes');
const { createPhotoRoutes } = require('./photoRoutes');
const { createStoragePoolRoutes } = require('./storagePoolRoutes');
const {
  createPublicBillingRoutes,
  createProtectedBillingRoutes,
} = require('./billingRoutes');

function mountRoutes(app, { authMiddleware, adminAuthMiddleware, uploadMiddleware, controllers, securityGuards = {} }) {
  // Public endpoints (Docker healthcheck, OAuth discovery/PKCE handshake, and public pricing catalog)
  app.use('/api', createPublicRoutes({ ...controllers, securityGuards }));
  if (controllers.billingController) {
    app.use('/api/billing', createPublicBillingRoutes({ billingController: controllers.billingController }));
  }

  // Admin dashboard APIs (protected by brute-force limiter + ADMIN_KEY or ADMIN_EMAILS)
  if (securityGuards.authBruteForceLimiter) {
    app.use('/api/admin', securityGuards.authBruteForceLimiter, adminAuthMiddleware, createAdminRoutes(controllers));
  } else {
    app.use('/api/admin', adminAuthMiddleware, createAdminRoutes(controllers));
  }

  // Signed presigned-style streaming PUT for Home Storage Node (authenticated via HMAC token)
  if (controllers.uploadController && typeof controllers.uploadController.gatewayPutUpload === 'function') {
    app.put('/api/upload/gateway-put', controllers.uploadController.gatewayPutUpload);
  }

  // Protect all remaining `/api/*` endpoints (with failed-auth brute-force protection)
  if (securityGuards.authBruteForceLimiter) {
    app.use('/api', securityGuards.authBruteForceLimiter);
  }
  app.use('/api', authMiddleware);

  if (controllers.billingController) {
    app.use('/api/billing', createProtectedBillingRoutes({ billingController: controllers.billingController }));
  }
  if (controllers.storagePoolController) {
    const poolRoutes = createStoragePoolRoutes({ ...controllers, securityGuards });
    app.use('/api/storage-pool', poolRoutes);
    app.use('/api/storage-pools', poolRoutes);
  }
  app.use('/api', createAccountRoutes(controllers));
  app.use('/api', createUploadRoutes({ ...controllers, uploadMiddleware, securityGuards }));
  app.use('/api', createProxyRoutes({ ...controllers, securityGuards }));
  app.use('/api', createPhotoRoutes({ ...controllers, securityGuards }));
}

module.exports = { mountRoutes };
