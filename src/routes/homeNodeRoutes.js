const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MIME_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.avif': 'image/avif',
  '.dng': 'image/x-adobe-dng',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.m4v': 'video/mp4',
  '.3gp': 'video/3gpp',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
};

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] || 'application/octet-stream';
}

function safeCompare(a, b) {
  if (!a || !b) return false;
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function resolveSafePath(storageDir, rawWildcard) {
  let decoded;
  try {
    decoded = decodeURIComponent(String(rawWildcard || '')).replace(/\\/g, '/').replace(/^\/+/, '');
  } catch {
    return null;
  }
  if (!decoded || decoded.includes('\0')) return null;

  const segments = decoded.split('/').filter((s) => s.length > 0);
  if (segments.length === 0 || segments.some((seg) => seg === '..' || seg === '.')) {
    return null;
  }

  const root = path.resolve(storageDir);
  const target = path.resolve(root, segments.join(path.sep));

  // Strictly prevent path traversal or targeting storageDir itself
  if (target === root || !target.startsWith(root + path.sep)) {
    return null;
  }
  return target;
}

function createHomeNodeRoutes({ config = null, getConfig = null, storageDir = null, apiKey = null } = {}) {
  const router = express.Router();

  const resolveRuntime = () => {
    const liveCfg = typeof getConfig === 'function' ? getConfig() : config;
    const rootDir = path.resolve(
      storageDir ||
        (liveCfg && liveCfg.storageDir) ||
        process.env.STORAGE_DIR ||
        './uploads'
    );
    const expectedKey = String(
      apiKey ??
        (liveCfg && liveCfg.homeNode && liveCfg.homeNode.apiKey) ??
        (liveCfg && liveCfg.homeNodeApiKey) ??
        process.env.HOME_NODE_API_KEY ??
        ''
    ).trim();
    return { rootDir, expectedKey };
  };

  // Auth middleware: require X-Node-Key on all /files/* requests using timingSafeEqual
  router.use('/files', (req, res, next) => {
    const { expectedKey } = resolveRuntime();
    if (!expectedKey) {
      return res.status(503).json({
        ok: false,
        error: 'HOME_NODE_API_KEY is not configured on this node.',
      });
    }
    const provided = req.headers['x-node-key'];
    if (!safeCompare(provided, expectedKey)) {
      return res.status(401).json({ ok: false, error: 'Unauthorized' });
    }
    return next();
  });

  // PUT /files/* — Stream upload directly to a temp file and atomically rename
  router.put('/files/*', async (req, res) => {
    const { rootDir } = resolveRuntime();
    const targetPath = resolveSafePath(rootDir, req.params[0]);
    if (!targetPath) {
      return res.status(400).json({ ok: false, error: 'Invalid file path' });
    }

    const tempPath = `${targetPath}.tmp-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    let bytesWritten = 0;

    try {
      await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
      const writeStream = fs.createWriteStream(tempPath);

      req.on('data', (chunk) => {
        bytesWritten += chunk.length;
      });

      await new Promise((resolve, reject) => {
        let settled = false;
        const fail = (err) => {
          if (settled) return;
          settled = true;
          writeStream.destroy();
          reject(err);
        };
        const onReqClose = () => {
          if (!req.complete) {
            fail(new Error('Upload stream closed before completion'));
          }
        };
        req.on('close', onReqClose);
        req.on('aborted', () => fail(new Error('Upload stream aborted')));
        req.on('error', fail);
        writeStream.on('error', fail);
        writeStream.on('finish', () => {
          if (settled) return;
          settled = true;
          req.off('close', onReqClose);
          resolve();
        });
        req.pipe(writeStream);
      });

      await fs.promises.rename(tempPath, targetPath);
      return res.status(201).json({ ok: true, bytesWritten });
    } catch (err) {
      await fs.promises.unlink(tempPath).catch(() => {});
      if (!res.headersSent) {
        return res.status(500).json({ ok: false, error: err.message || 'Upload failed' });
      }
      return undefined;
    }
  });

  // GET / HEAD /files/* — Stream file with HTTP 206 Range support for smooth video scrubbing
  router.get('/files/*', async (req, res) => {
    const { rootDir } = resolveRuntime();
    const targetPath = resolveSafePath(rootDir, req.params[0]);
    if (!targetPath) {
      return res.status(400).json({ ok: false, error: 'Invalid file path' });
    }

    let stat;
    try {
      stat = await fs.promises.stat(targetPath);
      if (!stat.isFile()) return res.status(404).json({ ok: false, error: 'Not found' });
    } catch {
      return res.status(404).json({ ok: false, error: 'Not found' });
    }

    const fileSize = stat.size;
    const contentType = getMimeType(targetPath);
    const rangeHeader = req.headers.range;

    res.setHeader('Content-Type', contentType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('X-Accel-Buffering', 'no');

    const pipeSafely = (readStream) => {
      const onClose = () => {
        if (!res.writableEnded) {
          readStream.destroy();
        }
      };
      res.once('close', onClose);
      readStream.on('error', (err) => {
        res.off('close', onClose);
        if (!res.headersSent) {
          res.status(err && err.code === 'ENOENT' ? 404 : 500).json({
            ok: false,
            error: 'Stream read failed',
          });
        } else if (!res.writableEnded) {
          res.destroy();
        }
      });
      readStream.on('end', () => {
        res.off('close', onClose);
      });
      return readStream.pipe(res);
    };

    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
      if (!match || (match[1] === '' && match[2] === '') || fileSize === 0) {
        res.setHeader('Content-Range', `bytes */${fileSize}`);
        return res.status(416).end();
      }

      let start;
      let end;
      if (match[1] === '') {
        // Suffix range: bytes=-N
        const suffixLen = parseInt(match[2], 10);
        if (Number.isNaN(suffixLen) || suffixLen <= 0) {
          res.setHeader('Content-Range', `bytes */${fileSize}`);
          return res.status(416).end();
        }
        start = Math.max(0, fileSize - suffixLen);
        end = fileSize - 1;
      } else {
        start = parseInt(match[1], 10);
        end = match[2] ? Math.min(parseInt(match[2], 10), fileSize - 1) : fileSize - 1;
      }

      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start < 0 || start >= fileSize) {
        res.setHeader('Content-Range', `bytes */${fileSize}`);
        return res.status(416).end();
      }

      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
      res.setHeader('Content-Length', end - start + 1);
      if (req.method === 'HEAD') return res.end();
      return pipeSafely(fs.createReadStream(targetPath, { start, end }));
    }

    res.status(200);
    res.setHeader('Content-Length', fileSize);
    if (req.method === 'HEAD') return res.end();
    return pipeSafely(fs.createReadStream(targetPath));
  });

  // DELETE /files/* — Idempotent file delete (200 OK even if ENOENT)
  router.delete('/files/*', async (req, res) => {
    const { rootDir } = resolveRuntime();
    const targetPath = resolveSafePath(rootDir, req.params[0]);
    if (!targetPath) {
      return res.status(400).json({ ok: false, error: 'Invalid file path' });
    }

    try {
      await fs.promises.unlink(targetPath);
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        return res.status(500).json({ ok: false, error: err.message || 'Delete failed' });
      }
    }
    return res.status(200).json({ ok: true });
  });

  return router;
}

module.exports = { createHomeNodeRoutes };
