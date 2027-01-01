/**
 * SQLITE WAL PERSISTENCE ENGINE (`node:sqlite` built-in, zero native npm deps)
 *
 * Where this belongs: `src/services/sqliteStoreService.js`.
 * Used by: `src/models/hashIndexModel.js` (per-user photo index) and `/api/ready`.
 *
 * Why SQLite WAL:
 *   - Crash-safe ACID transactions (`BEGIN IMMEDIATE ... COMMIT`) instead of full JSON rewrites.
 *   - Built directly into Node.js 22.13+ / 24 (`node:sqlite`), requiring zero C++ compilation
 *     on Windows, macOS, Debian, or Alpine Docker images.
 *   - Automatic one-time migration from legacy `hash-index*.json` files without deleting them.
 */

const path = require('path');

let sqliteModule = null;
let sqliteChecked = false;

function getSqliteModule() {
  if (sqliteChecked) return sqliteModule;
  sqliteChecked = true;
  try {
    // eslint-disable-next-line global-require
    const mod = require('node:sqlite');
    if (mod && typeof mod.DatabaseSync === 'function') {
      sqliteModule = mod;
    }
  } catch {
    sqliteModule = null;
  }
  return sqliteModule;
}

function isSqliteSupported() {
  return Boolean(getSqliteModule());
}

function resolveSqlitePath(jsonFilePath) {
  const raw = String(jsonFilePath || '');
  if (!raw) return '';
  if (raw.toLowerCase().endsWith('.json')) {
    return `${raw.slice(0, -5)}.sqlite`;
  }
  return `${raw}.sqlite`;
}

