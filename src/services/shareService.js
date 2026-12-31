/**
 * PUBLIC EXPIRING SHARE LINK STORE (`data/shares.json`)
 *
 * Manages expiring, passcode-optional share links for single photos or multi-photo selections.
 * Uses Node built-in `crypto.scryptSync` + timing-safe comparison for optional passcodes.
 */

const crypto = require('crypto');
const fsp = require('fs/promises');
const path = require('path');
const { promisify } = require('util');

const scryptAsync = promisify(crypto.scrypt);

const DEFAULT_EXPIRY_HOURS = 168; // 7 days
const MAX_EXPIRY_HOURS = 720; // 30 days
const MAX_SHARES_PER_LINK = 200;
const MAX_ACTIVE_SHARES_PER_USER = 200;

function hashPasscode(passcode, salt) {
  return crypto.scryptSync(String(passcode), salt, 32).toString('hex');
}

async function verifyPasscodeHashAsync(passcode, salt, expectedHex) {
  if (!expectedHex || !salt) return true;
  if (typeof passcode !== 'string' || !passcode || passcode.length > 128) return false;
  try {
    const derived = await scryptAsync(passcode, salt, 32);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function verifyPasscodeHash(passcode, salt, expectedHex) {
  if (!expectedHex || !salt) return true;
  if (typeof passcode !== 'string' || !passcode || passcode.length > 128) return false;
  try {
    const actual = Buffer.from(hashPasscode(passcode, salt), 'hex');
    const expected = Buffer.from(expectedHex, 'hex');
    if (actual.length !== expected.length) return false;
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

class ShareStore {
  constructor(dataDir) {
    this.filePath = path.join(dataDir, 'shares.json');
    this.shares = new Map(); // token -> shareRecord
    this.writePromise = Promise.resolve();
  }

  async init() {
    try {
      await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
      const raw = await fsp.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        const now = Date.now();
        for (const [token, rec] of Object.entries(parsed)) {
          if (!rec || !rec.token || !Array.isArray(rec.hashes)) continue;
          const exp = Date.parse(rec.expiresAt || '');
          if (!Number.isNaN(exp) && exp <= now) continue;
          this.shares.set(token, rec);
        }
      }
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        console.warn('Warning: could not read shares.json:', err.message);
      }
    }
  }

  async _persist() {
    const snapshot = JSON.stringify(Object.fromEntries(this.shares.entries()));
    const tmpFile = `${this.filePath}.${process.pid}.tmp`;
    this.writePromise = this.writePromise
      .catch(() => {})
      .then(async () => {
        await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
        await fsp.writeFile(tmpFile, snapshot, 'utf8');
        await fsp.rename(tmpFile, this.filePath);
      });
    return this.writePromise;
  }

  _pruneExpired() {
    const now = Date.now();
    let pruned = false;
    for (const [token, rec] of this.shares.entries()) {
      const exp = Date.parse(rec.expiresAt || '');
      if (!Number.isNaN(exp) && exp <= now) {
        this.shares.delete(token);
        pruned = true;
      }
    }
    if (pruned) {
      this._persist().catch(() => {});
    }
  }

  async createShare({
    folderName = null,
    ownerSub = null,
    ownerEmail = null,
    ownerName = null,
    title = '',
    hashes = [],
    expiresInHours = null,
    passcode = '',
    allowDownload = true,
    maxViews = null,
    albumId = null,
    nodeId = null,
  }) {
    this._pruneExpired();
    const existingCount = this.listForFolder(folderName).length;
    if (existingCount >= MAX_ACTIVE_SHARES_PER_USER) {
      const err = new Error(`Maximum of ${MAX_ACTIVE_SHARES_PER_USER} active share links reached. Revoke unused links first.`);
      err.statusCode = 400;
      throw err;
    }
    const cleanHashes = [];
    const seen = new Set();
    for (const h of hashes) {
      const norm = String(h || '').trim().toLowerCase();
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      cleanHashes.push(norm);
      if (cleanHashes.length >= MAX_SHARES_PER_LINK) break;
    }
    if (cleanHashes.length === 0) {
      const err = new Error('At least one photo hash is required.');
      err.statusCode = 400;
      throw err;
    }

    const rawExp = expiresInHours;
    const isNeverExpire =
      rawExp === null ||
      rawExp === undefined ||
      rawExp === '' ||
      rawExp === 0 ||
      String(rawExp).trim().toLowerCase() === 'never' ||
      String(rawExp).trim() === '0';
    const hoursRaw = Number(rawExp);
    const safeHours =
      !isNeverExpire && Number.isFinite(hoursRaw) && hoursRaw > 0
        ? Math.min(MAX_EXPIRY_HOURS, Math.max(1, Math.round(hoursRaw)))
        : null;

    const maxViewsNum = Number(maxViews);
    const safeMaxViews =
      Number.isFinite(maxViewsNum) && maxViewsNum > 0
        ? Math.min(100000, Math.round(maxViewsNum))
        : null;

    const rawToken = crypto.randomBytes(18).toString('base64url');
    const cleanNodeId =
      nodeId && nodeId !== 'primary' && /^[a-zA-Z0-9_-]{1,32}$/.test(String(nodeId))
        ? String(nodeId)
        : null;
    const token = cleanNodeId ? `${cleanNodeId}~${rawToken}` : rawToken;

    const now = Date.now();
    const cleanPass = String(passcode || '').trim();
    const passcodeSalt = cleanPass ? crypto.randomBytes(12).toString('hex') : null;
    const passcodeHash = cleanPass ? hashPasscode(cleanPass, passcodeSalt) : null;

    const record = {
      token,
      folderName: folderName || null,
      ownerSub: ownerSub || null,
      ownerEmail: ownerEmail || null,
      ownerName: ownerName || null,
      title: String(title || '').trim().slice(0, 120) || (cleanHashes.length === 1 ? 'Shared Photo' : `${cleanHashes.length} Shared Photos`),
      hashes: cleanHashes,
      allowDownload: allowDownload !== false,
      isReusable: true,
      maxViews: safeMaxViews,
      viewCount: 0,
      lastViewedAt: null,
      albumId: albumId ? String(albumId).trim() : null,
      createdAt: new Date(now).toISOString(),
      expiresAt: safeHours !== null ? new Date(now + safeHours * 3600 * 1000).toISOString() : null,
      expiresInHours: safeHours,
      passcodeSalt,
      passcodeHash,
    };

    this.shares.set(token, record);
    await this._persist();
    return this.formatPublicMeta(record);
  }

  getShare(token) {
    this._pruneExpired();
    const rec = this.shares.get(String(token || '').trim());
    if (!rec) return null;
    const exp = Date.parse(rec.expiresAt || '');
    if (!Number.isNaN(exp) && exp <= Date.now()) {
      this.shares.delete(rec.token);
      this._persist().catch(() => {});
      return null;
    }
    return rec;
  }

  isViewLimitReached(shareRecord) {
    if (!shareRecord || !shareRecord.maxViews) return false;
    return (Number(shareRecord.viewCount) || 0) >= Number(shareRecord.maxViews);
  }

  async incrementView(token) {
    const rec = this.shares.get(String(token || '').trim());
    if (!rec) return null;
    rec.viewCount = (Number(rec.viewCount) || 0) + 1;
    rec.lastViewedAt = new Date().toISOString();
    await this._persist();
    return rec;
  }

  async updateShare(token, folderName, { title, allowDownload, expiresInHours, maxViews, passcode } = {}) {
    const rec = this.shares.get(String(token || '').trim());
    if (!rec) return null;
    if ((rec.folderName || null) !== (folderName || null)) return null;

    if (title !== undefined) {
      const clean = String(title || '').trim().slice(0, 120);
      if (clean) rec.title = clean;
    }
    if (allowDownload !== undefined) {
      rec.allowDownload = Boolean(allowDownload);
    }
    if (expiresInHours !== undefined) {
      if (expiresInHours === null || expiresInHours === 0 || String(expiresInHours).trim() === '0' || String(expiresInHours).trim().toLowerCase() === 'never') {
        rec.expiresInHours = null;
        rec.expiresAt = null;
      } else {
        const h = Number(expiresInHours);
        if (Number.isFinite(h) && h > 0) {
          const safeH = Math.min(MAX_EXPIRY_HOURS, Math.max(1, Math.round(h)));
          rec.expiresInHours = safeH;
          rec.expiresAt = new Date(Date.now() + safeH * 3600 * 1000).toISOString();
        }
      }
    }
    if (maxViews !== undefined) {
      const mv = Number(maxViews);
      rec.maxViews = Number.isFinite(mv) && mv > 0 ? Math.min(100000, Math.round(mv)) : null;
    }
    if (passcode !== undefined) {
      const cleanPass = String(passcode || '').trim();
      if (cleanPass) {
        rec.passcodeSalt = crypto.randomBytes(12).toString('hex');
        rec.passcodeHash = hashPasscode(cleanPass, rec.passcodeSalt);
      } else {
        rec.passcodeSalt = null;
        rec.passcodeHash = null;
      }
    }

    await this._persist();
    return this.formatPublicMeta(rec);
  }

  verifyPasscode(shareRecord, providedPasscode) {
    if (!shareRecord || !shareRecord.passcodeHash) return true;
    return verifyPasscodeHash(
      String(providedPasscode || '').trim(),
      shareRecord.passcodeSalt,
      shareRecord.passcodeHash
    );
  }

  async verifyPasscodeAsync(shareRecord, providedPasscode) {
    if (!shareRecord || !shareRecord.passcodeHash) return true;
    return verifyPasscodeHashAsync(
      String(providedPasscode || '').trim(),
      shareRecord.passcodeSalt,
      shareRecord.passcodeHash
    );
  }

  listForFolder(folderName) {
    this._pruneExpired();
    const target = folderName || null;
    const out = [];
    for (const rec of this.shares.values()) {
      if ((rec.folderName || null) === target) {
        out.push(this.formatPublicMeta(rec));
      }
    }
    out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return out;
  }

  listAll() {
    this._pruneExpired();
    const out = [];
    for (const rec of this.shares.values()) {
      out.push({
        ...this.formatPublicMeta(rec),
        folderName: rec.folderName || '/',
        ownerEmail: rec.ownerEmail || null,
      });
    }
    out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return out;
  }

  async rotateShare(token, folderName) {
    const oldToken = String(token || '').trim();
    const rec = this.shares.get(oldToken);
    if (!rec) return null;
    if ((rec.folderName || null) !== (folderName || null)) {
      return null;
    }
    const rawToken = crypto.randomBytes(18).toString('base64url');
    const sepIdx = oldToken.indexOf('~');
    const nodePrefix = sepIdx > 0 ? oldToken.slice(0, sepIdx) : null;
    const newToken = nodePrefix ? `${nodePrefix}~${rawToken}` : rawToken;
    this.shares.delete(oldToken);
    rec.token = newToken;
    rec.rotatedAt = new Date().toISOString();
    this.shares.set(newToken, rec);
    await this._persist();
    return this.formatPublicMeta(rec);
  }

  async revokeShare(token, folderName) {
    const rec = this.shares.get(String(token || '').trim());
    if (!rec) return false;
    if ((rec.folderName || null) !== (folderName || null)) {
      return false;
    }
    this.shares.delete(rec.token);
    await this._persist();
    return true;
  }

  async adminRevokeShare(token) {
    const rec = this.shares.get(String(token || '').trim());
    if (!rec) return false;
    this.shares.delete(rec.token);
    await this._persist();
    return true;
  }

  formatPublicMeta(rec) {
    return {
      token: rec.token,
      title: rec.title,
      itemCount: rec.hashes.length,
      hashes: rec.hashes,
      hasPasscode: Boolean(rec.passcodeHash),
      allowDownload: rec.allowDownload !== false,
      isReusable: rec.isReusable !== false,
      maxViews: rec.maxViews || null,
      viewCount: Number(rec.viewCount) || 0,
      lastViewedAt: rec.lastViewedAt || null,
      albumId: rec.albumId || null,
      createdAt: rec.createdAt,
      expiresAt: rec.expiresAt ?? null,
      expiresInHours: rec.expiresInHours ?? null,
      ownerName: rec.ownerName || null,
    };
  }
}

module.exports = { ShareStore, DEFAULT_EXPIRY_HOURS, MAX_EXPIRY_HOURS };
