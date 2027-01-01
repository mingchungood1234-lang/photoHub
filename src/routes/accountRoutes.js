/**
 * ACCOUNT & SESSION ROUTES (Authenticated via `authMiddleware`)
 *
 * Where this belongs: `src/routes/accountRoutes.js`, mounted in `src/routes/index.js`.
 * Where requests go:
 *   - `POST /api/auth/resolve` -> `controllers/authController.js` (`resolveNode`)
 *   - `GET /api/storage`       -> `controllers/accountController.js` (`getStorage`)
 *   - `GET /api/whoami`        -> `controllers/accountController.js` (`getWhoAmI`)
 */

const express = require('express');

function createAccountRoutes({ authController, accountController }) {
  const router = express.Router();

  router.post('/auth/resolve', authController.resolveNode);
  router.get('/auth/resolve', authController.resolveNode);
  router.get('/auth/resolve-node', authController.resolveNode);
  router.get('/auth/sessions', authController.listSessions);
  router.post('/auth/sessions/revoke', authController.revokeSessions);
  router.get('/storage', accountController.getStorage);
  router.get('/storage/my-sync-status', accountController.getMySyncStatus);
  router.get('/storage/buffer-status', accountController.getStorageBufferStatus);
  router.post('/storage/drain/retry-failed', accountController.retryFailedDrain);
  router.get('/whoami', accountController.getWhoAmI);
  router.get('/me', accountController.getWhoAmI);
  router.delete('/account', accountController.deleteAccount);
  router.post('/account/delete', accountController.deleteAccount);

  return router;
}

module.exports = { createAccountRoutes };
