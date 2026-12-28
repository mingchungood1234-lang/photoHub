#!/usr/bin/env node
/**
 * DEVICE-PROXY MIRROR BACKFILL CLI (`scripts/backfill-device-proxies.js`)
 *
 * Iterates active non-`paired_video` records in `./data/hash-index-<user>.sqlite` where
 * `deviceProxyPath` is missing, fetches each original from `HOME_NODE_URL`, generates a
 * gallery-ready device proxy (max 2048px JPEG preserving EXIF date/orientation/GPS, or
 * 720p/1080p H.264 MP4 for videos), uploads it to `<userFolder>/.device-proxies/<hash[0:2]>/<hash>.<ext>`
 * on `node1`, cleans up temp files immediately after each item, and updates SQLite atomically.
 *
 * Usage:
 *   node scripts/backfill-device-proxies.js --user mingchun --dry-run
 *   node scripts/backfill-device-proxies.js --user mingchun --limit 50 --concurrency 2 --apply
 *   node scripts/backfill-device-proxies.js --all --apply
 */

const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { getConfig } = require('../src/config/env');
const {
  buildDeviceProxyPath,
  buildHomeNodeCandidatePaths,
  checkHomeNodeHealth,
  downloadHomeNodeToFile,
  putStreamToHomeNode,
} = require('../src/services/homeNodeService');
const { generateDeviceProxyToTempFile } = require('../src/services/proxyService');

function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    user: '',
    all: false,
    apply: false,
    dryRun: true,
    limit: 0,
    concurrency: 1,
    dataDir: '',
    homeNodeUrl: '',
    homeNodeKey: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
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
    } else if (arg === '--limit' && argv[i + 1]) {
      opts.limit = Math.max(0, Math.floor(Number(argv[++i]) || 0));
    } else if (arg.startsWith('--limit=')) {
      opts.limit = Math.max(0, Math.floor(Number(arg.slice('--limit='.length)) || 0));
    } else if (arg === '--concurrency' && argv[i + 1]) {
      opts.concurrency = Math.min(8, Math.max(1, Math.floor(Number(argv[++i]) || 1)));
    } else if (arg.startsWith('--concurrency=')) {
      opts.concurrency = Math.min(8, Math.max(1, Math.floor(Number(arg.slice('--concurrency='.length)) || 1)));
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

async function backfillDeviceProxiesForDb({
  dbPath,
  userFolder = '',
  homeNodeUrl,
  homeNodeApiKey = '',
  apply = false,
  limit = 0,
  concurrency = 1,
}) {
  if (!fs.existsSync(dbPath)) {
    throw new Error(`SQLite database not found: ${dbPath}`);
  }
  if (!homeNodeUrl) {
    throw new Error('HOME_NODE_URL is required for device-proxy backfill.');
  }

  const nodeConfig = { homeNode: { url: homeNodeUrl, apiKey: homeNodeApiKey } };
  if (apply) {
    const health = await checkHomeNodeHealth(nodeConfig, { force: true });
    if (!health.online) {
      throw new Error(`HOME_NODE_OFFLINE: Home storage node is unreachable (${health.error || 'offline'}).`);
    }
  }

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
    alreadyMirrored: 0,
    skippedPairedVideo: 0,
    queued: 0,
    generated: 0,
    failed: 0,
    errors: [],
  };

  try {
    const rows = db
      .prepare('SELECT hash, storage_backend, node_path, payload FROM hash_records WHERE deleted_at IS NULL')
      .all();

    const seenCanonical = new Set();
    const pending = [];

    for (const row of rows) {
      if (!row || !row.payload) continue;
      let payload;
      try {
        payload = JSON.parse(row.payload);
      } catch {
        continue;
      }
      const canonicalHash = String(payload.diskHash || payload.hash || row.hash || '').trim().toLowerCase();
      if (!canonicalHash || seenCanonical.has(canonicalHash)) continue;
      seenCanonical.add(canonicalHash);
      summary.scanned += 1;

      if (payload.assetRole === 'paired_video') {
        summary.skippedPairedVideo += 1;
        continue;
      }
      if (payload.deviceProxyPath) {
        summary.alreadyMirrored += 1;
        continue;
      }
      const backend =
        payload.storageBackend ||
        (payload.storageType === 'home_node' ? 'home_node' : row.storage_backend || 's3');
      if (backend !== 'home_node') {
        continue;
      }

      pending.push({
        rowHash: row.hash,
        canonicalHash,
        nodePath: row.node_path || payload.nodePath || '',
        payload,
      });
      if (limit > 0 && pending.length >= limit) break;
    }

    summary.queued = pending.length;
    if (!apply || pending.length === 0) {
      return summary;
    }

    const updateStmt = db.prepare(
      'UPDATE hash_records SET payload = ?, updated_at = ? WHERE hash = ?'
    );

    const processItem = async (item) => {
      const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'photohub-backfill-'));
      const origExt = path.extname(item.payload.originalName || item.payload.relativePath || '') || '.bin';
      const srcTemp = path.join(workDir, `orig${origExt}`);
      let genResult = null;
      try {
        const candidates = buildHomeNodeCandidatePaths(userFolder, {
          nodePath: item.nodePath,
          relativePath: item.payload.relativePath || '',
        });
        let downloaded = false;
        let lastErr = null;
        for (const candidate of candidates) {
          try {
            await downloadHomeNodeToFile({ config: nodeConfig, nodePath: candidate, destPath: srcTemp });
            downloaded = true;
            break;
          } catch (err) {
            lastErr = err;
          }
        }
        if (!downloaded) {
          throw lastErr || new Error('Original not found on home node');
        }

        const forceStaticStill = Boolean(
          item.payload.isLivePhoto || item.payload.pairedVideoHash || item.payload.isMotionPhoto
        );
        genResult = await generateDeviceProxyToTempFile({
          sourcePath: srcTemp,
          originalName: item.payload.originalName || item.payload.relativePath || '',
          masterHash: item.canonicalHash,
          isVideo: forceStaticStill ? false : null,
        });

        const deviceProxyPath = buildDeviceProxyPath(userFolder, item.canonicalHash, genResult.ext);
        const rs = fs.createReadStream(genResult.filePath);
        await putStreamToHomeNode({
          config: nodeConfig,
          nodePath: deviceProxyPath,
          userFolder,
          readableStream: rs,
          contentLength: genResult.size,
          contentType: genResult.mimeType,
        });

        const nowIso = new Date().toISOString();
        const updatedPayload = {
          ...item.payload,
          deviceProxyPath,
          deviceProxySize: genResult.size,
          deviceProxyMime: genResult.mimeType,
          deviceProxyBackend: 'home_node',
          deviceProxyUpdatedAt: nowIso,
        };

        db.exec('BEGIN IMMEDIATE');
        try {
          updateStmt.run(JSON.stringify(updatedPayload), nowIso, item.rowHash);
          if (item.canonicalHash !== item.rowHash) {
            updateStmt.run(JSON.stringify(updatedPayload), nowIso, item.canonicalHash);
          }
          db.exec('COMMIT');
        } catch (dbErr) {
          db.exec('ROLLBACK');
          throw dbErr;
        }
        summary.generated += 1;
      } catch (err) {
        summary.failed += 1;
        summary.errors.push({ hash: item.canonicalHash, error: err.message || String(err) });
      } finally {
        if (genResult && typeof genResult.cleanup === 'function') {
          await genResult.cleanup();
        }
        await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
      }
    };

    const workerCount = Math.min(Math.max(1, concurrency), pending.length);
    let cursor = 0;
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < pending.length) {
          const idx = cursor++;
          await processItem(pending[idx]);
        }
      })
    );

    return summary;
  } finally {
    db.close();
  }
}