class SqliteHashStore {
  constructor(dbPath) {
    const mod = getSqliteModule();
    if (!mod) {
      throw new Error('node:sqlite is not available in this Node.js runtime');
    }
    this.dbPath = dbPath;
    this.db = new mod.DatabaseSync(dbPath);
    this.closed = false;
    this._knownKeys = new Set();

    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA temp_store = MEMORY;
      CREATE TABLE IF NOT EXISTS hash_records (
        hash TEXT PRIMARY KEY NOT NULL,
        photo_date TEXT,
        is_favorite INTEGER NOT NULL DEFAULT 0,
        deleted_at TEXT,
        keep_original INTEGER NOT NULL DEFAULT 0,
        gps_lat REAL,
        gps_lng REAL,
        storage_backend TEXT NOT NULL DEFAULT 's3',
        storage_state TEXT NOT NULL DEFAULT 'synced',
        node_path TEXT,
        updated_at TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_hash_records_date ON hash_records (photo_date);
      CREATE INDEX IF NOT EXISTS idx_hash_records_deleted ON hash_records (deleted_at);
      CREATE INDEX IF NOT EXISTS idx_hash_records_fav ON hash_records (is_favorite);
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
      );
    `);

    // Safe idempotent migration for existing databases created before hybrid storage / SSD buffer
    const cols = this.db.prepare('PRAGMA table_info(hash_records)').all();
    const colNames = new Set(cols.map((c) => c && c.name));
    if (!colNames.has('storage_backend')) {
      this.db.exec(`ALTER TABLE hash_records ADD COLUMN storage_backend TEXT NOT NULL DEFAULT 's3'`);
    }
    if (!colNames.has('storage_state')) {
      this.db.exec(`ALTER TABLE hash_records ADD COLUMN storage_state TEXT NOT NULL DEFAULT 'synced'`);
    }
    if (!colNames.has('node_path')) {
      this.db.exec(`ALTER TABLE hash_records ADD COLUMN node_path TEXT`);
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_hash_records_backend ON hash_records (storage_backend)');
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_hash_records_state ON hash_records (storage_state)');

    this._stmtUpsert = this.db.prepare(`
      INSERT INTO hash_records (
        hash, photo_date, is_favorite, deleted_at, keep_original, gps_lat, gps_lng, storage_backend, storage_state, node_path, updated_at, payload
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(hash) DO UPDATE SET
        photo_date = excluded.photo_date,
        is_favorite = excluded.is_favorite,
        deleted_at = excluded.deleted_at,
        keep_original = excluded.keep_original,
        gps_lat = excluded.gps_lat,
        gps_lng = excluded.gps_lng,
        storage_backend = excluded.storage_backend,
        storage_state = excluded.storage_state,
        node_path = excluded.node_path,
        updated_at = excluded.updated_at,
        payload = excluded.payload
    `);
    this._stmtDelete = this.db.prepare('DELETE FROM hash_records WHERE hash = ?');
    this._stmtSelectAll = this.db.prepare('SELECT hash, storage_backend, storage_state, node_path, payload FROM hash_records');
    this._stmtSetMeta = this.db.prepare(`
      INSERT INTO meta (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);
    this._stmtGetMeta = this.db.prepare('SELECT value FROM meta WHERE key = ?');
    this._stmtPing = this.db.prepare('SELECT 1 AS ok');
  }

  loadAll() {
    if (this.closed) return [];
    const rows = this._stmtSelectAll.all();
    this._knownKeys.clear();
    const out = [];
    for (const row of rows) {
      if (!row || typeof row.hash !== 'string' || typeof row.payload !== 'string') continue;
      try {
        const parsed = JSON.parse(row.payload);
        if (parsed && typeof parsed === 'object') {
          if (!parsed.storageBackend) {
            if (parsed.storageType === 'home_node') parsed.storageBackend = 'home_node';
            else if (parsed.storageType === 's3') parsed.storageBackend = 's3';
            else if (row.storage_backend && parsed.storageType !== 'disk') parsed.storageBackend = row.storage_backend;
            else parsed.storageBackend = 'local';
          }
          if (!parsed.nodePath && row.node_path) {
            parsed.nodePath = row.node_path;
          }
          if (!parsed.storageState) {
            parsed.storageState = row.storage_state || 'synced';
          }
          this._knownKeys.add(row.hash);
          out.push([row.hash, parsed]);
        }
      } catch {
        // Skip any malformed row safely
      }
    }
    return out;
  }

  syncFromMap(recordsMap) {
    if (this.closed) return;
    const nowIso = new Date().toISOString();
    const nextKeys = new Set();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const [rawHash, entry] of recordsMap.entries()) {
        if (!entry || typeof entry !== 'object') continue;
        const hash = String(rawHash).toLowerCase();
        nextKeys.add(hash);
        const photoDate = typeof entry.photoDate === 'string' ? entry.photoDate : null;
        const isFav = entry.isFavorite ? 1 : 0;
        const deletedAt = typeof entry.deletedAt === 'string' ? entry.deletedAt : null;
        const keepOrig = entry.keepOriginalOnDevice ? 1 : 0;
        const gpsLat = typeof entry.gpsLat === 'number' && Number.isFinite(entry.gpsLat) ? entry.gpsLat : null;
        const gpsLng = typeof entry.gpsLng === 'number' && Number.isFinite(entry.gpsLng) ? entry.gpsLng : null;
        const storageBackend =
          entry.storageBackend ||
          (entry.storageType === 'home_node'
            ? 'home_node'
            : entry.storageType === 's3'
              ? 's3'
              : 'local');
        const storageState =
          typeof entry.storageState === 'string' && entry.storageState.trim()
            ? entry.storageState.trim()
            : 'synced';
        const nodePath =
          typeof entry.nodePath === 'string' && entry.nodePath.trim()
            ? entry.nodePath.trim()
            : storageBackend === 'home_node' && typeof entry.relativePath === 'string'
              ? entry.relativePath
              : null;
        this._stmtUpsert.run(
          hash,
          photoDate,
          isFav,
          deletedAt,
          keepOrig,
          gpsLat,
          gpsLng,
          storageBackend,
          storageState,
          nodePath,
          nowIso,
          JSON.stringify(entry)
        );
      }

      for (const oldHash of this._knownKeys) {
        if (!nextKeys.has(oldHash)) {
          this._stmtDelete.run(oldHash);
        }
      }

      this.db.exec('COMMIT');
      this._knownKeys = nextKeys;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback errors
      }
      throw err;
    }
  }

  setMeta(key, value) {
    if (this.closed) return;
    this._stmtSetMeta.run(String(key), String(value));
  }

  getMeta(key) {
    if (this.closed) return null;
    const row = this._stmtGetMeta.get(String(key));
    return row ? row.value : null;
  }

  ping() {
    if (this.closed) return false;
    const row = this._stmtPing.get();
    return Boolean(row && row.ok === 1);
  }

  getJournalMode() {
    if (this.closed) return null;
    const row = this.db.prepare('PRAGMA journal_mode').get();
    if (!row) return null;
    const mode = row.journal_mode ?? Object.values(row)[0];
    return mode ? String(mode).trim().toLowerCase() : null;
  }

  /**
   * Checks a batch of hashes in a single SQL `IN (...)` query.
   * Returns a Set of lowercase hashes that exist in `hash_records`.
   */
  findExistingHashes(hashes) {
    const found = new Set();
    if (this.closed || !Array.isArray(hashes) || hashes.length === 0) {
      return found;
    }
    const unique = Array.from(
      new Set(
        hashes
          .map((h) => String(h || '').trim().toLowerCase())
          .filter(Boolean)
      )
    );
    if (unique.length === 0) return found;
    const placeholders = unique.map(() => '?').join(', ');
    const stmt = this.db.prepare(
      `SELECT hash FROM hash_records WHERE hash IN (${placeholders})`
    );
    const rows = stmt.all(...unique);
    for (const row of rows) {
      if (row && typeof row.hash === 'string') {
        found.add(row.hash.toLowerCase());
      }
    }
    return found;
  }

  /**
   * Creates a 100% crash-consistent standalone SQLite snapshot using SQLite's online
   * `VACUUM INTO` command — safe to call while live uploads/reads are happening.
   */
  backupTo(destFilePath) {
    if (this.closed) {
      throw new Error('Cannot back up a closed SQLite store');
    }
    const escaped = String(destFilePath || '').replace(/'/g, "''");
    if (!escaped) {
      throw new Error('Destination backup path is required');
    }
    this.db.exec(`VACUUM INTO '${escaped}'`);
  }

  checkpointAndClose() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // Best-effort WAL checkpoint
    }
    try {
      this.db.close();
    } catch {
      // Ignore double-close
    }
  }
}

