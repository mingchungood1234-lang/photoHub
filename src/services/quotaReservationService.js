/**
 * IN-FLIGHT QUOTA RESERVATION LEDGER (`reservedBytes`)
 *
 * Prevents parallel/concurrent uploads (direct streaming, multipart, chunked 4K videos,
 * and S3 presigned PUTs) from racing past a user's storage quota.
 * Reservations are keyed by tenant scope (`folderName || '__ROOT__'`) and `reservationId`
 * (e.g. chunk `uploadId` or S3 `objectKey`) so retries/resumes never double-count.
 */

const DEFAULT_RESERVATION_TTL_MS = 20 * 60 * 1000; // 20 minutes

class QuotaReservationService {
  constructor({ defaultTtlMs = DEFAULT_RESERVATION_TTL_MS } = {}) {
    this.defaultTtlMs = Math.max(1000, Number(defaultTtlMs) || DEFAULT_RESERVATION_TTL_MS);
    // Map<scopeKey, Map<reservationId, { bytes: number, expiresAt: number }>>
    this.byScope = new Map();
  }

  _normalizeScope(scopeKey) {
    const clean = String(scopeKey || '').trim();
    return clean || '__ROOT__';
  }

  _pruneExpiredScope(scope, now = Date.now()) {
    const map = this.byScope.get(scope);
    if (!map) return null;
    for (const [id, entry] of map.entries()) {
      if (!entry || entry.expiresAt <= now) {
        map.delete(id);
      }
    }
    if (map.size === 0) {
      this.byScope.delete(scope);
      return null;
    }
    return map;
  }

  getReservedBytes(scopeKey, { excludeReservationId = null } = {}) {
    const scope = this._normalizeScope(scopeKey);
    const map = this._pruneExpiredScope(scope);
    if (!map) return 0;
    let total = 0;
    const exclude = excludeReservationId ? String(excludeReservationId) : null;
    for (const [id, entry] of map.entries()) {
      if (exclude && id === exclude) continue;
      total += Math.max(0, Number(entry.bytes) || 0);
    }
    return total;
  }

  /**
   * Atomically checks `usedBytes + currentReservedBytes(scopeKey) + bytes <= quotaBytes`
   * and records a reservation. Throws HTTP 507 with quota/plan details if exceeded.
   * Re-reserving the same `reservationId` updates it in place (safe for chunked resume).
   */
  reserve({
    scopeKey,
    reservationId,
    bytes,
    ttlMs = null,
    usedBytes = 0,
    quotaBytes = 0,
  }) {
    const scope = this._normalizeScope(scopeKey);
    const resId = String(reservationId || '').trim();
    const requestedBytes = Math.max(0, Math.floor(Number(bytes) || 0));
    const limit = Math.max(0, Number(quotaBytes) || 0);
    const used = Math.max(0, Number(usedBytes) || 0);
    const now = Date.now();
    const effectiveTtl = Math.max(1000, Number(ttlMs) || this.defaultTtlMs);

    const existingOtherReserved = this.getReservedBytes(scope, {
      excludeReservationId: resId || null,
    });

    if (limit > 0 && used + existingOtherReserved + requestedBytes > limit) {
      const remainingBytes = Math.max(0, limit - used - existingOtherReserved);
      const err = new Error('Storage quota exceeded. Free up space or upgrade your storage plan.');
      err.statusCode = 507;
      err.upgradeRequired = true;
      err.storage = {
        usedBytes: used,
        reservedBytes: existingOtherReserved,
        quotaBytes: limit,
        remainingBytes,
        upgradeRequired: true,
      };
      throw err;
    }

    if (resId && requestedBytes > 0) {
      let map = this.byScope.get(scope);
      if (!map) {
        map = new Map();
        this.byScope.set(scope, map);
      }
      map.set(resId, {
        bytes: requestedBytes,
        expiresAt: now + effectiveTtl,
      });
    }

    return {
      scopeKey: scope,
      reservationId: resId,
      bytes: requestedBytes,
      release: () => this.release(scope, resId),
    };
  }

  release(scopeKey, reservationId) {
    if (!reservationId) return false;
    const scope = this._normalizeScope(scopeKey);
    const map = this.byScope.get(scope);
    if (!map) return false;
    const deleted = map.delete(String(reservationId));
    if (map.size === 0) {
      this.byScope.delete(scope);
    }
    return deleted;
  }

  releaseAllForScope(scopeKey) {
    const scope = this._normalizeScope(scopeKey);
    this.byScope.delete(scope);
  }
}

module.exports = { QuotaReservationService };
