#!/usr/bin/env node
/**
 * SQLITE HOME-NODE RECONCILIATION CLI (`scripts/reconcile-home-node.js`)
 *
 * Reconciles legacy SQLite `hash-index-*.sqlite` databases where rows are still marked
 * `storage_backend = 's3'` / `node_path = NULL` even though the original files actually
 * reside on the Home Storage Node (`HOME_NODE_URL`).
 *
 * Usage:
 *   node scripts/reconcile-home-node.js --user <folder> --dry-run
 *   node scripts/reconcile-home-node.js --user <folder> --apply
 *   node scripts/reconcile-home-node.js --all --apply
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { getConfig } = require('../src/config/env');
const {
  normalizeHomeNodePath,
  buildHomeNodeCandidatePaths,
  probeHomeNodeFile,
} = require('../src/services/homeNodeService');

function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    user: '',
    all: false,
    apply: false,
    dryRun: true,
    dataDir: '',
    homeNodeUrl: '',
    homeNodeKey: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--all') {
      opts.all = true;
    } else if (arg === '--apply') {
      opts.apply = true;
      opts.dryRun = false;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
      opts.apply = false;
    } else if (arg === '--user' && argv[i + 1]) {
      opts.user = String(argv[++i]).trim();
    } else if (arg.startsWith('--user=')) {
      opts.user = arg.slice('--user='.length).trim();
    } else if (arg === '--data-dir' && argv[i + 1]) {
      opts.dataDir = String(argv[++i]).trim();
    } else if (arg.startsWith('--data-dir=')) {
      opts.dataDir = arg.slice('--data-dir='.length).trim();
    } else if (arg === '--home-node-url' && argv[i + 1]) {
      opts.homeNodeUrl = String(argv[++i]).trim();
    } else if (arg === '--home-node-key' && argv[i + 1]) {
      opts.homeNodeKey = String(argv[++i]).trim();
    }
  }
  return opts;
}

function deriveUserFolderFromFilename(dbFileName) {
  const base = path.basename(dbFileName);
  if (base === 'hash-index.sqlite') return '';
  const m = /^hash-index-(.+)\.sqlite$/i.exec(base);
  return m ? m[1] : '';
}

async function reconcileSqliteFile({
  dbPath,
  userFolder = '',
  homeNodeUrl,
  homeNodeApiKey = '',
  apply = false,
  timeoutMs = 3_000,
}) {
  if (!fs.existsSync(dbPath)) {
    throw new Error(`SQLite database not found: ${dbPath}`);
  }
  if (!homeNodeUrl) {
    throw new Error('HOME_NODE_URL is required for reconciliation.');
  }

  const probeConfig = { homeNode: { url: homeNodeUrl, apiKey: homeNodeApiKey } };
  let backupPath = null;

  if (apply) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    backupPath = `${dbPath}.bak-${stamp}`;
    await fsp.copyFile(dbPath, backupPath);
  }

  const db = new DatabaseSync(dbPath, { readOnly: !apply });
  const summary = {
    dbPath,
    userFolder,
    apply,
    backupPath,
    scanned: 0,
    matched_home_node: 0,
    updated: 0,
    kept_s3: 0,
    missing_everywhere: 0,
  };

  try {
    // Ensure columns exist when running in apply mode on older databases
    if (apply) {
      const cols = db.prepare('PRAGMA table_info(hash_records)').all();
      const colNames = new Set(cols.map((c) => c && c.name));
      if (!colNames.has('storage_backend')) {
        db.exec(`ALTER TABLE hash_records ADD COLUMN storage_backend TEXT NOT NULL DEFAULT 's3'`);
      }
      if (!colNames.has('node_path')) {
        db.exec(`ALTER TABLE hash_records ADD COLUMN node_path TEXT`);
      }
    }

    const rows = db
      .prepare('SELECT hash, storage_backend, node_path, payload FROM hash_records WHERE deleted_at IS NULL')
      .all();

    const pendingUpdates = [];

    for (const row of rows) {
      summary.scanned += 1;
      let parsed = {};
      try {
        parsed = JSON.parse(row.payload || '{}') || {};
      } catch {
        parsed = {};
      }

      const rawNodePath = row.node_path || parsed.nodePath || '';
      const rawRelativePath = parsed.relativePath || '';
      const candidates = buildHomeNodeCandidatePaths(userFolder, {
        nodePath: rawNodePath,
        relativePath: rawRelativePath,
      });

      let matchedPath = null;
      for (const candidate of candidates) {
        const exists = await probeHomeNodeFile({
          config: probeConfig,
          nodePath: candidate,
          timeoutMs,
        });
        if (exists) {
          matchedPath = candidate;
          break;
        }
      }

      if (matchedPath) {
        summary.matched_home_node += 1;
        const alreadySynced =
          row.storage_backend === 'home_node' &&
          row.node_path === matchedPath &&
          parsed.storageBackend === 'home_node' &&
          parsed.nodePath === matchedPath;
        if (!alreadySynced) {
          parsed.storageBackend = 'home_node';
          parsed.storageType = 'home_node';
          parsed.nodePath = matchedPath;
          pendingUpdates.push({
            hash: row.hash,
            nodePath: matchedPath,
            payload: JSON.stringify(parsed),
          });
        }
      } else if (row.storage_backend === 's3' || parsed.storageType === 's3') {
        summary.kept_s3 += 1;
      } else {
        summary.missing_everywhere += 1;
      }
    }

    if (apply && pendingUpdates.length > 0) {
      const nowIso = new Date().toISOString();
      const stmt = db.prepare(`
        UPDATE hash_records
        SET storage_backend = 'home_node',
            node_path = ?,
            updated_at = ?,
            payload = ?
        WHERE hash = ?
      `);
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const u of pendingUpdates) {
          stmt.run(u.nodePath, nowIso, u.payload, u.hash);
        }
        db.exec('COMMIT');
        summary.updated = pendingUpdates.length;
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore rollback failure
        }
        throw err;
      }
    } else if (!apply) {
      summary.updated = pendingUpdates.length;
    }

    return summary;
  } finally {
    db.close();
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const cfg = getConfig();
  const dataDir = path.resolve(opts.dataDir || cfg.dataDir || './data');
  const homeNodeUrl = opts.homeNodeUrl || (cfg.homeNode && cfg.homeNode.url) || '';
  const homeNodeApiKey = opts.homeNodeKey || (cfg.homeNode && cfg.homeNode.apiKey) || '';

  if (!opts.all && !opts.user) {
    console.error('Usage: node scripts/reconcile-home-node.js (--user <folder> | --all) [--dry-run | --apply]');
    process.exit(1);
  }
  if (!homeNodeUrl) {
    console.error('Error: HOME_NODE_URL is not configured in .env or --home-node-url.');
    process.exit(1);
  }

  const targets = [];
  if (opts.all) {
    const entries = await fsp.readdir(dataDir);
    for (const name of entries) {
      if (/^hash-index(?:-[^.]+)?\.sqlite$/i.test(name)) {
        targets.push({
          dbPath: path.join(dataDir, name),
          userFolder: deriveUserFolderFromFilename(name),
        });
      }
    }
  } else {
    const cleanUser = opts.user.replace(/^\/+|\/+$/g, '');
    const dbName = cleanUser ? `hash-index-${cleanUser}.sqlite` : 'hash-index.sqlite';
    targets.push({
      dbPath: path.join(dataDir, dbName),
      userFolder: cleanUser,
    });
  }

  if (targets.length === 0) {
    console.log(`No hash-index-*.sqlite files found in ${dataDir}`);
    return;
  }

  console.log(
    `[Reconcile] mode=${opts.apply ? 'APPLY' : 'DRY-RUN'} homeNode=${homeNodeUrl} databases=${targets.length}`
  );
  for (const t of targets) {
    const res = await reconcileSqliteFile({
      dbPath: t.dbPath,
      userFolder: t.userFolder,
      homeNodeUrl,
      homeNodeApiKey,
      apply: opts.apply,
    });
    console.log(
      `[Reconcile] ${path.basename(res.dbPath)} (folder=${res.userFolder || '/'}): scanned=${res.scanned} matched_home_node=${res.matched_home_node} ${opts.apply ? 'updated' : 'would_update'}=${res.updated} kept_s3=${res.kept_s3} missing_everywhere=${res.missing_everywhere}${res.backupPath ? ` backup=${path.basename(res.backupPath)}` : ''}`
    );
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[Reconcile] Fatal error:', err.message);
    process.exit(1);
  });
}

module.exports = {
  parseCliArgs,
  deriveUserFolderFromFilename,
  reconcileSqliteFile,
};
