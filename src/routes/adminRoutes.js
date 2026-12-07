/**
 * ADMIN DASHBOARD ROUTES (Authenticated via `adminAuthMiddleware`)
 *
 * Where this belongs: `src/routes/adminRoutes.js`, mounted in `src/routes/index.js` at `/api/admin`.
 * Note: The browser HTML page itself (`GET /admin`) is mounted directly in `src/app.js`
 * so browsers can load the login form before sending `X-Admin-Key` to `/api/admin/*`.
 */

const express = require('express');

function createAdminRoutes({ adminController }) {
  const router = express.Router();

  router.get('/overview', adminController.getOverview);
  router.patch('/config', adminController.updateConfig);
  router.post('/config/reset', adminController.resetConfig);
  router.post('/test-s3', adminController.testS3);
  router.post('/test-home-node', adminController.testHomeNode);
  router.post('/retry-failed-jobs', adminController.retryFailedJobs);
  router.post('/rescan', adminController.rescanStorage);
  router.post('/user-quota', adminController.updateUserQuota);
  router.patch('/users/:id/quota', adminController.updateUserQuota);
  router.post('/generate-missing-proxies', adminController.generateMissingProxies);
  router.post('/migrate-heic-proxies', adminController.migrateHeicProxies);
  router.post('/cleanup-hygiene', adminController.cleanupHygiene);
  router.get('/backups', adminController.listBackups);
  router.post('/backups/run', adminController.runBackup);
  router.get('/backups/download', adminController.downloadBackupZip);
  router.delete('/shares/:token', adminController.revokeShareAdmin);
  router.delete('/chunked-uploads/:uploadId', adminController.abortChunkedUploadAdmin);
  router.get('/billing/orders', adminController.listBillingOrders);
  router.post('/billing/orders/:orderId/approve', adminController.approveBillingOrder);
  router.post('/billing/orders/:orderId/reject', adminController.rejectBillingOrder);

  return router;
}

module.exports = { createAdminRoutes };
