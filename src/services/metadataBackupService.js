/**
 * AUTOMATED CRASH-SAFE METADATA BACKUP & DISASTER-RECOVERY SERVICE
 *
 * Where this belongs: `src/services/metadataBackupService.js`.
 * Called by:
 *   - 24-hour background timer in `src/app.js`
 *   - `/api/admin/backups`, `/api/admin/backups/run`, `/api/admin/backups/download` in `adminController.js`
 *
 * How it works:
 *   - Uses SQLite online `VACUUM INTO` for every active `HashIndex` WAL database (100% crash-consistent
 *     even while live uploads are running — no half-written `.sqlite-wal` files).
 *   - Copies all tiny metadata JSON files (`albums.json`, `shares.json`, `users.json`, `sessions.json`,
 *     and any un-opened `hash-index*` files) while excluding regenerable `thumb-cache/` and `.tmp` files.
 *   - Stores dated snapshots in `<STORAGE_DIR>/.photohub-backups/<timestamp>/` (safe HDD/storage drive)
 *     and automatically rotates old snapshots (default: keep last 14).
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { streamZipToResponse } = require('./zipStreamService');
const { logger } = require('./loggerService');

const BACKUP_DIR_NAME = '.photohub-backups';
const DEFAULT_KEEP_COUNT = 14;
const SNAPSHOT_NAME_RE = /^\d{4}-\d{2}-\d{2}_\d{6}(?:_\d{3})?$/;

function getBackupRootDir(config) {
  const custom = String(process.env.METADATA_BACKUP_DIR || '').trim();
  if (custom) return path.resolve(custom);
  return path.join(config.storageDir, BACKUP_DIR_NAME);
}

function getKeepCount(overrideKeep) {
  const raw = overrideKeep ?? process.env.METADATA_BACKUP_KEEP ?? DEFAULT_KEEP_COUNT;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.min(365, Math.floor(parsed)) : DEFAULT_KEEP_COUNT;
}

function formatSnapshotName(date = new Date()) {
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const y = date.getUTCFullYear();
  const mo = pad(date.getUTCMonth() + 1);
  const d = pad(date.getUTCDate());
  const hh = pad(date.getUTCHours());
  const mm = pad(date.getUTCMinutes());
  const ss = pad(date.getUTCSeconds());
  const ms = pad(date.getUTCMilliseconds(), 3);
  return `${y}-${mo}-${d}_${hh}${mm}${ss}_${ms}`;
}

function isBackupEligibleDataFile(name) {
  const lower = String(name || '').toLowerCase();
  if (!lower || lower.startsWith('.')) return false;
  if (lower.endsWith('.tmp') || lower.endsWith('-wal') || lower.endsWith('-shm')) return false;
  if (lower === 'auth-secret.key') return false; // Keep secrets in .env rather than storage drive
  return lower.endsWith('.json') || lower.endsWith('.sqlite');
}

async function runMetadataBackup({ config, contextService, keepCount = null } = {}) {
  const backupRoot = getBackupRootDir(config);
  const keep = getKeepCount(keepCount);
  await fsp.mkdir(backupRoot, { recursive: true });

  const now = new Date();
  const snapshotName = formatSnapshotName(now);
  const snapshotDir = path.join(backupRoot, snapshotName);
  const tmpDir = path.join(backupRoot, `.tmp_${snapshotName}_${process.pid}`);
  await fsp.mkdir(tmpDir, { recursive: true });

  const backedUpFiles = [];
  const handledBasenames = new Set();
  let totalBytes = 0;

  try {
    // 1. Online crash-safe SQLite `VACUUM INTO` for all active HashIndex stores
    const activeIndexes = [];
    if (contextService && contextService.defaultHashIndex) {
      activeIndexes.push(contextService.defaultHashIndex);
    }
    if (contextService && contextService.folderContexts) {
      for (const ctx of contextService.folderContexts.values()) {
        if (ctx && ctx.hashIndex) activeIndexes.push(ctx.hashIndex);
      }
    }

    for (const idx of activeIndexes) {
      if (!idx || !idx.sqliteStore || idx.sqliteStore.closed || !idx.sqliteFile) continue;
      const base = path.basename(idx.sqliteFile);
      if (handledBasenames.has(base)) continue;
      const destPath = path.join(tmpDir, base);
      try {
        await idx.flush();
        idx.sqliteStore.backupTo(destPath);
        const st = await fsp.stat(destPath);
        handledBasenames.add(base);
        backedUpFiles.push({ name: base, bytes: st.size, method: 'sqlite_vacuum_into' });
        totalBytes += st.size;
      } catch (err) {
        logger.warn('SQLite VACUUM INTO failed for index; falling back to file copy', {
          file: base,
          error: err.message,
        });
      }
    }

    // 2. Copy all remaining metadata files in DATA_DIR (albums.json, shares.json, users.json, sessions.json, un-opened indexes)
    let dataEntries = [];
    try {
      dataEntries = await fsp.readdir(config.dataDir, { withFileTypes: true });
    } catch {
      dataEntries = [];
    }

    for (const entry of dataEntries) {
      if (!entry.isFile()) continue;
      const base = entry.name;
      if (handledBasenames.has(base) || !isBackupEligibleDataFile(base)) continue;
      const srcPath = path.join(config.dataDir, base);
      const destPath = path.join(tmpDir, base);
      try {
        await fsp.copyFile(srcPath, destPath);
        const st = await fsp.stat(destPath);
        handledBasenames.add(base);
        backedUpFiles.push({ name: base, bytes: st.size, method: 'file_copy' });
        totalBytes += st.size;
      } catch (err) {
        logger.warn('Metadata backup skipped unreadable file', { file: base, error: err.message });
      }
    }

    // 3. Write manifest.json & RESTORE.txt for 10-second disaster recovery
    const manifest = {
      schemaVersion: 1,
      snapshotName,
      createdAt: now.toISOString(),
      fileCount: backedUpFiles.length,
      totalBytes,
      files: backedUpFiles,
    };
    const manifestJson = JSON.stringify(manifest, null, 2);
    await fsp.writeFile(path.join(tmpDir, 'manifest.json'), manifestJson, 'utf8');

    const restoreGuide = [
      'PhotoHub Metadata Backup — 10-Second Disaster Recovery Guide',
      '===========================================================',
      `Snapshot: ${snapshotName}`,
      `Created:  ${now.toISOString()}`,
      '',
      'If your PC/VPS SSD fails while your /storage drive is safe:',
      '  1. Install Docker and clone/copy PhotoHub + your .env file on the new SSD.',
      '  2. Copy all *.sqlite and *.json files from this folder into ./data/ (excluding manifest.json & RESTORE.txt).',
      '  3. Start PhotoHub: docker compose -f docker-gpu.yml up -d (or docker compose up -d).',
      '  4. All albums, favorites, protected flags, share links, proxy links, and metadata are restored immediately.',
      '     (360px grid thumbnails in ./data/thumb-cache/ regenerate automatically on demand.)',
      '',
    ].join('\n');
    await fsp.writeFile(path.join(tmpDir, 'RESTORE.txt'), restoreGuide, 'utf8');

    // Atomic promotion into final snapshot directory
    await fsp.rename(tmpDir, snapshotDir);

    // 4. Auto-rotate old snapshots (keep newest `keep`)
    let prunedCount = 0;
    const allSnaps = await listMetadataBackups({ config });
    if (allSnaps.length > keep) {
      const toRemove = allSnaps.slice(keep);
      for (const old of toRemove) {
        await fsp.rm(path.join(backupRoot, old.name), { recursive: true, force: true }).catch(() => {});
        prunedCount += 1;
      }
    }

    logger.info('Metadata backup snapshot created', {
      snapshotName,
      fileCount: backedUpFiles.length,
      totalBytes,
      prunedCount,
    });

    return {
      success: true,
      snapshotName,
      backupDir: snapshotDir,
      createdAt: now.toISOString(),
      fileCount: backedUpFiles.length,
      totalBytes,
      prunedCount,
      keepCount: keep,
      files: backedUpFiles,
    };
  } catch (err) {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

async function listMetadataBackups({ config }) {
  const backupRoot = getBackupRootDir(config);
  let entries = [];
  try {
    entries = await fsp.readdir(backupRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const snapshots = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !SNAPSHOT_NAME_RE.test(entry.name)) continue;
    const snapDir = path.join(backupRoot, entry.name);
    try {
      const rawManifest = await fsp.readFile(path.join(snapDir, 'manifest.json'), 'utf8');
      const m = JSON.parse(rawManifest);
      snapshots.push({
        name: entry.name,
        createdAt: m.createdAt || null,
        fileCount: Number(m.fileCount) || 0,
        totalBytes: Number(m.totalBytes) || 0,
        files: Array.isArray(m.files) ? m.files : [],
      });
    } catch {
      const st = await fsp.stat(snapDir).catch(() => null);
      snapshots.push({
        name: entry.name,
        createdAt: st ? st.mtime.toISOString() : null,
        fileCount: 0,
        totalBytes: 0,
        files: [],
      });
    }
  }

  snapshots.sort((a, b) => String(b.name).localeCompare(String(a.name)));
  return snapshots;
}

async function streamBackupZip({ res, config, contextService, name = null }) {
  const backupRoot = getBackupRootDir(config);
  let targetName = name ? String(name).trim() : '';

  if (targetName) {
    if (!SNAPSHOT_NAME_RE.test(targetName)) {
      const err = new Error('Invalid backup snapshot name.');
      err.statusCode = 400;
      throw err;
    }
  } else {
    const existing = await listMetadataBackups({ config });
    if (existing.length > 0) {
      targetName = existing[0].name;
    } else {
      const created = await runMetadataBackup({ config, contextService });
      targetName = created.snapshotName;
    }
  }

  const snapDir = path.join(backupRoot, targetName);
  const exists = await fsp.stat(snapDir).then((s) => s.isDirectory(), () => false);
  if (!exists) {
    const err = new Error('Backup snapshot not found.');
    err.statusCode = 404;
    throw err;
  }

  const dirEntries = await fsp.readdir(snapDir, { withFileTypes: true });
  const zipEntries = [];
  for (const entry of dirEntries) {
    if (!entry.isFile()) continue;
    const fullPath = path.join(snapDir, entry.name);
    const st = await fsp.stat(fullPath).catch(() => null);
    if (!st) continue;
    zipEntries.push({
      name: entry.name,
      date: st.mtime,
      openStream: async () => fs.createReadStream(fullPath),
    });
  }

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="photohub-metadata-backup-${targetName}.zip"`
  );
  res.setHeader('Cache-Control', 'no-store');
  await streamZipToResponse(res, zipEntries);
}

module.exports = {
  BACKUP_DIR_NAME,
  DEFAULT_KEEP_COUNT,
  getBackupRootDir,
  runMetadataBackup,
  listMetadataBackups,
  streamBackupZip,
};
