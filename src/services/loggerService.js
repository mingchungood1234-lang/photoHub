/**
 * STRUCTURED PRODUCTION LOGGER & REQUEST CORRELATION ID MIDDLEWARE
 *
 * Where this belongs: `src/services/loggerService.js`.
 * Used by: `src/app.js` (per-request `X-Request-Id` header + request lifecycle) and `src/server.js`.
 *
 * Supports:
 *   - `LOG_FORMAT=json` (default in `NODE_ENV=production`) for structured log aggregators (Loki, Datadog, CloudWatch).
 *   - `LOG_FORMAT=pretty` (default in dev/test) for clean human-readable console output.
 *   - `LOG_LEVEL=debug|info|warn|error` (default `info`).
 */

const crypto = require('crypto');

const LEVEL_RANK = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function getConfiguredLevel() {
  const raw = String(process.env.LOG_LEVEL || 'info').trim().toLowerCase();
  return LEVEL_RANK[raw] ? raw : 'info';
}

function isJsonLogFormat() {
  const raw = String(process.env.LOG_FORMAT || '').trim().toLowerCase();
  if (raw === 'json') return true;
  if (raw === 'pretty' || raw === 'text') return false;
  return String(process.env.NODE_ENV || '').trim().toLowerCase() === 'production';
}

const MAX_RECENT_ERROR_LOGS = 100;
const recentErrorLogs = [];

function recordErrorLog(entry) {
  recentErrorLogs.unshift(entry);
  if (recentErrorLogs.length > MAX_RECENT_ERROR_LOGS) {
    recentErrorLogs.length = MAX_RECENT_ERROR_LOGS;
  }
}

function getRecentErrorLogs(limit = 50) {
  const n = Math.min(MAX_RECENT_ERROR_LOGS, Math.max(1, Number(limit) || 50));
  return recentErrorLogs.slice(0, n);
}

function clearRecentErrorLogs() {
  recentErrorLogs.length = 0;
}

function emitLog(level, msg, fields = {}) {
  const ts = new Date().toISOString();
  const payload = {
    ts,
    level,
    msg: String(msg || ''),
    ...fields,
  };

  if (level === 'error' || level === 'warn') {
    recordErrorLog(payload);
  }

  const minRank = LEVEL_RANK[getConfiguredLevel()] || LEVEL_RANK.info;
  if ((LEVEL_RANK[level] || 20) < minRank) return;

  const out = isJsonLogFormat()
    ? JSON.stringify(payload)
    : `[${ts}] ${level.toUpperCase()} ${payload.msg}${
        Object.keys(fields).length > 0 ? ` ${JSON.stringify(fields)}` : ''
      }`;

  if (level === 'error') {
    console.error(out);
  } else if (level === 'warn') {
    console.warn(out);
  } else {
    console.log(out);
  }
}

const logger = {
  debug: (msg, fields) => emitLog('debug', msg, fields),
  info: (msg, fields) => emitLog('info', msg, fields),
  warn: (msg, fields) => emitLog('warn', msg, fields),
  error: (msg, fields) => emitLog('error', msg, fields),
};

function createRequestIdMiddleware() {
  return function requestIdMiddleware(req, res, next) {
    const incoming = String(req.headers['x-request-id'] || '').trim();
    const safeIncoming =
      incoming && incoming.length <= 64 && /^[a-zA-Z0-9._-]+$/.test(incoming) ? incoming : null;
    const reqId = safeIncoming || crypto.randomBytes(8).toString('hex');
    req.requestId = reqId;
    res.setHeader('X-Request-Id', reqId);
    next();
  };
}

module.exports = {
  logger,
  createRequestIdMiddleware,
  isJsonLogFormat,
  getRecentErrorLogs,
  clearRecentErrorLogs,
};
