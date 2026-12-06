/**
 * PENDING S3 PRESIGNED UPLOAD TRACKER (`DATA_DIR/pending-s3-uploads.json`)
 *
 * Tracks every issued S3 presigned `PUT` URL `{ objectKey, folderName, expectedHash, expectedSize, createdAt, expiresAt }`
 * so:
 *   1. `confirmUpload` can enforce exact expected byte size and clean up on rejection.
 *   2. `storageHygieneService` can safely sweep abandoned/unconfirmed S3 objects older than
 *      `S3_ORPHAN_MAX_AGE_MINUTES` without ever touching confirmed records in `HashIndex`.
 */

const fsp = require('fs/promises');
const path = require('path');

class PendingS3UploadStore {
  constructor(dataDir) {
    this.filePath = path.join(dataDir, 'pending-s3-uploads.json');
    this.entries = new Map(); // objectKey -> entry
    this.writePromise = Promise.resolve();
  }

  async init() {
    await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const raw = await fsp.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        for (const [key, val] of Object.entries(parsed)) {
          if (val && val.objectKey) {
            this.entries.set(key, val);
          }
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.warn('Warning: could not read pending-s3-uploads.json, starting fresh:', err.message);
      }
    }
  }

  async persist() {
    const snapshot = Object.fromEntries(this.entries.entries());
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

  async record({
    objectKey,
    folderName = null,
    expectedHash = '',
    expectedSize = 0,
    expiresInSeconds = 900,
    isFavorite = false,
    photoDate = '',
    photoCreatedAt = '',
    gpsLat = null,
    gpsLng = null,
    locationLabel = null,
    uploadId = null,
    fileName = '',
    mimeType = '',
    partSizeBytes = 0,
    totalParts = 0,
    userSub = null,
  }) {
    const cleanKey = String(objectKey || '').trim();
    if (!cleanKey) return null;
    const now = Date.now();
    const ttlMs = Math.max(60, Number(expiresInSeconds) || 900) * 1000;
    const entry = {
      objectKey: cleanKey,
      folderName: folderName || null,
      userSub: userSub ? String(userSub).trim() : null,
      uploadId: uploadId ? String(uploadId).trim() : null,
      fileName: fileName ? String(fileName).trim() : '',
      mimeType: mimeType ? String(mimeType).trim() : '',
      partSizeBytes: Math.max(0, Math.floor(Number(partSizeBytes) || 0)),
      totalParts: Math.max(0, Math.floor(Number(totalParts) || 0)),
      expectedHash: String(expectedHash || '').trim().toLowerCase(),
      expectedSize: Math.max(0, Math.floor(Number(expectedSize) || 0)),
      isFavorite: Boolean(isFavorite),
      photoDate: photoDate ? String(photoDate).trim() : '',
      photoCreatedAt: photoCreatedAt ? String(photoCreatedAt).trim() : '',
      gpsLat: gpsLat !== undefined && gpsLat !== null && gpsLat !== '' ? gpsLat : null,
      gpsLng: gpsLng !== undefined && gpsLng !== null && gpsLng !== '' ? gpsLng : null,
      locationLabel: locationLabel ? String(locationLabel).trim() : null,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlMs).toISOString(),
    };
    this.entries.set(cleanKey, entry);
    await this.persist();
    return entry;
  }

  get(objectKey) {
    return this.entries.get(String(objectKey || '').trim()) || null;
  }

  getByUploadId(uploadId) {
    const cleanId = String(uploadId || '').trim();
    if (!cleanId) return null;
    for (const entry of this.entries.values()) {
      if (entry && entry.uploadId === cleanId) {
        return entry;
      }
    }
    return null;
  }

  async remove(objectKey) {
    const cleanKey = String(objectKey || '').trim();
    if (!this.entries.has(cleanKey)) return false;
    this.entries.delete(cleanKey);
    await this.persist();
    return true;
  }

  async removeMany(objectKeys) {
    let changed = false;
    for (const k of objectKeys || []) {
      if (this.entries.delete(String(k || '').trim())) {
        changed = true;
      }
    }
    if (changed) {
      await this.persist();
    }
    return changed;
  }

  listExpired(orphanGraceMs = 60 * 60 * 1000, nowMs = Date.now()) {
    const grace = Math.max(0, Number(orphanGraceMs) || 0);
    const expired = [];
    for (const entry of this.entries.values()) {
      const expMs = Date.parse(entry.expiresAt || '') || Date.parse(entry.createdAt || '') || 0;
      if (expMs > 0 && expMs + grace <= nowMs) {
        expired.push(entry);
      }
    }
    return expired;
  }

  size() {
    return this.entries.size;
  }
}

module.exports = { PendingS3UploadStore };