async function main() {
  const opts = parseCliArgs();
  const cfg = getConfig();
  const dataDir = path.resolve(opts.dataDir || cfg.dataDir);
  const homeNodeUrl = opts.homeNodeUrl || (cfg.homeNode && cfg.homeNode.url) || '';
  const homeNodeApiKey = opts.homeNodeKey || (cfg.homeNode && cfg.homeNode.apiKey) || '';

  if (!opts.user && !opts.all) {
    console.error(
      'Usage: node scripts/backfill-device-proxies.js --user <folder> [--limit N] [--concurrency N] [--dry-run|--apply]'
    );
    process.exit(1);
  }

  const targets = [];
  if (opts.all) {
    const entries = await fsp.readdir(dataDir).catch(() => []);
    for (const f of entries) {
      if (/^hash-index(?:-[^.]+)?\.sqlite$/i.test(f)) {
        targets.push({
          dbPath: path.join(dataDir, f),
          userFolder: deriveUserFolderFromFilename(f),
        });
      }
    }
  } else {
    const dbName = opts.user === '__ROOT__' ? 'hash-index.sqlite' : `hash-index-${opts.user}.sqlite`;
    targets.push({
      dbPath: path.join(dataDir, dbName),
      userFolder: opts.user === '__ROOT__' ? '' : opts.user,
    });
  }

  for (const target of targets) {
    const res = await backfillDeviceProxiesForDb({
      dbPath: target.dbPath,
      userFolder: target.userFolder,
      homeNodeUrl,
      homeNodeApiKey,
      apply: opts.apply,
      limit: opts.limit,
      concurrency: opts.concurrency,
    });
    console.log(JSON.stringify(res, null, 2));
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[backfill-device-proxies] Fatal error:', err.message || err);
    process.exit(1);
  });
}

module.exports = {
  parseCliArgs,
  backfillDeviceProxiesForDb,
};
