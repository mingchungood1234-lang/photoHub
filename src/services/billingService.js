/**
 * PLUGGABLE SUBSCRIPTION PLAN CATALOG & BILLING SERVICE
 *
 * Manages configurable storage tiers (`free`, `plus`, `pro`, `ultra`), durable order/webhook
 * persistence (`DATA_DIR/billing-orders.json`), idempotent webhook activation, and pluggable
 * payment provider adapters (`stripe`, `chip`, `manual`).
 */

const crypto = require('crypto');
const fsp = require('fs/promises');
const path = require('path');

const GIB = 1024 * 1024 * 1024;

function buildDefaultPlans(currency = 'USD', freeQuotaBytes = 20 * GIB) {
  const isMyr = currency === 'MYR';
  return [
    {
      id: 'free',
      name: 'Free',
      tagline: 'Private photo cloud for everyday memories',
      quotaBytes: freeQuotaBytes > 0 ? freeQuotaBytes : 20 * GIB,
      quotaLabel: `${Math.round((freeQuotaBytes > 0 ? freeQuotaBytes : 20 * GIB) / GIB)} GB`,
      monthlyPriceCents: 0,
      yearlyPriceCents: 0,
      currency,
      popular: false,
      features: [
        '20 GB private S3 cloud storage',
        'Full-resolution originals & HEIC/RAW support',
        'Phone space-saving proxy compression',
        'Password-protected shared links',
      ],
    },
    {
      id: 'plus',
      name: 'Plus',
      tagline: 'Room for years of photos & 4K family clips',
      quotaBytes: 100 * GIB,
      quotaLabel: '100 GB',
      monthlyPriceCents: isMyr ? 990 : 299,
      yearlyPriceCents: isMyr ? 9900 : 2990,
      currency,
      popular: false,
      features: [
        '100 GB direct-to-S3 cloud storage',
        'Fast direct uploads & downloads',
        'Full-resolution originals + 4K video proxies',
        'Interactive Photo Map & Smart Cleanup',
      ],
    },
    {
      id: 'pro',
      name: 'Pro',
      tagline: 'Our best value for growing photo & video libraries',
      quotaBytes: 500 * GIB,
      quotaLabel: '500 GB',
      monthlyPriceCents: isMyr ? 2490 : 699,
      yearlyPriceCents: isMyr ? 24900 : 6990,
      currency,
      popular: true,
      features: [
        '500 GB direct-to-S3 cloud storage',
        'Zero-gateway high-speed S3 transfers',
        'Unlimited albums, shares & multi-device sync',
        'Priority proxy & HDR video transcoding',
      ],
    },
    {
      id: 'ultra',
      name: 'Ultra',
      tagline: 'Massive archive for creators & whole families',
      quotaBytes: 1024 * GIB,
      quotaLabel: '1 TB',
      monthlyPriceCents: isMyr ? 4490 : 1199,
      yearlyPriceCents: isMyr ? 44900 : 11990,
      currency,
      popular: false,
      features: [
        '1 TB direct-to-S3 cloud storage',
        'Original ProRAW, DNG & 4K ProRes archival',
        'Multi-device iOS, Android & Web access',
        'Automated crash-safe metadata backups',
      ],
    },
  ];
}

