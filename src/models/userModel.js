/**
 * USERS, SESSION TOKENS (JWT), PKCE & NODE ROUTING MODEL
 *
 * Where this belongs: `src/models/userModel.js` (Data / Model Layer).
 * Used by:
 *   - `src/app.js` (`resolveSessionSecret`, `UserDirectory`, `OneTimeExchangeStore`)
 *   - `src/middleware/authMiddleware.js` (`verifyToken`, `resolveConfiguredUserFolder`)
 *   - `src/controllers/authController.js` (`signToken`, `verifyToken`, `isAllowedAppRedirectUri`, `selectNodeForUser`)
 *   - `src/services/contextService.js` (`resolveQuotaBytes`)
 * Where data goes on disk:
 *   - `DATA_DIR/auth-secret.key` (auto-generated HMAC secret for signing session tokens)
 *   - `DATA_DIR/users.json` (persistent JSON map of Google user `sub` -> folder, assigned node, quota)
 */

const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { sanitizeUserFolder, normalizeNodeUrl } = require('../config/env');

function toBase64Url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function fromBase64Url(str) {
  const normalized = String(str || '')
    .replace(/-/g, '+')
    .replace(/_/g, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  return Buffer.from(normalized + '='.repeat(padLen), 'base64');
}

async function resolveSessionSecret(configuredSecret, dataDir) {
  if (configuredSecret && typeof configuredSecret === 'string' && configuredSecret.trim()) {
    return configuredSecret.trim();
  }
  await fsp.mkdir(dataDir, { recursive: true });
  const secretPath = path.join(dataDir, 'auth-secret.key');
  try {
    const existing = (await fsp.readFile(secretPath, 'utf8')).trim();
    if (existing.length >= 32) {
      return existing;
    }
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw err;
    }
  }
  const generated = crypto.randomBytes(32).toString('hex');
  await fsp.writeFile(secretPath, `${generated}\n`, { encoding: 'utf8', mode: 0o600 });
  return generated;
}

function signToken(payload, secret, ttlSeconds = 3600) {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = toBase64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = toBase64Url(
    JSON.stringify({
      ...payload,
      iat: nowSec,
      exp: nowSec + Math.max(1, Number(ttlSeconds) || 3600),
    })
  );
  const signingInput = `${header}.${body}`;
  const sig = toBase64Url(
    crypto.createHmac('sha256', secret).update(signingInput).digest()
  );
  return `${signingInput}.${sig}`;
}