class SqliteCacheIndex {
  constructor(dbPath) {
    const mod = getSqliteModule();
    if (!mod) {
      throw new Error('node:sqlite is not available in this Node.js runtime');
    }
    this.dbPath = dbPath;
    this.db = new mod.DatabaseSync(dbPath);
    this.closed = false;

    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA temp_store = MEMORY;
      CREATE TABLE IF NOT EXISTS cache_entries (
        s3_key TEXT PRIMARY KEY NOT NULL,
        size_bytes INTEGER NOT NULL,
        last_accessed_at INTEGER NOT NULL,
        is_pinned INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cache_entries_lru
        ON cache_entries (is_pinned, last_accessed_at);
    `);

    this._stmtUpsert = this.db.prepare(`
      INSERT INTO cache_entries (s3_key, size_bytes, last_accessed_at, is_pinned, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(s3_key) DO UPDATE SET
        size_bytes = excluded.size_bytes,
        last_accessed_at = excluded.last_accessed_at,
        is_pinned = excluded.is_pinned,
        updated_at = excluded.updated_at
    `);
    this._stmtTouch = this.db.prepare(`
      UPDATE cache_entries SET last_accessed_at = ?, updated_at = ? WHERE s3_key = ?
    `);
    this._stmtGet = this.db.prepare(`
      SELECT s3_key, size_bytes, last_accessed_at, is_pinned, updated_at
      FROM cache_entries WHERE s3_key = ?
    `);
    this._stmtDelete = this.db.prepare('DELETE FROM cache_entries WHERE s3_key = ?');
    this._stmtListOldestUnpinned = this.db.prepare(`
      SELECT s3_key, size_bytes, last_accessed_at, is_pinned, updated_at
      FROM cache_entries
      WHERE is_pinned = 0
      ORDER BY last_accessed_at ASC, updated_at ASC
      LIMIT ?
    `);
    this._stmtSummary = this.db.prepare(`
      SELECT
        COUNT(*) AS total_files,
        COALESCE(SUM(size_bytes), 0) AS total_bytes,
        COALESCE(SUM(CASE WHEN is_pinned = 1 THEN size_bytes ELSE 0 END), 0) AS pinned_bytes,
        COALESCE(SUM(CASE WHEN is_pinned = 0 THEN size_bytes ELSE 0 END), 0) AS unpinned_bytes
      FROM cache_entries
    `);
  }

  upsert({ s3Key, sizeBytes, isPinned = false, nowMs = Date.now() }) {
    if (this.closed || !s3Key) return;
    const size = Math.max(0, Math.floor(Number(sizeBytes) || 0));
    const pinned = isPinned ? 1 : 0;
    const ts = Math.floor(Number(nowMs) || Date.now());
    this._stmtUpsert.run(String(s3Key), size, ts, pinned, ts);
  }

  touch(s3Key, nowMs = Date.now()) {
    if (this.closed || !s3Key) return;
    const ts = Math.floor(Number(nowMs) || Date.now());
    this._stmtTouch.run(ts, ts, String(s3Key));
  }

  get(s3Key) {
    if (this.closed || !s3Key) return null;
    const row = this._stmtGet.get(String(s3Key));
    if (!row) return null;
    return {
      s3Key: row.s3_key,
      sizeBytes: Number(row.size_bytes) || 0,
      lastAccessedAt: Number(row.last_accessed_at) || 0,
      isPinned: Boolean(row.is_pinned),
      updatedAt: Number(row.updated_at) || 0,
    };
  }

  remove(s3Key) {
    if (this.closed || !s3Key) return;
    this._stmtDelete.run(String(s3Key));
  }

  listOldestUnpinned(limit = 100) {
    if (this.closed) return [];
    const rows = this._stmtListOldestUnpinned.all(Math.max(1, Math.min(1000, Math.floor(limit))));
    return rows.map((row) => ({
      s3Key: row.s3_key,
      sizeBytes: Number(row.size_bytes) || 0,
      lastAccessedAt: Number(row.last_accessed_at) || 0,
      isPinned: Boolean(row.is_pinned),
      updatedAt: Number(row.updated_at) || 0,
    }));
  }

  getSummary() {
    if (this.closed) {
      return { totalFiles: 0, totalBytes: 0, pinnedBytes: 0, unpinnedBytes: 0 };
    }
    const row = this._stmtSummary.get();
    return {
      totalFiles: Number(row && row.total_files) || 0,
      totalBytes: Number(row && row.total_bytes) || 0,
      pinnedBytes: Number(row && row.pinned_bytes) || 0,
      unpinnedBytes: Number(row && row.unpinned_bytes) || 0,
    };
  }

  getPerUserBreakdown(limit = 50) {
    if (this.closed) return [];
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    const stmt = this.db.prepare(`
      SELECT
        CASE
          WHEN INSTR(s3_key, '/') > 1 THEN SUBSTR(s3_key, 1, INSTR(s3_key, '/') - 1)
          ELSE '_root'
        END AS user_folder,
        COUNT(*) AS files,
        COALESCE(SUM(size_bytes), 0) AS total_bytes,
        COALESCE(SUM(CASE WHEN is_pinned = 1 THEN size_bytes ELSE 0 END), 0) AS pinned_bytes,
        COALESCE(SUM(CASE WHEN is_pinned = 0 THEN size_bytes ELSE 0 END), 0) AS unpinned_bytes
      FROM cache_entries
      GROUP BY user_folder
      ORDER BY total_bytes DESC
      LIMIT ?
    `);
    return stmt.all(safeLimit).map((r) => ({
      userFolder: String(r.user_folder || '_root'),
      files: Number(r.files) || 0,
      totalBytes: Number(r.total_bytes) || 0,
      pinnedBytes: Number(r.pinned_bytes) || 0,
      unpinnedBytes: Number(r.unpinned_bytes) || 0,
    }));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // Best-effort WAL checkpoint
    }
    try {
      this.db.close();
    } catch {
      // Ignore double close
    }
  }
}

module.exports = {
  isSqliteSupported,
  resolveSqlitePath,
  SqliteHashStore,
  SqliteCacheIndex,
  SQLITE_SCHEMA_VERSION: 2,
};
