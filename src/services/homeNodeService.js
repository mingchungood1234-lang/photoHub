/**
 * HOME STORAGE NODE SERVICE (Tailscale / VPN Proxied Storage + Cached Health)
 *
 * Allows the VPS Gateway to transparently stream uploads (`PUT`), downloads (`GET` with HTTP
 * `Range` pass-through), and permanent deletions (`DELETE`) to an internal Home Storage Node
 * (e.g., `http://100.104.10.46:3000`) authenticated with `X-Node-Key`.
 *
 * Security: `HOME_NODE_URL` and `HOME_NODE_API_KEY` are strictly server-only and NEVER
 * exposed to regular mobile/web clients.
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const crypto = require('crypto');
const { Transform } = require('stream');
const { canUseHomeNode } = require('../config/env');

const HEALTH_CACHE_TTL_MS = 15_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 1_500;
const EPHEMERAL_PUT_SECRET = crypto.randomBytes(32).toString('hex');

const healthCache = new Map();

function normalizeBaseUrl(raw) {
  return String(raw || '').trim().replace(/\/+$/, '');
}

function getHomeNodeSettings(configOrObj) {
  if (!configOrObj || typeof configOrObj !== 'object') {
    return { url: '', apiKey: '' };
  }
  if (configOrObj.homeNode && typeof configOrObj.homeNode === 'object') {
    return {
      url: normalizeBaseUrl(configOrObj.homeNode.url),
      apiKey: String(configOrObj.homeNode.apiKey || '').trim(),
    };
  }
  return {
    url: normalizeBaseUrl(configOrObj.url || configOrObj.homeNodeUrl),
    apiKey: String(configOrObj.apiKey || configOrObj.homeNodeApiKey || '').trim(),
  };
}

function isHomeNodeConfigured(configOrObj) {
  const { url } = getHomeNodeSettings(configOrObj);
  return Boolean(url);
}

function resetHomeNodeHealthCache() {
  healthCache.clear();
}

function normalizeHomeNodePath(userFolder, rawPath) {
  const cleanFolder = String(userFolder || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\/+/g, '/');

  let cleanPath = String(rawPath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\/+/g, '/');

  if (!cleanPath) return '';

  if (cleanFolder) {
    // Strip any accidental repeated `<folder>/<folder>/...` prefix down to a single `<folder>/`
    const doublePrefix = `${cleanFolder}/${cleanFolder}/`;
    while (cleanPath.startsWith(doublePrefix)) {
      cleanPath = cleanPath.slice(cleanFolder.length + 1);
    }
    if (cleanPath !== cleanFolder && !cleanPath.startsWith(`${cleanFolder}/`)) {
      cleanPath = `${cleanFolder}/${cleanPath}`;
    }
  }
  return cleanPath;
}

function buildHomeNodeCandidatePaths(userFolder, { nodePath = '', relativePath = '' } = {}) {
  const candidates = [];
  const add = (p) => {
    const clean = String(p || '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\/+|\/+$/g, '')
      .replace(/\/+/g, '/');
    if (clean && !candidates.includes(clean)) {
      candidates.push(clean);
    }
  };
  if (nodePath) {
    add(normalizeHomeNodePath(userFolder, nodePath));
    add(nodePath);
  }
  if (relativePath) {
    add(normalizeHomeNodePath(userFolder, relativePath));
    add(relativePath);
  }
  return candidates;
}

function buildDeviceProxyPath(userFolder, hash, ext = '.jpg') {
  const cleanHash = String(hash || '').trim().toLowerCase().replace(/[^a-f0-9]/g, '');
  if (!cleanHash || cleanHash.length < 4) return '';
  let cleanExt = String(ext || '.jpg').trim().toLowerCase();
  if (!cleanExt.startsWith('.')) cleanExt = `.${cleanExt}`;
  cleanExt = cleanExt.replace(/[^.a-z0-9]/g, '') || '.jpg';
  const rel = `.device-proxies/${cleanHash.slice(0, 2)}/${cleanHash}${cleanExt}`;
  return normalizeHomeNodePath(userFolder, rel);
}

function createHomeNodeOfflineError(message = 'Home storage node is offline and S3 fallback is disabled.') {
  const err = new Error(message);
  err.statusCode = 503;
  err.code = 'HOME_NODE_OFFLINE';
  return err;
}

function buildHomeNodeFileUrl(baseUrl, nodePath, userFolder = '') {
  const cleanBase = normalizeBaseUrl(baseUrl);
  const canonical = userFolder ? normalizeHomeNodePath(userFolder, nodePath) : String(nodePath || '');
  const encodedPath = canonical
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `${cleanBase}/files/${encodedPath}`;
}

/**
 * Probes whether a file exists on `${HOME_NODE_URL}/files/${nodePath}` using `GET` + `Range: bytes=0-0`.
 */
