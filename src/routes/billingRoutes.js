/**
 * SUBSCRIPTION BILLING ROUTES
 *
 * - Public routes: `GET /api/billing/plans`
 * - Protected routes (after `authMiddleware`): `GET /api/billing/status`, `POST /api/billing/checkout`, `POST /api/billing/cancel`
 * - Webhook route (`POST /api/billing/webhook/:provider`) is mounted in `src/app.js` BEFORE `express.json()` with `express.raw()`.
 */

const express = require('express');

function createPublicBillingRoutes({ billingController }) {
  const router = express.Router();
  router.get('/plans', billingController.getPlans);
  return router;
}

function createProtectedBillingRoutes({ billingController }) {
  const router = express.Router();
  router.get('/status', billingController.getStatus);
  router.post('/checkout', billingController.createCheckout);
  router.post('/topup', billingController.createCheckout);
  router.post('/cancel', billingController.cancelSubscription);
  return router;
}

module.exports = {
  createPublicBillingRoutes,
  createProtectedBillingRoutes,
};
