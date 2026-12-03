/**
 * PLUGGABLE SUBSCRIPTION PLAN CATALOG, PAYG WALLET & STRIPE BILLING SERVICE
 *
 * Manages:
 *   - Fixed storage tiers (`free` 20 GB, `plus` 200 GB, `pro` 600 GB, `ultra` 2 TB) in MYR (configurable)
 *   - Prepaid Pay-As-You-Go (PAYG) Storage Wallet (first 20 GB free, RM 0.045 / GB-month above 20 GB)
 *   - Durable order & wallet ledger (`DATA_DIR/billing-ledger.json`, migrating legacy `billing-orders.json`)
 *   - Stripe Checkout (`mode: 'subscription'` & `mode: 'payment'`) + HMAC webhooks + `manual` fallback
 */

const crypto = require('crypto');
const fsp = require('fs/promises');
const path = require('path');

const GIB = 1024 * 1024 * 1024;
const PAYG_MIN_TOPUP_SEN = 1000; // RM 10.00 minimum top-up
const PAYG_TOPUP_PRESETS_SEN = [1000, 2500, 5000]; // RM 10, RM 25, RM 50

function buildDefaultPlans(currency = 'MYR', freeQuotaBytes = 20 * GIB) {
  const isMyr = currency === 'MYR';
  const freeGb = Math.max(1, Math.round((freeQuotaBytes > 0 ? freeQuotaBytes : 20 * GIB) / GIB));
  return [
    {
      id: 'free',
      name: 'Free',
      tagline: 'Private photo cloud for everyday memories',
      quotaBytes: freeQuotaBytes > 0 ? freeQuotaBytes : 20 * GIB,
      quotaGb: freeGb,
      quotaLabel: `${freeGb} GB`,
      monthlyPriceCents: 0,
      yearlyPriceCents: 0,
      currency,
      popular: false,
      features: [
        `${freeGb} GB private S3 cloud storage`,
        'Full-resolution originals & HEIC/RAW support',
        'Phone space-saving proxy compression',
        'Password-protected shared links',
      ],
    },
    {
      id: 'plus',
      name: 'Plus',
      tagline: 'Room for years of photos & 4K family clips',
      quotaBytes: 200 * GIB,
      quotaGb: 200,
      quotaLabel: '200 GB',
      monthlyPriceCents: isMyr ? 890 : 249,
      yearlyPriceCents: isMyr ? 8900 : 2490,
      currency,
      popular: false,
      features: [
        '200 GB direct-to-S3 cloud storage',
        'Fast direct uploads & 302 S3 downloads',
        'Full-resolution originals + 4K video proxies',
        'Interactive Photo Map & Smart Cleanup',
      ],
    },
    {
      id: 'pro',
      name: 'Pro',
      tagline: 'Our best value for growing photo & video libraries',
      quotaBytes: 600 * GIB,
      quotaGb: 600,
      quotaLabel: '600 GB',
      monthlyPriceCents: isMyr ? 1690 : 449,
      yearlyPriceCents: isMyr ? 16900 : 4490,
      currency,
      popular: true,
      features: [
        '600 GB direct-to-S3 cloud storage',
        'Zero-gateway high-speed S3 transfers',
        'Unlimited albums, shares & multi-device sync',
        'Priority proxy & HDR video transcoding',
      ],
    },
    {
      id: 'ultra',
      name: 'Ultra',
      tagline: 'Massive archive for creators & whole families',
      quotaBytes: 2048 * GIB,
      quotaGb: 2048,
      quotaLabel: '2 TB',
      monthlyPriceCents: isMyr ? 3690 : 949,
      yearlyPriceCents: isMyr ? 36900 : 9490,
      currency,
      popular: false,
      features: [
        '2 TB direct-to-S3 cloud storage',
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
    this.filePath = path.join(config.dataDir, 'billing-ledger.json');
    this.legacyFilePath = path.join(config.dataDir, 'billing-orders.json');
    this.orders = new Map(); // orderId -> order/ledger entry
    this.processedWebhookIds = new Set();
    this.writePromise = Promise.resolve();
    this.plans = this._loadPlanCatalog();
  }

  _loadPlanCatalog() {
    const billingCfg = (this.config && this.config.billing) || {};
    const currency = billingCfg.currency || 'MYR';
    const freeQuotaBytes = Number(this.config && this.config.freeTierQuotaBytes) || 20 * GIB;
    if (billingCfg.plansJson) {
      try {
        const parsed =
          typeof billingCfg.plansJson === 'string'
            ? JSON.parse(billingCfg.plansJson)
            : billingCfg.plansJson;
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed.map((p) => {
            const qb = Math.max(0, Number(p.quotaBytes) || 0);
            const qGb = Math.max(0, Number(p.quotaGb) || Math.round(qb / GIB));
            return {
              id: String(p.id || '').trim().toLowerCase(),
              name: String(p.name || p.id || 'Plan'),
              tagline: String(p.tagline || ''),
              quotaBytes: qb,
              quotaGb: qGb,
              quotaLabel: String(p.quotaLabel || (qGb >= 1024 ? `${Math.round(qGb / 1024)} TB` : `${qGb} GB`)),
              monthlyPriceCents: Math.max(0, Number(p.monthlyPriceCents) || 0),
              yearlyPriceCents: Math.max(0, Number(p.yearlyPriceCents) || 0),
              currency: String(p.currency || currency).toUpperCase(),
              popular: Boolean(p.popular),
              features: Array.isArray(p.features) ? p.features.map(String) : [],
            };
          });
        }
      } catch (err) {
        console.warn('Warning: invalid BILLING_PLANS_JSON, falling back to defaults:', err.message);
      }
    }
    return buildDefaultPlans(currency, freeQuotaBytes);
  }

  getActiveProvider() {
    const billingCfg = (this.config && this.config.billing) || {};
    const raw = String(billingCfg.provider || '').trim().toLowerCase();
    if (raw === 'stripe' && billingCfg.stripeSecretKey) return 'stripe';
    if (raw === 'chip' && billingCfg.chipApiKey && billingCfg.chipBrandId) return 'chip';
    if (raw === 'billplz' && billingCfg.billplzApiKey && billingCfg.billplzCollectionId) return 'billplz';
    if (!raw && billingCfg.stripeSecretKey) return 'stripe';
    return 'manual';
  }

  getPaygConfig() {
    const billingCfg = (this.config && this.config.billing) || {};
    const freeQuotaBytes = Number(this.config && this.config.freeTierQuotaBytes) || 20 * GIB;
    return {
      freeGb: Math.max(1, Math.round(freeQuotaBytes / GIB)),
      rateSenPerGbMonth: Math.max(0.1, Number(billingCfg.paygRateSenPerGbMonth) || 4.5),
      maxQuotaGb: Math.max(20, Number(billingCfg.paygMaxQuotaGb) || 5120),
      minRunwayDays: Math.max(1, Number(billingCfg.paygMinRunwayDays) || 3),
      minTopUpSen: PAYG_MIN_TOPUP_SEN,
      topUpPresetsSen: PAYG_TOPUP_PRESETS_SEN,
      currency: billingCfg.currency || 'MYR',
    };
  }

  getPlansCatalog() {
    const billingCfg = (this.config && this.config.billing) || {};
    const provider = this.getActiveProvider();
    return {
      provider,
      billingProvider: provider,
      currency: billingCfg.currency || 'MYR',
      plans: this.plans,
      payg: this.getPaygConfig(),
    };
  }

  getPlanById(planId) {
    const clean = String(planId || '').trim().toLowerCase();
    return this.plans.find((p) => p.id === clean) || null;
  }

  async init() {
    await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
    let loaded = false;
    for (const candidate of [this.filePath, this.legacyFilePath]) {
      try {
        const raw = await fsp.readFile(candidate, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          for (const order of Array.isArray(parsed.orders) ? parsed.orders : []) {
            if (order && order.orderId) {
              this.orders.set(order.orderId, order);
            }
          }
          const ids = Array.isArray(parsed.processedEventIds)
            ? parsed.processedEventIds
            : Array.isArray(parsed.processedWebhookIds)
              ? parsed.processedWebhookIds
              : [];
          for (const evId of ids) {
            if (evId) this.processedWebhookIds.add(String(evId));
          }
          loaded = true;
          break;
        }
      } catch (err) {
        if (err.code !== 'ENOENT') {
          console.warn(`Warning: could not read ${path.basename(candidate)}:`, err.message);
        }
      }
    }
    if (!loaded) {
      this.orders.clear();
    }
  }

  async persist() {
    const snapshot = {
      orders: Array.from(this.orders.values()),
      processedEventIds: Array.from(this.processedWebhookIds).slice(-5000),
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

  async recordLedgerEntry({
    userSub = null,
    userEmail = null,
    kind = 'admin_adjustment',
    planId = 'payg',
    amountSen = 0,
    status = 'paid',
    note = '',
    billingDate = null,
  } = {}) {
    const orderId = `led_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const currency = (this.config && this.config.billing && this.config.billing.currency) || 'MYR';
    const entry = {
      orderId,
      kind,
      provider: kind === 'payg_daily_deduction' ? 'system' : 'admin',
      status,
      userSub,
      userEmail,
      planId,
      planName: planId === 'payg' ? 'PAYG Wallet' : planId,
      interval: null,
      amountSen: Math.round(Number(amountSen) || 0),
      amountCents: Math.round(Number(amountSen) || 0),
      currency,
      note: String(note || '').slice(0, 240),
      billingDate: billingDate || null,
      createdAt: new Date().toISOString(),
      paidAt: status === 'paid' ? new Date().toISOString() : null,
    };
    this.orders.set(orderId, entry);
    await this.persist();
    return entry;
  }

  listOrdersForUser({ sub = null, email = null, limit = 30 } = {}) {
    const cleanSub = String(sub || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    return Array.from(this.orders.values())
      .filter((o) => {
        if (cleanSub && o.userSub === cleanSub) return true;
        if (cleanEmail && String(o.userEmail || '').toLowerCase() === cleanEmail) return true;
        return false;
      })
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
      .slice(0, Math.max(1, Number(limit) || 30));
  }

  listAllOrders({ status = null, kind = null, limit = 100 } = {}) {
    let list = Array.from(this.orders.values());
    if (status) {
      const cleanStatus = String(status).trim().toLowerCase();
      list = list.filter((o) => o.status === cleanStatus);
    }
    if (kind) {
      const cleanKind = String(kind).trim().toLowerCase();
      list = list.filter((o) => (o.kind || 'subscription') === cleanKind);
    }
    list.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return list.slice(0, Math.max(1, Number(limit) || 100));
  }

  async createCheckoutSession({
    userCtx,
    planId,
    interval = 'monthly',
    topUpAmountSen = null,
    returnBaseUrl = '',
  }) {
    const cleanPlanId = String(planId || '').trim().toLowerCase();
    const billingCfg = (this.config && this.config.billing) || {};
    const currency = billingCfg.currency || 'MYR';
    const provider = this.getActiveProvider();
    const orderId = `ord_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
    const referenceCode = `PH-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const cleanBase = String(returnBaseUrl || this.config.publicUrl || '').replace(/\/+$/, '');
    const successUrl = cleanBase
      ? `${cleanBase}/gallery?billing=success&session_id={CHECKOUT_SESSION_ID}&order=${encodeURIComponent(orderId)}`
      : '/gallery?billing=success';
    const cancelUrl = cleanBase
      ? `${cleanBase}/gallery?billing=cancelled&order=${encodeURIComponent(orderId)}`
      : '/gallery?billing=cancelled';

    // Branch A: Prepaid PAYG Wallet Top-Up
    if (cleanPlanId === 'payg') {
      const parsedSen = Math.round(Number(topUpAmountSen) || 0);
      if (!Number.isFinite(parsedSen) || parsedSen < PAYG_MIN_TOPUP_SEN) {
        const err = new Error(
          `Minimum PAYG top-up is ${currency} ${(PAYG_MIN_TOPUP_SEN / 100).toFixed(2)} (${PAYG_MIN_TOPUP_SEN} sen).`
        );
        err.statusCode = 400;
        throw err;
      }

      const order = {
        orderId,
        referenceCode,
        kind: 'payg_topup',
        provider,
        status: 'pending_payment',
        userSub: (userCtx && userCtx.sub) || null,
        userEmail: (userCtx && userCtx.email) || null,
        userFolder: (userCtx && userCtx.folderName) || null,
        planId: 'payg',
        planName: 'PAYG Storage Credit',
        quotaBytes: null,
        quotaLabel: 'Pay-As-You-Go',
        interval: null,
        amountSen: parsedSen,
        amountCents: parsedSen,
        currency,
        checkoutUrl: null,
        providerSessionId: null,
        createdAt: new Date().toISOString(),
        paidAt: null,
      };

      if (provider === 'stripe') {
        const params = new URLSearchParams();
        params.set('mode', 'payment');
        params.set('success_url', successUrl);
        params.set('cancel_url', cancelUrl);
        params.set('client_reference_id', orderId);
        if (order.userEmail) params.set('customer_email', order.userEmail);
        if (currency === 'MYR') {
          params.append('payment_method_types[]', 'card');
          params.append('payment_method_types[]', 'fpx');
          params.append('payment_method_types[]', 'grabpay');
        }
        params.set('line_items[0][quantity]', '1');
        params.set('line_items[0][price_data][currency]', currency.toLowerCase());
        params.set('line_items[0][price_data][unit_amount]', String(parsedSen));
        params.set(
          'line_items[0][price_data][product_data][name]',
          `PhotoHub PAYG Storage Credit (${currency} ${(parsedSen / 100).toFixed(2)})`
        );
        params.set('metadata[orderId]', orderId);
        params.set('metadata[kind]', 'payg_topup');
        params.set('metadata[planId]', 'payg');
        params.set('metadata[topUpAmountSen]', String(parsedSen));

        const resp = await fetch('https://api.stripe.com/v1/checkout/sessions', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${billingCfg.stripeSecretKey}`,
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
      }

      this.orders.set(orderId, order);
      await this.persist();
      return {
        orderId,
        referenceCode,
        kind: 'payg_topup',
        mode: provider,
        checkoutUrl: order.checkoutUrl,
        order,
      };
    }

    // Branch B: Fixed-Tier Subscription (`plus`, `pro`, `ultra`)
    const plan = this.getPlanById(cleanPlanId);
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
    const order = {
      orderId,
      referenceCode,
      kind: 'subscription',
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
      amountSen: amountCents,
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
      const priceKey = `${plan.id}_${cleanInterval}`;
      const configuredPriceId = billingCfg.stripePrices && billingCfg.stripePrices[priceKey];
      params.set('line_items[0][quantity]', '1');
      if (configuredPriceId) {
        params.set('line_items[0][price]', configuredPriceId);
      } else {
        params.set('line_items[0][price_data][currency]', plan.currency.toLowerCase());
        params.set('line_items[0][price_data][unit_amount]', String(amountCents));
        params.set('line_items[0][price_data][recurring][interval]', cleanInterval === 'yearly' ? 'year' : 'month');
        params.set('line_items[0][price_data][product_data][name]', `PhotoHub ${plan.name} (${plan.quotaLabel})`);
      }
      params.set('metadata[orderId]', orderId);
      params.set('metadata[kind]', 'subscription');
      params.set('metadata[planId]', plan.id);
      params.set('metadata[interval]', cleanInterval);

      const resp = await fetch('https://api.stripe.com/v1/checkout/sessions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${billingCfg.stripeSecretKey}`,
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
        brand_id: billingCfg.chipBrandId,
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
          Authorization: `Bearer ${billingCfg.chipApiKey}`,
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
      kind: 'subscription',
      mode: provider,
      checkoutUrl: order.checkoutUrl,
      order,
    };
  }

  /**
   * Verifies HMAC webhook signatures for `stripe`, `chip`, or `billplz`.
   * Stripe rejects missing/invalid/stale (> 5 min) signatures with HTTP 400.
   */
  verifyWebhookSignature({ provider, rawBody, headers = {} }) {
    const cleanProvider = String(provider || '').trim().toLowerCase();
    const billingCfg = (this.config && this.config.billing) || {};
    const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8');

    if (cleanProvider === 'stripe') {
      const secret = billingCfg.stripeWebhookSecret;
      if (!secret) {
        const err = new Error('Stripe webhook secret is not configured.');
        err.statusCode = 400;
        throw err;
      }
      const sigHeader = String(headers['stripe-signature'] || '');
      const parts = {};
      for (const seg of sigHeader.split(',')) {
        const [k, v] = seg.split('=');
        if (k && v) parts[k.trim()] = v.trim();
      }
      const tsNum = Number(parts.t);
      if (!parts.t || !parts.v1 || !Number.isFinite(tsNum)) {
        const err = new Error('Invalid Stripe-Signature header.');
        err.statusCode = 400;
        throw err;
      }
      const nowSec = Math.floor(Date.now() / 1000);
      if (Math.abs(nowSec - tsNum) > 300) {
        const err = new Error('Stripe webhook timestamp outside 5-minute tolerance.');
        err.statusCode = 400;
        throw err;
      }
      const expected = crypto
        .createHmac('sha256', secret)
        .update(`${parts.t}.${bodyBuf.toString('utf8')}`)
        .digest('hex');
      if (!timingSafeHexEqual(parts.v1, expected)) {
        const err = new Error('Stripe webhook signature verification failed.');
        err.statusCode = 400;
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
   * Parses verified webhook JSON into a normalized billing event.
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
      const eventId = payload.id || `stripe_${orderId || obj.id || ''}_${Date.now()}`;
      if (payload.type === 'checkout.session.completed') {
        return {
          eventId,
          type: 'order.paid',
          orderId,
          billingCustomerId: obj.customer || null,
          billingSubscriptionId: obj.subscription || null,
        };
      }
      if (payload.type === 'invoice.paid') {
        const lineEnd =
          obj.lines &&
          Array.isArray(obj.lines.data) &&
          obj.lines.data[0] &&
          obj.lines.data[0].period &&
          obj.lines.data[0].period.end
            ? new Date(obj.lines.data[0].period.end * 1000).toISOString()
            : null;
        return {
          eventId,
          type: 'invoice.paid',
          billingCustomerId: obj.customer || null,
          billingSubscriptionId: obj.subscription || null,
          periodEndIso: lineEnd,
        };
      }
      if (payload.type === 'customer.subscription.deleted') {
        return {
          eventId,
          type: 'subscription.deleted',
          billingCustomerId: obj.customer || null,
          billingSubscriptionId: obj.id || null,
        };
      }
      if (payload.type === 'customer.subscription.updated') {
        return {
          eventId,
          type: 'subscription.updated',
          billingCustomerId: obj.customer || null,
          billingSubscriptionId: obj.id || null,
          cancelAtPeriodEnd: Boolean(obj.cancel_at_period_end),
          stripeStatus: String(obj.status || '').toLowerCase(),
          periodEndIso: obj.current_period_end
            ? new Date(obj.current_period_end * 1000).toISOString()
            : null,
        };
      }
      return {
        eventId,
        type: String(payload.type || 'ignored'),
        orderId,
        billingCustomerId: obj.customer || null,
        billingSubscriptionId: obj.subscription || null,
      };
    }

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

  _findUserByStripeIds({ billingCustomerId = null, billingSubscriptionId = null } = {}) {
    for (const u of this.userDirectory.listAll()) {
      if (!u) continue;
      if (
        billingSubscriptionId &&
        (u.stripeSubscriptionId === billingSubscriptionId || u.billingSubscriptionId === billingSubscriptionId)
      ) {
        return u;
      }
      if (
        billingCustomerId &&
        (u.stripeCustomerId === billingCustomerId || u.billingCustomerId === billingCustomerId)
      ) {
        return u;
      }
    }
    return null;
  }

  async handleSubscriptionLifecycleEvent(event) {
    if (event.eventId && this.processedWebhookIds.has(String(event.eventId))) {
      return { duplicate: true, user: null };
    }
    const user = this._findUserByStripeIds(event);
    if (!user) {
      if (event.eventId) {
        this.processedWebhookIds.add(String(event.eventId));
        await this.persist();
      }
      return { duplicate: false, user: null };
    }

    let updated = null;
    if (event.type === 'invoice.paid') {
      const nextExp =
        event.periodEndIso ||
        new Date(Date.now() + (user.subscriptionInterval === 'yearly' ? 365 : 30) * 86400 * 1000).toISOString();
      updated = await this.userDirectory.updateUserQuota(user.sub, {
        subscriptionStatus: 'active',
        subscriptionExpiresAt: nextExp,
      });
    } else if (event.type === 'subscription.deleted') {
      updated = await this.userDirectory.updateUserQuota(user.sub, {
        plan: 'free',
        quotaBytes: null,
        subscriptionStatus: 'expired',
        subscriptionInterval: null,
        subscriptionExpiresAt: null,
        stripeSubscriptionId: null,
      });
    } else if (event.type === 'subscription.updated') {
      const nextStatus =
        event.stripeStatus === 'canceled' || event.stripeStatus === 'unpaid'
          ? 'expired'
          : event.cancelAtPeriodEnd
            ? 'canceling'
            : 'active';
      updated = await this.userDirectory.updateUserQuota(user.sub, {
        subscriptionStatus: nextStatus,
        ...(event.periodEndIso ? { subscriptionExpiresAt: event.periodEndIso } : {}),
        ...(nextStatus === 'expired' ? { plan: 'free', quotaBytes: null } : {}),
      });
    }

    if (event.eventId) {
      this.processedWebhookIds.add(String(event.eventId));
      await this.persist();
    }
    return { duplicate: false, user: updated };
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

    const targetIdentifier = order.userSub || order.userEmail;
    let updatedUser = null;

    if (order.kind === 'payg_topup' || order.planId === 'payg') {
      const creditSen = Math.max(0, Math.round(Number(order.amountSen ?? order.amountCents) || 0));
      if (targetIdentifier && creditSen > 0) {
        const adj = await this.userDirectory.adjustUserWallet(targetIdentifier, creditSen, {
          activatePayg: true,
        });
        updatedUser = adj ? adj.user : null;
        if (updatedUser && billingCustomerId) {
          updatedUser = await this.userDirectory.updateUserQuota(targetIdentifier, {
            stripeCustomerId: billingCustomerId,
          });
        }
      }
      order.status = 'paid';
      order.paidAt = new Date().toISOString();
    } else {
      const durationDays = order.interval === 'yearly' ? 365 : 30;
      const durationMs = durationDays * 24 * 60 * 60 * 1000;
      const existingUser =
        (order.userSub && this.userDirectory.getBySub(order.userSub)) ||
        (order.userEmail && this.userDirectory.getByEmail(order.userEmail)) ||
        null;

      const now = Date.now();
      const currentExpMs =
        existingUser && existingUser.subscriptionExpiresAt
          ? Date.parse(existingUser.subscriptionExpiresAt)
          : NaN;
      const baseMs = Number.isFinite(currentExpMs) && currentExpMs > now ? currentExpMs : now;
      const nextExpiresAt = new Date(baseMs + durationMs).toISOString();

      updatedUser = targetIdentifier
        ? await this.userDirectory.updateUserQuota(targetIdentifier, {
            plan: order.planId,
            quotaBytes: order.quotaBytes,
            subscriptionStatus: 'active',
            subscriptionInterval: order.interval,
            subscriptionExpiresAt: nextExpiresAt,
            ...(billingCustomerId ? { stripeCustomerId: billingCustomerId } : {}),
            ...(billingSubscriptionId ? { stripeSubscriptionId: billingSubscriptionId } : {}),
          })
        : null;

      order.status = 'paid';
      order.paidAt = new Date().toISOString();
      order.subscriptionExpiresAt = nextExpiresAt;
    }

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
    if (!existing.plan || existing.plan === 'free' || existing.plan === 'payg') {
      return {
        plan: existing.plan || 'free',
        subscriptionStatus: existing.plan === 'payg' ? 'active' : 'none',
        subscriptionExpiresAt: null,
      };
    }

    const stripeSubId = existing.stripeSubscriptionId || existing.billingSubscriptionId;
    const stripeKey = this.config && this.config.billing && this.config.billing.stripeSecretKey;
    if (stripeSubId && stripeKey) {
      try {
        const params = new URLSearchParams();
        params.set('cancel_at_period_end', 'true');
        await fetch(`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(stripeSubId)}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${stripeKey}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: params.toString(),
        });
      } catch {
        // Proceed with local canceling state if Stripe network is unreachable
      }
    }

    const updated = await this.userDirectory.updateUserQuota(identifier, {
      subscriptionStatus: 'canceling',
    });
    return updated;
  }
}

module.exports = { BillingService, buildDefaultPlans, PAYG_MIN_TOPUP_SEN, PAYG_TOPUP_PRESETS_SEN };
