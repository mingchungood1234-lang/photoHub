/**
 * BILLING, PAYG WALLET & SUBSCRIPTION CONTROLLER
 *
 * Endpoints:
 *   - GET  /api/billing/plans              (public)
 *   - GET  /api/billing/status             (authenticated)
 *   - POST /api/billing/checkout           (authenticated — fixed plan or PAYG top-up)
 *   - POST /api/billing/topup              (authenticated — alias for PAYG top-up)
 *   - POST /api/billing/webhook/:provider  (public raw-body HMAC verified)
 *   - POST /api/billing/cancel             (authenticated)
 */

const GIB = 1024 * 1024 * 1024;

function createBillingController({ config, billingService, contextService }) {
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
        const ledger = billingService.listOrdersForUser({
          sub: req.userContext && req.userContext.sub,
          email: req.userContext && req.userContext.email,
        });
        const catalog = billingService.getPlansCatalog();
        const freeBytes = Math.max(0, Number(config.freeTierQuotaBytes) || 20 * GIB);
        const usedBytes = Math.max(0, Number(storage.usedBytes) || 0);
        const billableGb = Math.max(0, usedBytes - freeBytes) / GIB;
        const rate = catalog.payg.rateSenPerGbMonth;
        const estimatedMonthlyBurnSen = billableGb > 0 ? Math.max(1, Math.ceil(billableGb * rate)) : 0;
        const walletBalanceSen = Math.max(0, Number(storage.walletBalanceSen) || 0);
        const dailyBurnSen = billableGb > 0 ? (billableGb * rate) / 30 : 0;
        const estimatedDaysRemaining =
          walletBalanceSen <= 0
            ? 0
            : dailyBurnSen > 0
              ? Math.floor(walletBalanceSen / dailyBurnSen)
              : null;

        return res.json({
          success: true,
          provider: catalog.provider,
          billingProvider: catalog.provider,
          currency: catalog.currency,
          plan: storage.plan,
          subscriptionStatus: storage.subscriptionStatus,
          subscriptionInterval: storage.subscriptionInterval,
          subscriptionExpiresAt: storage.subscriptionExpiresAt,
          walletBalanceSen,
          paygRateSenPerGbMonth: rate,
          estimatedMonthlyBurnSen,
          estimatedDaysRemaining,
          storage,
          payg: catalog.payg,
          plans: catalog.plans,
          ledger,
          orders: ledger,
        });
      } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
      }
    },

    async createCheckout(req, res) {
      try {
        const body = req.body || {};
        const planId = body.planId || (req.path.endsWith('/topup') ? 'payg' : '');
        const interval = body.interval || 'monthly';
        const topUpAmountSen = body.topUpAmountSen ?? body.amountSen ?? null;
        const returnBaseUrl = contextService.resolveRequestBaseUrl(req);
        const result = await billingService.createCheckoutSession({
          userCtx: req.userContext,
          planId,
          interval,
          topUpAmountSen,
          returnBaseUrl,
        });
        return res.json({
          success: true,
          ...result,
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
        const provider = String((req.params && req.params.provider) || '').trim().toLowerCase();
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

        if (
          event.type === 'invoice.paid' ||
          event.type === 'subscription.deleted' ||
          event.type === 'subscription.updated'
        ) {
          const result = await billingService.handleSubscriptionLifecycleEvent(event);
          return res.json({
            success: true,
            received: true,
            duplicate: result.duplicate,
            type: event.type,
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
