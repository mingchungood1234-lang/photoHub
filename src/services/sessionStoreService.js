/**
 * REVOCABLE DEVICE SESSION & ROTATING REFRESH TOKEN STORE (`data/sessions.json`)
 *
 * Where this belongs: `src/services/sessionStoreService.js`.
 * Used by: `authController.js` (login, refresh, list/revoke devices, logout),
 *          `authMiddleware.js` (instant revocation check + HttpOnly cookie fallback),
 *          and `accountController.js` (account deletion revokes all sessions).
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

const SESSION_COOKIE_NAME = 'photohub_session';
const REFRESH_COOKIE_NAME = 'photohub_refresh';
const DEFAULT_REFRESH_TTL_SECONDS = 60 * 60 * 24 * 60; // 60 days

function sha256Hex(raw) {
  return crypto.createHash('sha256').update(String(raw || '')).digest('hex');
}

function parseCookieHeader(cookieHeader) {
  const out = {};
  const raw = String(cookieHeader || '');
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function isHttpsRequest(req) {
  if (!req) return false;
  if (req.secure) return true;
  const proto = String(req.headers && req.headers['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return proto === 'https';
}

function formatCookie(name, value, { httpOnly = true, secure = false, sameSite = 'Lax', path: cookiePath = '/', maxAge } = {}) {
  const parts = [`${name}=${encodeURIComponent(String(value || ''))}`];
  parts.push(`Path=${cookiePath}`);
  if (httpOnly) parts.push('HttpOnly');
  if (sameSite) parts.push(`SameSite=${sameSite}`);
  if (secure) parts.push('Secure');
  if (typeof maxAge === 'number') parts.push(`Max-Age=${Math.max(0, Math.floor(maxAge))}`);
  return parts.join('; ');
}

function buildSessionCookieHeaders({ token, refreshToken = null, secure = false, accessMaxAge = 3600 * 24 * 30, refreshMaxAge = DEFAULT_REFRESH_TTL_SECONDS }) {
  const cookies = [];
  if (token) {
    cookies.push(
      formatCookie(SESSION_COOKIE_NAME, token, {
        httpOnly: true,
        secure,
        sameSite: 'Lax',
        path: '/',
        maxAge: accessMaxAge,
      })
    );
  }
  if (refreshToken) {
    cookies.push(
      formatCookie(REFRESH_COOKIE_NAME, refreshToken, {
        httpOnly: true,
        secure,
        sameSite: 'Lax',
        path: '/api/auth',
        maxAge: refreshMaxAge,
      })
    );
  }
  return cookies;
}

function buildClearSessionCookieHeaders({ secure = false } = {}) {
  return [
    formatCookie(SESSION_COOKIE_NAME, '', { httpOnly: true, secure, sameSite: 'Lax', path: '/', maxAge: 0 }),
    formatCookie(REFRESH_COOKIE_NAME, '', { httpOnly: true, secure, sameSite: 'Lax', path: '/api/auth', maxAge: 0 }),
  ];
}

function inferDeviceName(userAgent = '') {
  const ua = String(userAgent || '');
  if (!ua) return 'PhotoHub Client';
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Android/i.test(ua)) return 'Android Device';
  if (/Mac OS X|Macintosh/i.test(ua)) return 'macOS Browser';
  if (/Windows/i.test(ua)) return 'Windows Browser';
  if (/Linux/i.test(ua)) return 'Linux Browser';
  return ua.slice(0, 48);
}

class SessionStore {
  constructor(dataDir) {
    this.filePath = path.join(dataDir, 'sessions.json');
    this.sessions = new Map(); // sid -> sessionRecord
    this.writePromise = Promise.resolve();
  }

  async init() {
    await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const raw = await fsp.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        for (const [sid, rec] of Object.entries(parsed)) {
          if (rec && rec.sid) {
            this.sessions.set(sid, rec);
          }
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.warn('Warning: could not read sessions.json, starting fresh:', err.message);
      }
    }
  }

  _ownerMatches(rec, owner = {}) {
    if (!rec) return false;
    if (owner.sub && rec.sub && String(rec.sub) === String(owner.sub)) return true;
    if (
      owner.email &&
      rec.email &&
      String(rec.email).trim().toLowerCase() === String(owner.email).trim().toLowerCase()
    ) {
      return true;
    }
    if (owner.folderName && rec.folderName && String(rec.folderName) === String(owner.folderName)) {
      return true;
    }
    return false;
  }

  async createSession({
    sub = null,
    email = null,
    name = null,
    folderName = null,
    nodeId = 'primary',
    deviceName = null,
    userAgent = '',
    ip = '',
    ttlSeconds = DEFAULT_REFRESH_TTL_SECONDS,
  }) {
    const sid = `sid_${crypto.randomBytes(12).toString('hex')}`;
    const refreshToken = `phrt_${crypto.randomBytes(32).toString('base64url')}`;
    const now = Date.now();
    const record = {
      sid,
      sub: sub || null,
      email: email ? String(email).trim().toLowerCase() : null,
      name: name || null,
      folderName: folderName || null,
      nodeId: nodeId || 'primary',
      deviceName: (deviceName && String(deviceName).trim().slice(0, 80)) || inferDeviceName(userAgent),
      userAgent: String(userAgent || '').slice(0, 180),
      ip: String(ip || '').slice(0, 64),
      refreshTokenHash: sha256Hex(refreshToken),
      createdAt: new Date(now).toISOString(),
      lastSeenAt: new Date(now).toISOString(),
      expiresAt: new Date(now + Math.max(60, ttlSeconds) * 1000).toISOString(),
      revokedAt: null,
    };
    this.sessions.set(sid, record);
    await this.persist();
    return { sid, refreshToken, record };
  }

  isRevoked(sid) {
    if (!sid) return false;
    const rec = this.sessions.get(String(sid));
    if (!rec) return false;
    if (rec.revokedAt) return true;
    if (rec.expiresAt && Date.parse(rec.expiresAt) < Date.now()) return true;
    return false;
  }

  touch(sid) {
    if (!sid) return;
    const rec = this.sessions.get(String(sid));
    if (!rec || rec.revokedAt) return;
    const now = Date.now();
    const prev = rec.lastSeenAt ? Date.parse(rec.lastSeenAt) : 0;
    if (now - prev > 5 * 60 * 1000) {
      rec.lastSeenAt = new Date(now).toISOString();
      this.persist().catch(() => {});
    }
  }

  async rotateRefreshToken(rawRefreshToken, { ip = '', userAgent = '' } = {}) {
    const clean = String(rawRefreshToken || '').trim();
    if (!clean) return null;
    const hash = sha256Hex(clean);
    let matched = null;
    for (const rec of this.sessions.values()) {
      if (rec && rec.refreshTokenHash === hash) {
        matched = rec;
        break;
      }
    }
    if (!matched) return null;
    if (matched.revokedAt) return null;
    if (matched.expiresAt && Date.parse(matched.expiresAt) < Date.now()) {
      return null;
    }

    const nextRefreshToken = `phrt_${crypto.randomBytes(32).toString('base64url')}`;
    const now = Date.now();
    matched.refreshTokenHash = sha256Hex(nextRefreshToken);
    matched.lastSeenAt = new Date(now).toISOString();
    matched.expiresAt = new Date(now + DEFAULT_REFRESH_TTL_SECONDS * 1000).toISOString();
    if (ip) matched.ip = String(ip).slice(0, 64);
    if (userAgent) matched.userAgent = String(userAgent).slice(0, 180);
    this.sessions.set(matched.sid, matched);
    await this.persist();
    return { session: matched, refreshToken: nextRefreshToken };
  }

  listActiveForUser(owner, currentSid = null) {
    const now = Date.now();
    const out = [];
    for (const rec of this.sessions.values()) {
      if (!rec || rec.revokedAt) continue;
      if (rec.expiresAt && Date.parse(rec.expiresAt) < now) continue;
      if (!this._ownerMatches(rec, owner)) continue;
      out.push({
        sid: rec.sid,
        deviceName: rec.deviceName,
        ip: rec.ip || null,
        createdAt: rec.createdAt,
        lastSeenAt: rec.lastSeenAt,
        expiresAt: rec.expiresAt,
        current: Boolean(currentSid && rec.sid === currentSid),
      });
    }
    out.sort((a, b) => Date.parse(b.lastSeenAt || 0) - Date.parse(a.lastSeenAt || 0));
    return out;
  }

  async revokeSession(sid, owner = null) {
    const rec = this.sessions.get(String(sid || ''));
    if (!rec) return false;
    if (owner && !this._ownerMatches(rec, owner)) return false;
    rec.revokedAt = new Date().toISOString();
    rec.refreshTokenHash = null;
    this.sessions.set(rec.sid, rec);
    await this.persist();
    return true;
  }

  async revokeAllForUser(owner) {
    let count = 0;
    const nowIso = new Date().toISOString();
    for (const rec of this.sessions.values()) {
      if (!rec || rec.revokedAt) continue;
      if (!this._ownerMatches(rec, owner)) continue;
      rec.revokedAt = nowIso;
      rec.refreshTokenHash = null;
      count += 1;
    }
    if (count > 0) {
      await this.persist();
    }
    return count;
  }

  async persist() {
    const obj = Object.fromEntries(this.sessions.entries());
    const tmpFile = `${this.filePath}.${process.pid}.tmp`;
    this.writePromise = this.writePromise
      .catch(() => {})
      .then(async () => {
        await fsp.writeFile(tmpFile, JSON.stringify(obj), 'utf8');
        await fsp.rename(tmpFile, this.filePath);
      });
    return this.writePromise;
  }
}

module.exports = {
  SessionStore,
  SESSION_COOKIE_NAME,
  REFRESH_COOKIE_NAME,
  parseCookieHeader,
  isHttpsRequest,
  buildSessionCookieHeaders,
  buildClearSessionCookieHeaders,
};