function timingSafeHexEqual(a, b) {
  const bufA = Buffer.from(String(a || '').trim().toLowerCase(), 'utf8');
  const bufB = Buffer.from(String(b || '').trim().toLowerCase(), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

class BillingService {
  constructor({ config, userDirectory }) {
    this.config = config;
    this.userDirectory = userDirectory;
    this.filePath = path.join(config.dataDir, 'billing-orders.json');
    this.orders = new Map(); // orderId -> order
    this.processedWebhookIds = new Set();
    this.writePromise = Promise.resolve();
    this.plans = this._loadPlanCatalog();
  }

  _loadPlanCatalog() {
    const billingCfg = (this.config && this.config.billing) || {};
    const currency = billingCfg.currency || 'USD';
    const freeQuotaBytes = Number(this.config && this.config.freeTierQuotaBytes) || 20 * GIB;
    if (billingCfg.plansJson) {
      try {
        const parsed =
          typeof billingCfg.plansJson === 'string'
            ? JSON.parse(billingCfg.plansJson)
            : billingCfg.plansJson;
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed.map((p) => ({
            id: String(p.id || '').trim().toLowerCase(),
            name: String(p.name || p.id || 'Plan'),
            tagline: String(p.tagline || ''),
            quotaBytes: Math.max(0, Number(p.quotaBytes) || 0),
            quotaLabel: String(p.quotaLabel || `${Math.round((Number(p.quotaBytes) || 0) / GIB)} GB`),
            monthlyPriceCents: Math.max(0, Number(p.monthlyPriceCents) || 0),
            yearlyPriceCents: Math.max(0, Number(p.yearlyPriceCents) || 0),
            currency: String(p.currency || currency).toUpperCase(),
            popular: Boolean(p.popular),
            features: Array.isArray(p.features) ? p.features.map(String) : [],
          }));
        }
      } catch (err) {
        console.warn('Warning: invalid BILLING_PLANS_JSON, falling back to defaults:', err.message);
      }
    }
    return buildDefaultPlans(currency, freeQuotaBytes);
  }

  getActiveProvider() {
    const billingCfg = (this.config && this.config.billing) || {};
    const raw = String(billingCfg.provider || 'manual').trim().toLowerCase();
    if (raw === 'stripe' && billingCfg.stripeSecretKey) return 'stripe';
    if (raw === 'chip' && billingCfg.chipApiKey && billingCfg.chipBrandId) return 'chip';
    if (raw === 'billplz' && billingCfg.billplzApiKey && billingCfg.billplzCollectionId) return 'billplz';
    return 'manual';
  }

  getPlansCatalog() {
    const billingCfg = (this.config && this.config.billing) || {};
    return {
      provider: this.getActiveProvider(),
      currency: billingCfg.currency || 'USD',
      plans: this.plans,
    };
  }

  getPlanById(planId) {
    const clean = String(planId || '').trim().toLowerCase();
    return this.plans.find((p) => p.id === clean) || null;
  }

  async init() {
    await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const raw = await fsp.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        for (const order of Array.isArray(parsed.orders) ? parsed.orders : []) {
          if (order && order.orderId) {
            this.orders.set(order.orderId, order);
          }
        }
        for (const evId of Array.isArray(parsed.processedWebhookIds) ? parsed.processedWebhookIds : []) {
          if (evId) this.processedWebhookIds.add(String(evId));
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.warn('Warning: could not read billing-orders.json, starting fresh:', err.message);
      }
    }
  }

  async persist() {
    const snapshot = {
      orders: Array.from(this.orders.values()),
      processedWebhookIds: Array.from(this.processedWebhookIds).slice(-5000),
    };
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    const serialized = JSON.stringify(snapshot, null, 2);
    this.writePromise = this.writePromise
      .catch(() => {})
      .then(async () => {
        await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
        await fsp.writeFile(tmpPath, serialized, 'utf8');
        await fsp.rename(tmpPath, this.filePath);
      });
    return this.writePromise;
  }

  listOrdersForUser({ sub = null, email = null } = {}) {
    const cleanSub = String(sub || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    return Array.from(this.orders.values())
      .filter((o) => {
        if (cleanSub && o.userSub === cleanSub) return true;
        if (cleanEmail && String(o.userEmail || '').toLowerCase() === cleanEmail) return true;
        return false;
      })
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
      .slice(0, 25);
  }

  listAllOrders({ status = null, limit = 100 } = {}) {
    let list = Array.from(this.orders.values());
    if (status) {
      const cleanStatus = String(status).trim().toLowerCase();
      list = list.filter((o) => o.status === cleanStatus);
    }
    list.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return list.slice(0, Math.max(1, Number(limit) || 100));
  }

  async createCheckoutSession({ userCtx, planId, interval = 'monthly', returnBaseUrl = '' }) {
    const plan = this.getPlanById(planId);
    if (!plan) {
      const err = new Error('Unknown subscription plan.');
      err.statusCode = 400;
      throw err;
    }
    if (plan.id === 'free' || plan.monthlyPriceCents <= 0) {
      const err = new Error('Cannot start paid checkout for the Free tier. Use Cancel Renewal to revert at period end.');
      err.statusCode = 400;
      throw err;
    }
    const cleanInterval = String(interval || 'monthly').trim().toLowerCase();
    if (cleanInterval !== 'monthly' && cleanInterval !== 'yearly') {
      const err = new Error('Invalid billing interval. Must be "monthly" or "yearly".');
      err.statusCode = 400;
      throw err;
    }

    const amountCents = cleanInterval === 'yearly' ? plan.yearlyPriceCents : plan.monthlyPriceCents;
    const provider = this.getActiveProvider();
    const orderId = `ord_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
    const referenceCode = `PH-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const cleanBase = String(returnBaseUrl || this.config.publicUrl || '').replace(/\/+$/, '');
    const successUrl = cleanBase ? `${cleanBase}/gallery?billing=success&order=${encodeURIComponent(orderId)}` : '/gallery?billing=success';
    const cancelUrl = cleanBase ? `${cleanBase}/gallery?billing=cancelled&order=${encodeURIComponent(orderId)}` : '/gallery?billing=cancelled';

    const order = {
      orderId,
      referenceCode,
      provider,
      status: 'pending_payment',
      userSub: (userCtx && userCtx.sub) || null,
      userEmail: (userCtx && userCtx.email) || null,
      userFolder: (userCtx && userCtx.folderName) || null,
      planId: plan.id,
      planName: plan.name,
      quotaBytes: plan.quotaBytes,
      quotaLabel: plan.quotaLabel,
      interval: cleanInterval,
      amountCents,
      currency: plan.currency,
      checkoutUrl: null,
      providerSessionId: null,
      createdAt: new Date().toISOString(),
      paidAt: null,
    };

    if (provider === 'stripe') {
      const params = new URLSearchParams();
      params.set('mode', 'subscription');
      params.set('success_url', successUrl);
      params.set('cancel_url', cancelUrl);
      params.set('client_reference_id', orderId);
      if (order.userEmail) params.set('customer_email', order.userEmail);
      params.set('line_items[0][quantity]', '1');
      params.set('line_items[0][price_data][currency]', plan.currency.toLowerCase());
      params.set('line_items[0][price_data][unit_amount]', String(amountCents));
      params.set('line_items[0][price_data][recurring][interval]', cleanInterval === 'yearly' ? 'year' : 'month');
      params.set('line_items[0][price_data][product_data][name]', `PhotoHub ${plan.name} (${plan.quotaLabel})`);
      params.set('metadata[orderId]', orderId);
      params.set('metadata[planId]', plan.id);
      params.set('metadata[interval]', cleanInterval);

      const resp = await fetch('https://api.stripe.com/v1/checkout/sessions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.config.billing.stripeSecretKey}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: params.toString(),
      });
      const body = await resp.json().catch(() => ({}));
      if (!resp.ok || !body.url) {
        const err = new Error((body.error && body.error.message) || `Stripe checkout failed (HTTP ${resp.status})`);
        err.statusCode = 502;
        throw err;
      }
      order.checkoutUrl = body.url;
      order.providerSessionId = body.id || null;
    } else if (provider === 'chip') {
      const payload = {
        brand_id: this.config.billing.chipBrandId,
        reference: orderId,
        success_redirect: successUrl,
        failure_redirect: cancelUrl,
        client: { email: order.userEmail || 'user@photohub.local' },
        purchase: {
          currency: plan.currency,
          products: [
            {
              name: `PhotoHub ${plan.name} (${plan.quotaLabel} / ${cleanInterval})`,
              price: amountCents,
              quantity: 1,
            },
          ],
        },
      };
      const resp = await fetch('https://gate.chip-in.asia/api/v1/purchases/', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.config.billing.chipApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      const body = await resp.json().catch(() => ({}));
      if (!resp.ok || !body.checkout_url) {
        const err = new Error(`CHIP checkout failed (HTTP ${resp.status})`);
        err.statusCode = 502;
        throw err;
      }
      order.checkoutUrl = body.checkout_url;
      order.providerSessionId = body.id || null;
    }

    this.orders.set(orderId, order);
    await this.persist();

    return {
      orderId,
      referenceCode,
      mode: provider,
      checkoutUrl: order.checkoutUrl,
      order,
    };
  }

  /**
   * Verifies HMAC webhook signatures for `stripe`, `chip`, or `billplz`.
   */
  verifyWebhookSignature({ provider, rawBody, headers = {} }) {
    const cleanProvider = String(provider || '').trim().toLowerCase();
    const billingCfg = (this.config && this.config.billing) || {};
    const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8');

    if (cleanProvider === 'stripe') {
      const secret = billingCfg.stripeWebhookSecret;
      if (!secret) {
        const err = new Error('Stripe webhook secret is not configured.');
        err.statusCode = 401;
        throw err;
      }
      const sigHeader = String(headers['stripe-signature'] || '');
      const parts = {};
      for (const seg of sigHeader.split(',')) {
        const [k, v] = seg.split('=');
        if (k && v) parts[k.trim()] = v.trim();
      }
      if (!parts.t || !parts.v1) {
        const err = new Error('Invalid Stripe-Signature header.');
        err.statusCode = 401;
        throw err;
      }
      const expected = crypto
        .createHmac('sha256', secret)
        .update(`${parts.t}.${bodyBuf.toString('utf8')}`)
        .digest('hex');
      if (!timingSafeHexEqual(parts.v1, expected)) {
        const err = new Error('Stripe webhook signature verification failed.');
        err.statusCode = 401;
        throw err;
      }
      return true;
    }

    if (cleanProvider === 'chip' || cleanProvider === 'billplz') {
      const secret =
        cleanProvider === 'chip' ? billingCfg.chipWebhookSecret : billingCfg.billplzXSignatureKey;
      if (!secret) {
        const err = new Error(`${cleanProvider} webhook secret is not configured.`);
        err.statusCode = 401;
        throw err;
      }
      const sigHeader = String(headers['x-signature'] || headers['x-webhook-signature'] || '').trim();
      const expected = crypto.createHmac('sha256', secret).update(bodyBuf).digest('hex');
      if (!timingSafeHexEqual(sigHeader, expected)) {
        const err = new Error(`${cleanProvider} webhook signature verification failed.`);
        err.statusCode = 401;
        throw err;
      }
      return true;
    }

    const err = new Error(`Unsupported billing webhook provider: ${cleanProvider}`);
    err.statusCode = 400;
    throw err;
  }

  /**
   * Parses verified webhook JSON into `{ eventId, type, orderId, billingCustomerId, billingSubscriptionId }`.
   */
  parseWebhookEvent({ provider, rawBody }) {
    const cleanProvider = String(provider || '').trim().toLowerCase();
    const text = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      const err = new Error('Invalid JSON webhook payload.');
      err.statusCode = 400;
      throw err;
    }

    if (cleanProvider === 'stripe') {
      const obj = (payload.data && payload.data.object) || {};
      const orderId = (obj.metadata && obj.metadata.orderId) || obj.client_reference_id || null;
      return {
        eventId: payload.id || `stripe_${orderId}_${Date.now()}`,
        type: payload.type === 'checkout.session.completed' ? 'order.paid' : String(payload.type || 'ignored'),
        orderId,
        billingCustomerId: obj.customer || null,
        billingSubscriptionId: obj.subscription || null,
      };
    }

    // CHIP / Billplz generic normalized event
    const isPaid =
      payload.status === 'paid' ||
      payload.paid === true ||
      payload.event_type === 'purchase.paid';
    return {
      eventId: String(payload.event_id || payload.id || `evt_${payload.reference || ''}`),
      type: isPaid ? 'order.paid' : String(payload.event_type || payload.status || 'ignored'),
      orderId: payload.reference || payload.orderId || null,
      billingCustomerId: payload.client_id || null,
      billingSubscriptionId: payload.id || null,
    };
  }

  async activateOrder(orderId, { eventId = null, billingCustomerId = null, billingSubscriptionId = null } = {}) {
    if (eventId && this.processedWebhookIds.has(String(eventId))) {
      const existingOrder = this.orders.get(String(orderId || '').trim()) || null;
      return { duplicate: true, order: existingOrder, user: null };
    }

    const cleanId = String(orderId || '').trim();
    const order = this.orders.get(cleanId);
    if (!order) {
      const err = new Error('Billing order not found.');
      err.statusCode = 404;
      throw err;
    }

    if (order.status === 'paid') {
      if (eventId) {
        this.processedWebhookIds.add(String(eventId));
        await this.persist();
      }
      return { duplicate: true, order, user: null };
    }

    const durationDays = order.interval === 'yearly' ? 365 : 30;
    const durationMs = durationDays * 24 * 60 * 60 * 1000;
    const targetIdentifier = order.userSub || order.userEmail;
    const existingUser =
      (order.userSub && this.userDirectory.getBySub(order.userSub)) ||
      (order.userEmail && this.userDirectory.getByEmail(order.userEmail)) ||
      null;

    // Extend from current future expiry if already active, otherwise from now
    const now = Date.now();
    const currentExpMs =
      existingUser && existingUser.subscriptionExpiresAt
        ? Date.parse(existingUser.subscriptionExpiresAt)
        : NaN;
    const baseMs = Number.isFinite(currentExpMs) && currentExpMs > now ? currentExpMs : now;
    const nextExpiresAt = new Date(baseMs + durationMs).toISOString();

    const updatedUser = targetIdentifier
      ? await this.userDirectory.updateUserQuota(targetIdentifier, {
          plan: order.planId,
          quotaBytes: order.quotaBytes,
          subscriptionStatus: 'active',
          subscriptionInterval: order.interval,
          subscriptionExpiresAt: nextExpiresAt,
          ...(billingCustomerId ? { billingCustomerId } : {}),
          ...(billingSubscriptionId ? { billingSubscriptionId } : {}),
        })
      : null;

    order.status = 'paid';
    order.paidAt = new Date().toISOString();
    order.subscriptionExpiresAt = nextExpiresAt;
    if (eventId) {
      this.processedWebhookIds.add(String(eventId));
    }
    this.orders.set(cleanId, order);
    await this.persist();

    return { duplicate: false, order, user: updatedUser };
  }

  async rejectOrder(orderId, reason = '') {
    const cleanId = String(orderId || '').trim();
    const order = this.orders.get(cleanId);
    if (!order) {
      const err = new Error('Billing order not found.');
      err.statusCode = 404;
      throw err;
    }
    if (order.status === 'paid') {
      const err = new Error('Cannot reject an order that has already been paid.');
      err.statusCode = 409;
      throw err;
    }
    order.status = 'rejected';
    order.rejectedAt = new Date().toISOString();
    if (reason) order.rejectReason = String(reason).slice(0, 200);
    this.orders.set(cleanId, order);
    await this.persist();
    return order;
  }

  async cancelSubscription(userCtx) {
    const identifier = (userCtx && (userCtx.sub || userCtx.email)) || '';
    if (!identifier) {
      const err = new Error('User account not found.');
      err.statusCode = 404;
      throw err;
    }
    const existing =
      (userCtx.sub && this.userDirectory.getBySub(userCtx.sub)) ||
      (userCtx.email && this.userDirectory.getByEmail(userCtx.email)) ||
      null;
    if (!existing) {
      const err = new Error('User record not found.');
      err.statusCode = 404;
      throw err;
    }
    if (!existing.plan || existing.plan === 'free') {
      return {
        plan: 'free',
        subscriptionStatus: 'none',
        subscriptionExpiresAt: null,
      };
    }
    // Keep paid quota active until subscriptionExpiresAt; mark canceling so auto-renewal stops
    const updated = await this.userDirectory.updateUserQuota(identifier, {
      subscriptionStatus: 'canceling',
    });
    return updated;
  }
}

module.exports = { BillingService, buildDefaultPlans };
