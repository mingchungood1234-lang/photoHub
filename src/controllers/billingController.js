/**
 * SUBSCRIPTION BILLING CONTROLLER
 *
 * Handles `/api/billing/plans` (public), `/api/billing/status`, `/api/billing/checkout`,
 * `/api/billing/cancel` (authenticated), and `/api/billing/webhook/:provider` (HMAC-verified).
 */

function createBillingController({ billingService, contextService }) {
  return {
    getPlans(_req, res) {
      const catalog = billingService.getPlansCatalog();
      return res.json({
        success: true,
        ...catalog,
      });
    },

    async getStatus(req, res) {
      try {
        const storage = await contextService.buildStorageSummary(req.userContext);
        const orders = billingService.listOrdersForUser({
          sub: req.userContext.sub,
          email: req.userContext.email,
        });
        return res.json({
          success: true,
          provider: billingService.getActiveProvider(),
          plan: storage.plan,
          quotaBytes: storage.quotaBytes,
          usedBytes: storage.usedBytes,
          reservedBytes: storage.reservedBytes,
          remainingBytes: storage.remainingBytes,
          isOverQuota: storage.isOverQuota,
          subscriptionStatus: storage.subscriptionStatus,
          subscriptionInterval: storage.subscriptionInterval,
          subscriptionExpiresAt: storage.subscriptionExpiresAt,
          orders,
        });
      } catch (err) {
        return res.status(err.statusCode || 500).json({
          success: false,
          error: err.message,
        });
      }
    },

    async createCheckout(req, res) {
      try {
        const { planId, interval = 'monthly' } = req.body || {};
        const returnBaseUrl = contextService.resolveRequestBaseUrl(req);
        const session = await billingService.createCheckoutSession({
          userCtx: req.userContext,
          planId,
          interval,
          returnBaseUrl,
        });
        return res.json({
          success: true,
          ...session,
        });
      } catch (err) {
        return res.status(err.statusCode || 500).json({
          success: false,
          error: err.message,
        });
      }
    },

    async handleWebhook(req, res) {
      try {
        const provider = req.params.provider;
        const rawBody = Buffer.isBuffer(req.body)
          ? req.body
          : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}), 'utf8');

        billingService.verifyWebhookSignature({
          provider,
          rawBody,
          headers: req.headers || {},
        });

        const event = billingService.parseWebhookEvent({ provider, rawBody });
        if (event.type === 'order.paid' && event.orderId) {
          const result = await billingService.activateOrder(event.orderId, {
            eventId: event.eventId,
            billingCustomerId: event.billingCustomerId,
            billingSubscriptionId: event.billingSubscriptionId,
          });
          return res.json({
            success: true,
            received: true,
            duplicate: result.duplicate,
            orderId: event.orderId,
          });
        }

        return res.json({
          success: true,
          received: true,
          ignored: true,
          type: event.type,
        });
      } catch (err) {
        return res.status(err.statusCode || 500).json({
          success: false,
          error: err.message,
        });
      }
    },

    async cancelSubscription(req, res) {
      try {
        const updated = await billingService.cancelSubscription(req.userContext);
        const storage = await contextService.buildStorageSummary(req.userContext);
        return res.json({
          success: true,
          plan: storage.plan,
          subscriptionStatus: updated.subscriptionStatus || storage.subscriptionStatus,
          subscriptionExpiresAt: updated.subscriptionExpiresAt || storage.subscriptionExpiresAt,
          storage,
        });
      } catch (err) {
        return res.status(err.statusCode || 500).json({
          success: false,
          error: err.message,
        });
      }
    },
  };
}

module.exports = { createBillingController };