function verifyToken(token, secret) {
  if (!token || typeof token !== 'string' || !secret) return null;
  const parts = token.trim().split('.');
  if (parts.length !== 3) return null;
  const [headerB64, bodyB64, sigB64] = parts;
  if (!headerB64 || !bodyB64 || !sigB64) return null;

  const signingInput = `${headerB64}.${bodyB64}`;
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(signingInput)
    .digest();
  let providedSig;
  try {
    providedSig = fromBase64Url(sigB64);
  } catch {
    return null;
  }
  if (
    providedSig.length !== expectedSig.length ||
    !crypto.timingSafeEqual(providedSig, expectedSig)
  ) {
    return null;
  }

  try {
    const payload = JSON.parse(fromBase64Url(bodyB64).toString('utf8'));
    if (!payload || typeof payload !== 'object') return null;
    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

function verifyPkceCodeChallenge(codeVerifier, expectedChallenge) {
  if (
    typeof codeVerifier !== 'string' ||
    typeof expectedChallenge !== 'string' ||
    codeVerifier.length < 32 ||
    codeVerifier.length > 256
  ) {
    return false;
  }
  const actual = Buffer.from(
    toBase64Url(crypto.createHash('sha256').update(codeVerifier, 'utf8').digest()),
    'utf8'
  );
  const expected = Buffer.from(expectedChallenge.trim(), 'utf8');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function isAllowedAppRedirectUri(rawUri, allowedWebOrigins = null) {
  if (!rawUri || typeof rawUri !== 'string') return false;
  try {
    const u = new URL(rawUri);
    if (u.protocol === 'photohub:' && u.hostname === 'auth') {
      return true;
    }
    const originsList = Array.isArray(allowedWebOrigins)
      ? allowedWebOrigins
      : allowedWebOrigins
        ? [allowedWebOrigins]
        : [];
    if (
      (u.protocol === 'http:' || u.protocol === 'https:') &&
      (u.pathname === '/' || u.pathname === '/auth/callback')
    ) {
      // Allow standard RFC 8252 loopback redirects (`http://localhost:<port>/auth/callback`) so a webpage
      // running locally on a storage node (e.g. http://localhost:4000) can authenticate via the VPS Gateway.
      const hostLower = u.hostname.toLowerCase();
      if (u.protocol === 'http:' && (hostLower === 'localhost' || hostLower === '127.0.0.1')) {
        return true;
      }
      for (const candidate of originsList) {
        if (!candidate) continue;
        try {
          if (u.origin === new URL(candidate).origin) {
            return true;
          }
        } catch {
          // ignore invalid candidate origin
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

function sanitizeGoogleFolderName(email, sub) {
  const localPart = String(email || 'user')
    .split('@')[0]
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/_+/g, '_')
    .slice(0, 24)
    .replace(/^_+|_+$/g, '') || 'user';
  const digest = crypto
    .createHash('sha256')
    .update(String(sub || email))
    .digest('hex')
    .slice(0, 8);
  return sanitizeUserFolder(`google_${localPart}_${digest}`);
}

/**
 * Selects the user's storage server URL using:
 * 1) Explicit USER_NODE_MAP override
 * 2) Gateway itself when STORAGE_NODES is not configured
 * 3) Existing pinned node if still configured in STORAGE_NODES
 * 4) Pre-resolved `preferredNodeId` (from ordered capacity failover)
 * 5) Consistent hashing (when NODE_ALLOCATION_MODE=hash) OR first configured node (`node1`, ordered default)
 */
function selectNodeForUser({
  sub,
  email,
  publicBaseUrl,
  config,
  existingNodeId,
  existingAssignedUrl = null,
  preferredNodeId,
}) {
  const nodes = Array.isArray(config.storageNodes) ? config.storageNodes : [];
  const lowerEmail = String(email || '').trim().toLowerCase();

  if (lowerEmail && config.userNodeMap instanceof Map && config.userNodeMap.has(lowerEmail)) {
    const mappedId = config.userNodeMap.get(lowerEmail);
    const mappedNode = nodes.find((n) => n.id === mappedId);
    if (mappedNode) {
      return { nodeId: mappedNode.id, serverUrl: mappedNode.url };
    }
    if (/^https?:\/\//i.test(mappedId) || /[:./]/.test(mappedId)) {
      const normalizedCustom = normalizeNodeUrl(mappedId, 'http');
      if (normalizedCustom) {
        return { nodeId: 'custom', serverUrl: normalizedCustom };
      }
    }
  }

  if (existingNodeId && nodes.length > 0) {
    const existingNode = nodes.find((n) => n.id === existingNodeId);
    if (existingNode) {
      return { nodeId: existingNode.id, serverUrl: existingNode.url };
    }
  }

  if (
    existingAssignedUrl &&
    /^https?:\/\//i.test(String(existingAssignedUrl).trim()) &&
    existingNodeId &&
    existingNodeId !== 'primary'
  ) {
    return {
      nodeId: existingNodeId,
      serverUrl: String(existingAssignedUrl).trim().replace(/\/+$/, ''),
    };
  }

  if (nodes.length === 0) {
    return { nodeId: 'primary', serverUrl: String(publicBaseUrl || '').replace(/\/+$/, '') };
  }

  if (preferredNodeId) {
    const preferredNode = nodes.find((n) => n.id === preferredNodeId);
    if (preferredNode) {
      return { nodeId: preferredNode.id, serverUrl: preferredNode.url };
    }
  }

  if (config.nodeAllocationMode === 'hash') {
    const key = String(sub || lowerEmail || 'default');
    let bestNode = nodes[0];
    let bestScore = '';
    for (const node of nodes) {
      const score = crypto.createHash('sha256').update(`${key}:${node.id}`).digest('hex');
      if (score > bestScore) {
        bestScore = score;
        bestNode = node;
      }
    }
    return { nodeId: bestNode.id, serverUrl: bestNode.url };
  }

  return { nodeId: nodes[0].id, serverUrl: nodes[0].url };
}

function sameHttpOrigin(urlA, urlB) {
  if (!urlA || !urlB) return false;
  try {
    const a = new URL(String(urlA));
    const b = new URL(String(urlB));
    const pa = a.port || (a.protocol === 'https:' ? '443' : '80');
    const pb = b.port || (b.protocol === 'https:' ? '443' : '80');
    return (
      a.protocol === b.protocol &&
      a.hostname.toLowerCase() === b.hostname.toLowerCase() &&
      pa === pb
    );
  } catch {
    return false;
  }
}

/**
 * Determines whether a resolved `{ nodeId, serverUrl }` points to this same server instance
 * or to a remote storage node (handles `STORAGE_NODES` IDs as well as custom `USER_NODE_MAP` URLs).
 */
function isAssignedNodeLocal({ nodeId, serverUrl, localNodeId = null, publicBaseUrl = '' }) {
  const cleanUrl = String(serverUrl || '').trim().replace(/\/+$/, '');
  const cleanBase = String(publicBaseUrl || '').trim().replace(/\/+$/, '');
  if (!cleanUrl) return true;
  if (cleanBase && sameHttpOrigin(cleanUrl, cleanBase)) return true;
  if (localNodeId && nodeId && nodeId === localNodeId) return true;
  if (!nodeId || nodeId === 'primary') {
    return !cleanBase || sameHttpOrigin(cleanUrl, cleanBase);
  }
  return false;
}

function resolveQuotaBytes({ email, folderName, apiKey }, config) {
  const quotaMap = config.userQuotaMap;
  if (quotaMap instanceof Map && quotaMap.size > 0) {
    const candidates = [email, folderName, apiKey]
      .filter((v) => typeof v === 'string' && v.trim() !== '')
      .map((v) => v.trim().toLowerCase());
    for (const key of candidates) {
      if (quotaMap.has(key)) {
        return Math.max(0, Number(quotaMap.get(key)) || 0);
      }
    }
  }
  return Math.max(0, Number(config.defaultQuotaBytes) || 0);
}

function resolveConfiguredUserFolder(email, config) {
  const lower = String(email || '').trim().toLowerCase();
  if (!lower || !(config.userFolderMap instanceof Map) || !config.userFolderMap.has(lower)) {
    return { matched: false, folderName: null };
  }
  const mapped = config.userFolderMap.get(lower);
  if (mapped === '__ROOT__' || !mapped) {
    return { matched: true, folderName: null };
  }
  return { matched: true, folderName: mapped };
}

class UserDirectory {
  constructor(dataDir) {
    this.filePath = path.join(dataDir, 'users.json');
    this.usersBySub = new Map();
    this.writePromise = Promise.resolve();
  }

  async init() {
    await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const raw = await fsp.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        const VALID_PLANS = new Set(['free', 'plus', 'pro', 'ultra', 'custom']);
        for (const [sub, rec] of Object.entries(parsed)) {
          if (rec && (rec.folderName !== undefined || rec.email)) {
            // Seamlessly migrate legacy users.json entries with default plan/subscription fields
            if (!rec.plan || !VALID_PLANS.has(rec.plan)) {
              rec.plan = 'free';
            }
            if (!rec.subscriptionStatus) {
              rec.subscriptionStatus = rec.plan === 'free' ? 'none' : 'active';
            }
            if (rec.subscriptionInterval === undefined) {
              rec.subscriptionInterval = null;
            }
            if (rec.subscriptionExpiresAt === undefined) {
              rec.subscriptionExpiresAt = null;
            }
            this.usersBySub.set(sub, rec);
          }
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.warn('Warning: could not read users.json, starting fresh:', err.message);
      }
    }
  }

  getBySub(sub) {
    return this.usersBySub.get(String(sub || '')) || null;
  }

  getByEmail(email) {
    const clean = String(email || '').trim().toLowerCase();
    if (!clean) return null;
    for (const rec of this.usersBySub.values()) {
      if (rec && String(rec.email || '').trim().toLowerCase() === clean) {
        return rec;
      }
    }
    return null;
  }

  listAll() {
    return Array.from(this.usersBySub.values());
  }

  async deleteUser(subOrEmail) {
    const key = String(subOrEmail || '').trim();
    const record = this.getBySub(key) || this.getByEmail(key);
    if (!record) return false;
    this.usersBySub.delete(record.sub);
    await this.persist();
    return true;
  }

  async setQuotaOverride(subOrEmail, quotaBytes) {
    const key = String(subOrEmail || '').trim();
    const record = this.getBySub(key) || this.getByEmail(key);
    if (!record) return null;
    if (quotaBytes === null || quotaBytes === undefined) {
      delete record.quotaBytesOverride;
      record.quotaBytes = null;
    } else {
      const cleanBytes = Math.max(0, Number(quotaBytes) || 0);
      record.quotaBytesOverride = cleanBytes;
      record.quotaBytes = cleanBytes;
    }
    this.usersBySub.set(record.sub, record);
    await this.persist();
    return record;
  }

  async updateUserQuota(identifier, patch = {}) {
    return this.updateUserPlan(identifier, patch);
  }

  async updateUserPlan(
    userIdOrEmail,
    {
      plan,
      quotaBytes,
      unlimited,
      resetToDefault,
      subscriptionStatus,
      subscriptionInterval,
      subscriptionExpiresAt,
      walletBalanceSen,
      paygLastBilledDate,
      billingCustomerId,
      billingSubscriptionId,
      stripeCustomerId,
      stripeSubscriptionId,
    } = {}
  ) {
    const key = String(userIdOrEmail || '').trim();
    const record = this.getBySub(key) || this.getByEmail(key);
    if (!record) return null;

    const VALID_PLANS = new Set(['free', 'plus', 'pro', 'ultra', 'payg', 'custom']);
    const VALID_STATUSES = new Set(['none', 'active', 'canceling', 'expired']);

    if (resetToDefault === true) {
      record.plan = 'free';
      delete record.quotaBytesOverride;
      record.quotaBytes = null;
      record.subscriptionStatus = 'none';
      record.subscriptionInterval = null;
      record.subscriptionExpiresAt = null;
    } else {
      if (plan !== undefined) {
        const cleanPlan = String(plan || 'free').trim().toLowerCase();
        if (!VALID_PLANS.has(cleanPlan)) {
          const err = new Error('Invalid plan. Must be one of: free, plus, pro, ultra, payg, custom.');
          err.statusCode = 400;
          throw err;
        }
        record.plan = cleanPlan;
        if (cleanPlan === 'payg' && quotaBytes === undefined && unlimited !== true) {
          // PAYG computes dynamic quota from walletBalanceSen; clear any fixed override
          delete record.quotaBytesOverride;
          record.quotaBytes = null;
        }
      } else if (!record.plan) {
        record.plan = 'free';
      }

      if (unlimited === true) {
        record.quotaBytesOverride = 0;
        record.quotaBytes = 0;
      } else if (quotaBytes !== undefined) {
        if (quotaBytes === null) {
          delete record.quotaBytesOverride;
          record.quotaBytes = null;
        } else {
          const cleanBytes = Math.max(0, Math.floor(Number(quotaBytes) || 0));
          record.quotaBytesOverride = cleanBytes;
          record.quotaBytes = cleanBytes;
        }
      }

      if (subscriptionStatus !== undefined) {
        const cleanStatus = String(subscriptionStatus || 'none').trim().toLowerCase();
        if (!VALID_STATUSES.has(cleanStatus)) {
          const err = new Error('Invalid subscriptionStatus.');
          err.statusCode = 400;
          throw err;
        }
        record.subscriptionStatus = cleanStatus;
      } else if (!record.subscriptionStatus) {
        record.subscriptionStatus = record.plan === 'free' ? 'none' : 'active';
      }

      if (subscriptionInterval !== undefined) {
        if (subscriptionInterval === null || subscriptionInterval === '') {
          record.subscriptionInterval = null;
        } else {
          const cleanInt = String(subscriptionInterval).trim().toLowerCase();
          record.subscriptionInterval = cleanInt === 'yearly' ? 'yearly' : 'monthly';
        }
      }

      if (subscriptionExpiresAt !== undefined) {
        if (subscriptionExpiresAt === null || subscriptionExpiresAt === '') {
          record.subscriptionExpiresAt = null;
        } else {
          const parsed = new Date(subscriptionExpiresAt);
          if (Number.isNaN(parsed.getTime())) {
            const err = new Error('Invalid "subscriptionExpiresAt" ISO-8601 timestamp.');
            err.statusCode = 400;
            throw err;
          }
          record.subscriptionExpiresAt = parsed.toISOString();
        }
      } else if (record.subscriptionExpiresAt === undefined) {
        record.subscriptionExpiresAt = null;
      }

      if (walletBalanceSen !== undefined) {
        record.walletBalanceSen = Math.max(0, Math.round(Number(walletBalanceSen) || 0));
      } else if (record.walletBalanceSen === undefined) {
        record.walletBalanceSen = 0;
      }

      if (paygLastBilledDate !== undefined) {
        record.paygLastBilledDate = paygLastBilledDate ? String(paygLastBilledDate).slice(0, 10) : null;
      } else if (record.paygLastBilledDate === undefined) {
        record.paygLastBilledDate = null;
      }

      const nextCust = stripeCustomerId !== undefined ? stripeCustomerId : billingCustomerId;
      if (nextCust !== undefined) {
        const val = nextCust ? String(nextCust) : null;
        record.billingCustomerId = val;
        record.stripeCustomerId = val;
      }
      const nextSub = stripeSubscriptionId !== undefined ? stripeSubscriptionId : billingSubscriptionId;
      if (nextSub !== undefined) {
        const val = nextSub ? String(nextSub) : null;
        record.billingSubscriptionId = val;
        record.stripeSubscriptionId = val;
      }
    }

    this.usersBySub.set(record.sub, record);
    await this.persist();
    return record;
  }

  async adjustUserWallet(identifier, deltaSen, meta = {}) {
    const key = String(identifier || '').trim();
    const record = this.getBySub(key) || this.getByEmail(key);
    if (!record) return null;

    const current = Math.max(0, Math.round(Number(record.walletBalanceSen) || 0));
    const delta = Math.round(Number(deltaSen) || 0);
    const nextBalance = Math.max(0, current + delta);
    record.walletBalanceSen = nextBalance;

    if (meta.paygLastBilledDate !== undefined) {
      record.paygLastBilledDate = meta.paygLastBilledDate
        ? String(meta.paygLastBilledDate).slice(0, 10)
        : null;
    }
    if (meta.activatePayg && nextBalance > 0) {
      record.plan = 'payg';
      delete record.quotaBytesOverride;
      record.quotaBytes = null;
      record.subscriptionStatus = 'active';
      record.subscriptionInterval = null;
      record.subscriptionExpiresAt = null;
    }

    this.usersBySub.set(record.sub, record);
    await this.persist();
    return {
      user: record,
      previousBalanceSen: current,
      walletBalanceSen: nextBalance,
      actualDeltaSen: nextBalance - current,
    };
  }

  async updateAssignedNode(subOrEmail, { nodeId, assignedUrl }) {
    const key = String(subOrEmail || '').trim();
    const record = this.getBySub(key) || this.getByEmail(key);
    if (!record) return null;
    const nextNodeId = nodeId || record.nodeId || 'primary';
    const nextUrl = assignedUrl ? String(assignedUrl).replace(/\/+$/, '') : record.assignedUrl || '';
    if (record.nodeId === nextNodeId && record.assignedUrl === nextUrl) {
      return record;
    }
    record.nodeId = nextNodeId;
    record.assignedUrl = nextUrl;
    this.usersBySub.set(record.sub, record);
    await this.persist();
    return record;
  }

  async upsertGoogleUser({ sub, email, name, picture, publicBaseUrl, config, preferredNodeId = null }) {
    const cleanSub = String(sub || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    const existing = this.usersBySub.get(cleanSub);

    const configured = resolveConfiguredUserFolder(cleanEmail, config);
    const folderName = configured.matched
      ? configured.folderName
      : (existing && existing.folderName !== undefined
          ? existing.folderName
          : sanitizeGoogleFolderName(cleanEmail, cleanSub));
    const { nodeId, serverUrl } = selectNodeForUser({
      sub: cleanSub,
      email: cleanEmail,
      publicBaseUrl,
      config,
      existingNodeId: existing ? existing.nodeId : null,
      preferredNodeId,
    });
    const quotaBytes =
      existing && existing.quotaBytesOverride !== undefined
        ? Math.max(0, Number(existing.quotaBytesOverride) || 0)
        : resolveQuotaBytes({ email: cleanEmail, folderName }, config);

    const isEmailAdmin = Boolean(
      config && config.adminEmails instanceof Set && cleanEmail && config.adminEmails.has(cleanEmail)
    );
    const record = {
      sub: cleanSub,
      email: cleanEmail,
      name: String(name || cleanEmail.split('@')[0] || 'User').trim(),
      picture: picture ? String(picture) : null,
      isAdmin: Boolean((existing && existing.isAdmin === true) || isEmailAdmin),
      folderName,
      nodeId,
      assignedUrl: serverUrl,
      plan: (existing && existing.plan) || 'free',
      subscriptionExpiresAt:
        existing && existing.subscriptionExpiresAt !== undefined
          ? existing.subscriptionExpiresAt
          : null,
      quotaBytes,
      ...(existing && existing.quotaBytesOverride !== undefined
        ? { quotaBytesOverride: existing.quotaBytesOverride }
        : {}),
      createdAt: (existing && existing.createdAt) || new Date().toISOString(),
      lastLoginAt: new Date().toISOString(),
    };
    this.usersBySub.set(cleanSub, record);
    await this.persist();
    return record;
  }

  async persist() {
    this.writePromise = this.writePromise.then(async () => {
      const obj = Object.fromEntries(this.usersBySub.entries());
      const tmp = `${this.filePath}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(obj, null, 2), 'utf8');
      await fsp.rename(tmp, this.filePath);
    });
    return this.writePromise;
  }
}

class OneTimeExchangeStore {
  constructor(ttlMs = 120_000) {
    this.ttlMs = ttlMs;
    this.codes = new Map();
  }

  issue({ codeChallenge, sessionPayload }) {
    const now = Date.now();
    for (const [k, entry] of this.codes.entries()) {
      if (entry.expiresAt <= now) {
        this.codes.delete(k);
      }
    }
    const code = crypto.randomBytes(24).toString('hex');
    this.codes.set(code, {
      codeChallenge: String(codeChallenge || '').trim(),
      sessionPayload,
      expiresAt: now + this.ttlMs,
    });
    return code;
  }

  consume({ code, codeVerifier }) {
    const cleanCode = String(code || '').trim();
    const entry = this.codes.get(cleanCode);
    this.codes.delete(cleanCode);
    if (!entry || entry.expiresAt <= Date.now()) {
      return null;
    }
    if (!verifyPkceCodeChallenge(codeVerifier, entry.codeChallenge)) {
      return null;
    }
    return entry.sessionPayload;
  }
}

module.exports = {
  resolveSessionSecret,
  signToken,
  verifyToken,
  verifyPkceCodeChallenge,
  isAllowedAppRedirectUri,
  sanitizeGoogleFolderName,
  selectNodeForUser,
  sameHttpOrigin,
  isAssignedNodeLocal,
  resolveQuotaBytes,
  resolveConfiguredUserFolder,
  UserDirectory,
  OneTimeExchangeStore,
};