async function probeHomeNodeFile({ config, nodePath, userFolder = '', timeoutMs = 3_000 }) {
  const { url, apiKey } = getHomeNodeSettings(config);
  if (!url || !nodePath) return false;
  const targetUrl = buildHomeNodeFileUrl(url, nodePath, userFolder);
  const parsed = new URL(targetUrl);
  const transport = parsed.protocol === 'https:' ? https : http;
  const headers = { Range: 'bytes=0-0' };
  if (apiKey) headers['X-Node-Key'] = apiKey;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const req = transport.request(parsed, { method: 'GET', headers, timeout: timeoutMs }, (res) => {
      res.resume();
      finish(res.statusCode === 200 || res.statusCode === 206);
    });
    req.on('timeout', () => {
      req.destroy();
      finish(false);
    });
    req.on('error', () => finish(false));
    req.end();
  });
}

/**
 * Lightweight cached health check (`GET ${HOME_NODE_URL}/api/health`, 1500ms timeout, 15s cache).
 */
async function checkHomeNodeHealth(configOrObj, { force = false, timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS } = {}) {
  const { url, apiKey } = getHomeNodeSettings(configOrObj);
  if (!url) {
    return {
      configured: false,
      online: false,
      latencyMs: null,
      checkedAt: new Date().toISOString(),
      error: 'HOME_NODE_URL is not configured.',
      cached: false,
    };
  }

  const now = Date.now();
  const cached = healthCache.get(url);
  if (!force && cached && cached.expiresAt > now) {
    return { ...cached.result, cached: true };
  }

  const startedAt = Date.now();
  const targetUrl = `${url}/api/health`;
  const headers = {};
  if (apiKey) headers['X-Node-Key'] = apiKey;

  const result = await new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch (err) {
      return resolve({
        configured: true,
        online: false,
        latencyMs: null,
        checkedAt: new Date().toISOString(),
        error: `Invalid HOME_NODE_URL: ${err.message}`,
        cached: false,
      });
    }

    const transport = parsed.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      resolve(payload);
    };

    const req = transport.request(
      parsed,
      { method: 'GET', headers, timeout: timeoutMs },
      (res) => {
        res.resume();
        const latencyMs = Math.max(0, Date.now() - startedAt);
        const ok = res.statusCode >= 200 && res.statusCode < 300;
        finish({
          configured: true,
          online: ok,
          statusCode: res.statusCode,
          latencyMs,
          checkedAt: new Date().toISOString(),
          error: ok ? null : `Home node returned HTTP ${res.statusCode}`,
          cached: false,
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Timed out after ${timeoutMs}ms`));
    });
    req.on('error', (err) => {
      finish({
        configured: true,
        online: false,
        latencyMs: null,
        checkedAt: new Date().toISOString(),
        error: (err && err.message) || 'Connection failed',
        cached: false,
      });
    });
    req.end();
  });

  healthCache.set(url, {
    result,
    expiresAt: Date.now() + HEALTH_CACHE_TTL_MS,
  });
  return result;
}

/**
 * Resolves the active upload backend ('s3' | 'home_node') based on `HOME_NODE_ALLOWED_USERS`,
 * `STORAGE_MODE`, `HYBRID_PRIMARY_TARGET`, `HYBRID_FALLBACK_TO_S3`, and cached Home Node health.
 *
 * Fail-closed: any user not in `HOME_NODE_ALLOWED_USERS` is ALWAYS forced to `'s3'`.
 */
async function resolveUploadBackend(config, { user = null, s3Available = false, forceHealth = false, context = 'upload' } = {}) {
  const mode = String((config && config.storageMode) || 's3').trim().toLowerCase();
  const userId =
    (user && (user.email || user.userEmail || user.sub || user.id || user.folderName)) || 'anonymous';
  const emit = (decision) => {
    const onlinePart =
      decision.online !== undefined
        ? ` online=${decision.online}${decision.health && decision.health.latencyMs !== null && decision.health.latencyMs !== undefined ? ` latencyMs=${decision.health.latencyMs}` : ''}${decision.health && decision.health.error ? ` healthError=${JSON.stringify(decision.health.error)}` : ''}`
        : '';
    console.log(
      `[HybridStorage] route=${context} user=${userId} mode=${mode} -> backend=${decision.backend} reason=${decision.reason}${onlinePart}`
    );
    return decision;
  };

  if (!canUseHomeNode(user, config)) {
    return emit({ backend: 's3', mode, reason: 'user_not_in_home_node_allowlist' });
  }

  const homeConfigured = isHomeNodeConfigured(config);

  if (mode === 's3') {
    return emit({ backend: 's3', mode, reason: 'storage_mode_s3' });
  }

  if (mode === 'home_node') {
    if (!homeConfigured) {
      return emit({
        backend: 'home_node',
        mode,
        online: false,
        reason: 'home_node_unconfigured',
        error: 'HOME_NODE_URL is not configured.',
      });
    }
    const health = await checkHomeNodeHealth(config, { force: forceHealth });
    return emit({
      backend: 'home_node',
      mode,
      online: health.online,
      health,
      reason: health.online ? 'storage_mode_home_node' : 'home_node_offline',
    });
  }

  // Hybrid mode
  const primary =
    config && config.directNodeMedia === true
      ? 'home_node'
      : String((config && config.hybridPrimaryTarget) || 'home_node').trim().toLowerCase() === 's3'
        ? 's3'
        : 'home_node';
  const fallbackToS3 = !config || config.hybridFallbackToS3 !== false;

  if (primary === 's3') {
    if (s3Available) {
      return emit({ backend: 's3', mode, reason: 'hybrid_primary_s3' });
    }
    if (homeConfigured) {
      const health = await checkHomeNodeHealth(config, { force: forceHealth });
      if (health.online) {
        return emit({ backend: 'home_node', mode, online: true, health, reason: 'hybrid_fallback_home_node' });
      }
      return emit({ backend: 's3', mode, online: false, health, reason: 'hybrid_s3_unconfigured_home_offline' });
    }
    return emit({ backend: 's3', mode, reason: 'hybrid_primary_s3' });
  }

  // Hybrid primary = home_node
  if (homeConfigured) {
    const health = await checkHomeNodeHealth(config, { force: forceHealth });
    if (health.online) {
      return emit({ backend: 'home_node', mode, online: true, health, reason: 'hybrid_primary_home_node' });
    }
    if (fallbackToS3 && s3Available) {
      return emit({ backend: 's3', mode, online: false, health, reason: 'hybrid_fallback_s3' });
    }
    return emit({ backend: 'home_node', mode, online: false, health, reason: 'home_node_offline_no_fallback' });
  }

  if (fallbackToS3 && s3Available) {
    return emit({ backend: 's3', mode, online: false, reason: 'hybrid_fallback_s3_unconfigured' });
  }
  return emit({ backend: 'home_node', mode, online: false, reason: 'home_node_unconfigured' });
}

/**
 * Streams an incoming HTTP body directly to `${HOME_NODE_URL}/files/${nodePath}` via `PUT`
 * without buffering the file in RAM, while calculating live SHA-256 and byte length.
 */
async function putStreamToHomeNode({
  config,
  nodePath,
  userFolder = '',
  readableStream,
  contentLength = null,
  contentType = 'application/octet-stream',
  expectedHash = '',
  maxBytes = 0,
  timeoutMs = 10 * 60 * 1000,
}) {
  const { url, apiKey } = getHomeNodeSettings(config);
  if (!url) {
    const err = new Error('HOME_NODE_URL is not configured.');
    err.statusCode = 503;
    throw err;
  }

  const canonicalPath = userFolder ? normalizeHomeNodePath(userFolder, nodePath) : normalizeHomeNodePath('', nodePath);
  const targetUrl = buildHomeNodeFileUrl(url, canonicalPath);
  const parsed = new URL(targetUrl);
  const transport = parsed.protocol === 'https:' ? https : http;

  const headers = {
    'Content-Type': contentType || 'application/octet-stream',
  };
  if (apiKey) headers['X-Node-Key'] = apiKey;
  if (expectedHash) headers['X-File-Sha256'] = String(expectedHash).trim().toLowerCase();
  if (Number.isFinite(Number(contentLength)) && Number(contentLength) >= 0) {
    headers['Content-Length'] = String(Math.floor(Number(contentLength)));
  }

  const hasher = crypto.createHash('sha256');
  let bytesStreamed = 0;

  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const succeed = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    const upReq = transport.request(
      parsed,
      { method: 'PUT', headers, timeout: timeoutMs },
      (upRes) => {
        const chunks = [];
        upRes.on('data', (c) => {
          if (chunks.length < 32) chunks.push(c);
        });
        upRes.on('end', () => {
          const rawBody = Buffer.concat(chunks).toString('utf8');
          if (upRes.statusCode >= 200 && upRes.statusCode < 300) {
            succeed({
              statusCode: upRes.statusCode,
              sha256: hasher.digest('hex'),
              size: bytesStreamed,
              nodePath,
              responseBody: rawBody,
            });
          } else {
            const err = new Error(`Home node PUT failed with HTTP ${upRes.statusCode}: ${rawBody.slice(0, 200)}`);
            err.statusCode = upRes.statusCode === 401 || upRes.statusCode === 403 ? 502 : upRes.statusCode || 502;
            console.warn(`[HybridStorage] PUT ${nodePath} failed: HTTP ${upRes.statusCode}`);
            fail(err);
          }
        });
      }
    );

    upReq.on('timeout', () => {
      upReq.destroy(new Error('Home node PUT timed out'));
    });
    upReq.on('error', (err) => {
      err.statusCode = err.statusCode || 502;
      fail(err);
    });

    const meter = new Transform({
      transform(chunk, _enc, cb) {
        bytesStreamed += chunk.length;
        if (maxBytes > 0 && bytesStreamed > maxBytes) {
          const sizeErr = new Error('Uploaded file exceeds maximum upload size.');
          sizeErr.statusCode = 413;
          cb(sizeErr);
          return;
        }
        hasher.update(chunk);
        cb(null, chunk);
      },
    });

    readableStream.on('error', (err) => {
      upReq.destroy(err);
      fail(err);
    });
    meter.on('error', (err) => {
      upReq.destroy(err);
      fail(err);
    });

    readableStream.pipe(meter).pipe(upReq);
  });
}

/**
 * Streams a file from `${HOME_NODE_URL}/files/${nodePath}` through the VPS Gateway to `res`,
 * forwarding `Range`, `Content-Type`, `Content-Length`, `Content-Range`, and `Accept-Ranges`
 * headers so mobile/web video players scrub smoothly.
 */
async function streamFromHomeNode({
  config,
  nodePath,
  userFolder = '',
  fallbackPaths = [],
  onResolvedPath = null,
  req,
  res,
  contentType = 'application/octet-stream',
  contentDisposition = null,
  cacheControl = 'private, max-age=31536000, immutable',
  masterHash = null,
  connectTimeoutMs = 3_000,
}) {
  const { url, apiKey } = getHomeNodeSettings(config);
  if (!url) {
    const err = new Error('HOME_NODE_URL is not configured.');
    err.statusCode = 503;
    throw err;
  }

  const candidateQueue = [];
  const pushCandidate = (p) => {
    const clean = String(p || '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\/+|\/+$/g, '')
      .replace(/\/+/g, '/');
    if (clean && !candidateQueue.includes(clean)) {
      candidateQueue.push(clean);
    }
  };
  if (nodePath) {
    pushCandidate(userFolder ? normalizeHomeNodePath(userFolder, nodePath) : nodePath);
    pushCandidate(nodePath);
  }
  for (const fp of Array.isArray(fallbackPaths) ? fallbackPaths : []) {
    pushCandidate(fp);
  }

  const tryCandidateAt = (idx) => {
    const currentPath = candidateQueue[idx];
    const targetUrl = buildHomeNodeFileUrl(url, currentPath);
    const parsed = new URL(targetUrl);
    const transport = parsed.protocol === 'https:' ? https : http;

    const headers = {};
    if (apiKey) headers['X-Node-Key'] = apiKey;
    if (req && req.headers && req.headers.range) {
      headers.Range = req.headers.range;
    }
    if (req && req.headers && req.headers['if-none-match']) {
      headers['If-None-Match'] = req.headers['if-none-match'];
    }

    const method = req && req.method === 'HEAD' ? 'HEAD' : 'GET';

    return new Promise((resolve, reject) => {
      let settled = false;
      let headersReceived = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve(true);
      };

      const upReq = transport.request(
        parsed,
        { method, headers, timeout: connectTimeoutMs },
        (upRes) => {
          headersReceived = true;
          // Disable the short connect timeout once upstream headers arrive so large 4K video streams don't abort mid-stream
          upReq.setTimeout(0);
          if (upRes.statusCode === 404) {
            upRes.resume();
            if (idx + 1 < candidateQueue.length) {
              return tryCandidateAt(idx + 1).then(() => finish(), (e) => finish(e));
            }
            if (!res.headersSent) {
              res.status(404).json({ success: false, error: 'Photo file not found on home storage node.' });
            }
            return finish();
          }
          if (upRes.statusCode >= 500 || upRes.statusCode === 401 || upRes.statusCode === 403) {
            upRes.resume();
            if (!res.headersSent) {
              res.status(503).json({
                success: false,
                code: 'HOME_NODE_OFFLINE',
                error: `Home storage node returned HTTP ${upRes.statusCode}.`,
              });
            }
            return finish();
          }

          if (typeof onResolvedPath === 'function' && currentPath !== nodePath) {
            Promise.resolve(onResolvedPath(currentPath)).catch(() => {});
          }

          const forwardHeaders = {
            'Content-Type': upRes.headers['content-type'] || contentType || 'application/octet-stream',
            'Accept-Ranges': 'bytes',
            'Cache-Control': cacheControl || 'private, max-age=31536000, immutable',
            'X-Accel-Buffering': 'no',
          };
          if (upRes.headers['content-length']) forwardHeaders['Content-Length'] = upRes.headers['content-length'];
          if (upRes.headers['content-range']) forwardHeaders['Content-Range'] = upRes.headers['content-range'];
          if (upRes.headers.etag) forwardHeaders.ETag = upRes.headers.etag;
          if (contentDisposition) forwardHeaders['Content-Disposition'] = contentDisposition;
          if (masterHash) forwardHeaders['X-Master-Sha256'] = masterHash;
          forwardHeaders['X-Storage-Backend'] = 'home_node';

          res.writeHead(upRes.statusCode || 200, forwardHeaders);
          if (method === 'HEAD') {
            upRes.resume();
            res.end();
            return finish();
          }

          const onClose = () => {
            upReq.destroy();
            upRes.destroy();
            finish();
          };
          res.once('close', onClose);
          upRes.on('error', (err) => {
            res.removeListener('close', onClose);
            finish(err);
          });
          upRes.on('end', () => {
            res.removeListener('close', onClose);
            finish();
          });
          upRes.pipe(res);
        }
      );

      upReq.on('timeout', () => {
        if (!headersReceived) {
          upReq.destroy(new Error(`Home node connect timed out after ${connectTimeoutMs}ms`));
        }
      });
      upReq.on('error', (err) => {
        if (!res.headersSent) {
          res.status(503).json({
            success: false,
            code: 'HOME_NODE_OFFLINE',
            error: `Home storage node unreachable: ${err.message}`,
          });
          return finish();
        }
        return finish(err);
      });
      upReq.end();
    });
  };

  if (candidateQueue.length === 0) {
    if (!res.headersSent) {
      res.status(404).json({ success: false, error: 'Photo file path is missing.' });
    }
    return false;
  }
  return tryCandidateAt(0);
}

/**
 * Fetches a small object from `${HOME_NODE_URL}/files/${nodePath}` into a Buffer
 * (bounded by `maxBytes`, used for micro-thumbnail generation and HEIC/DNG conversion).
 */
async function fetchBufferFromHomeNode({
  config,
  nodePath,
  maxBytes = 25 * 1024 * 1024,
  timeoutMs = 15_000,
}) {
  const { url, apiKey } = getHomeNodeSettings(config);
  if (!url || !nodePath) return null;
  const targetUrl = buildHomeNodeFileUrl(url, nodePath);
  const parsed = new URL(targetUrl);
  const transport = parsed.protocol === 'https:' ? https : http;
  const headers = {};
  if (apiKey) headers['X-Node-Key'] = apiKey;

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };
    const req = transport.request(parsed, { method: 'GET', headers, timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return finish(new Error(`Home node GET returned HTTP ${res.statusCode}`));
      }
      const chunks = [];
      let total = 0;
      res.on('data', (c) => {
        total += c.length;
        if (maxBytes > 0 && total > maxBytes) {
          req.destroy();
          res.destroy();
          finish(new Error('Home node object exceeds maxBytes buffer limit'));
          return;
        }
        chunks.push(c);
      });
      res.on('error', (err) => finish(err));
      res.on('end', () => finish(null, Buffer.concat(chunks)));
    });
    req.on('timeout', () => req.destroy(new Error('Home node GET timed out')));
    req.on('error', (err) => finish(err));
    req.end();
  });
}

/**
 * Streams a file from `${HOME_NODE_URL}/files/${nodePath}` directly to a local file on disk
 * (used by server-side proxy generation for `home_node` masters).
 */
async function downloadHomeNodeToFile({
  config,
  nodePath,
  destPath,
  timeoutMs = 120_000,
}) {
  const { url, apiKey } = getHomeNodeSettings(config);
  if (!url || !nodePath) {
    const err = new Error('HOME_NODE_URL is not configured.');
    err.statusCode = 503;
    throw err;
  }
  const targetUrl = buildHomeNodeFileUrl(url, nodePath);
  const parsed = new URL(targetUrl);
  const transport = parsed.protocol === 'https:' ? https : http;
  const headers = {};
  if (apiKey) headers['X-Node-Key'] = apiKey;

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(destPath);
    };
    const req = transport.request(parsed, { method: 'GET', headers, timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return finish(new Error(`Home node GET failed with HTTP ${res.statusCode}`));
      }
      const ws = fs.createWriteStream(destPath);
      ws.on('finish', () => finish(null));
      ws.on('error', (err) => {
        res.destroy();
        finish(err);
      });
      res.on('error', (err) => {
        ws.destroy();
        finish(err);
      });
      res.pipe(ws);
    });
    req.on('timeout', () => req.destroy(new Error('Home node download timed out')));
    req.on('error', (err) => finish(err));
    req.end();
  });
}

/**
 * Opens a streaming `Readable` from `${HOME_NODE_URL}/files/${nodePath}` (for ZIP exports).
 */
async function createHomeNodeReadStream({ config, nodePath, timeoutMs = 30_000 }) {
  const { url, apiKey } = getHomeNodeSettings(config);
  if (!url || !nodePath) {
    throw new Error('HOME_NODE_URL is not configured.');
  }
  const targetUrl = buildHomeNodeFileUrl(url, nodePath);
  const parsed = new URL(targetUrl);
  const transport = parsed.protocol === 'https:' ? https : http;
  const headers = {};
  if (apiKey) headers['X-Node-Key'] = apiKey;

  return new Promise((resolve, reject) => {
    let settled = false;
    const req = transport.request(parsed, { method: 'GET', headers, timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        if (!settled) {
          settled = true;
          reject(new Error(`Home node stream failed with HTTP ${res.statusCode}`));
        }
        return;
      }
      req.setTimeout(0);
      if (!settled) {
        settled = true;
        resolve(res);
      }
    });
    req.on('timeout', () => req.destroy(new Error('Home node stream timed out')));
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    req.end();
  });
}

/**
 * Deletes a file from `${HOME_NODE_URL}/files/${nodePath}` via `DELETE`.
 */
async function deleteFromHomeNode({ config, nodePath, timeoutMs = 10_000 }) {
  const { url, apiKey } = getHomeNodeSettings(config);
  if (!url || !nodePath) return { deleted: false, skipped: true };

  const targetUrl = buildHomeNodeFileUrl(url, nodePath);
  const parsed = new URL(targetUrl);
  const transport = parsed.protocol === 'https:' ? https : http;
  const headers = {};
  if (apiKey) headers['X-Node-Key'] = apiKey;

  return new Promise((resolve, reject) => {
    const req = transport.request(
      parsed,
      { method: 'DELETE', headers, timeout: timeoutMs },
      (res) => {
        res.resume();
        if ((res.statusCode >= 200 && res.statusCode < 300) || res.statusCode === 404) {
          resolve({ deleted: true, statusCode: res.statusCode });
        } else {
          const err = new Error(`Home node DELETE failed with HTTP ${res.statusCode}`);
          err.statusCode = res.statusCode;
          reject(err);
        }
      }
    );
    req.on('timeout', () => req.destroy(new Error('Home node DELETE timed out')));
    req.on('error', reject);
    req.end();
  });
}

function getGatewayPutSecret(config) {
  return String((config && config.authSessionSecret) || EPHEMERAL_PUT_SECRET);
}

function createGatewayPutToken(payload, config) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getGatewayPutSecret(config))
    .update(body)
    .digest('base64url');
  return `${body}.${sig}`;
}

function verifyGatewayPutToken(token, config) {
  const raw = String(token || '').trim();
  const dotIdx = raw.indexOf('.');
  if (dotIdx <= 0) return null;
  const body = raw.slice(0, dotIdx);
  const sig = raw.slice(dotIdx + 1);
  const expected = crypto
    .createHmac('sha256', getGatewayPutSecret(config))
    .update(body)
    .digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.exp && Date.now() > Number(parsed.exp)) return null;
    return parsed;
  } catch {
    return null;
  }
}

module.exports = {
  HEALTH_CACHE_TTL_MS,
  DEFAULT_HEALTH_TIMEOUT_MS,
  canUseHomeNode,
  getHomeNodeSettings,
  isHomeNodeConfigured,
  resetHomeNodeHealthCache,
  normalizeHomeNodePath,
  buildDeviceProxyPath,
  createHomeNodeOfflineError,
  buildHomeNodeCandidatePaths,
  buildHomeNodeFileUrl,
  probeHomeNodeFile,
  checkHomeNodeHealth,
  resolveUploadBackend,
  putStreamToHomeNode,
  streamFromHomeNode,
  fetchBufferFromHomeNode,
  downloadHomeNodeToFile,
  createHomeNodeReadStream,
  deleteFromHomeNode,
  createGatewayPutToken,
  verifyGatewayPutToken,
};
