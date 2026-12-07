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

    // Safe idempotent migration for existing databases created before hybrid storage
    const cols = this.db.prepare('PRAGMA table_info(hash_records)').all();
    const colNames = new Set(cols.map((c) => c && c.name));
    if (!colNames.has('storage_backend')) {
      this.db.exec(`ALTER TABLE hash_records ADD COLUMN storage_backend TEXT NOT NULL DEFAULT 's3'`);
    }
    if (!colNames.has('node_path')) {
      this.db.exec(`ALTER TABLE hash_records ADD COLUMN node_path TEXT`);
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_hash_records_backend ON hash_records (storage_backend)');

    this._stmtUpsert = this.db.prepare(`
      INSERT INTO hash_records (
        hash, photo_date, is_favorite, deleted_at, keep_original, gps_lat, gps_lng, storage_backend, node_path, updated_at, payload
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(hash) DO UPDATE SET
        photo_date = excluded.photo_date,
        is_favorite = excluded.is_favorite,
        deleted_at = excluded.deleted_at,
        keep_original = excluded.keep_original,
        gps_lat = excluded.gps_lat,
        gps_lng = excluded.gps_lng,
        storage_backend = excluded.storage_backend,
        node_path = excluded.node_path,
        updated_at = excluded.updated_at,
        payload = excluded.payload
    `);
    this._stmtDelete = this.db.prepare('DELETE FROM hash_records WHERE hash = ?');
    this._stmtSelectAll = this.db.prepare('SELECT hash, storage_backend, node_path, payload FROM hash_records');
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

module.exports = {
  isSqliteSupported,
  resolveSqlitePath,
  SqliteHashStore,
  SQLITE_SCHEMA_VERSION: 1,
};
