/**
 * LAYERED RUNTIME CONFIG STORE (`.env` Defaults + Persistent Dashboard Overrides)
 *
 * Precedence: `data/runtime-config.json` override -> `.env` startup value -> built-in default.
 * Atomic writes (temp file + rename) ensure zero corruption on crashes, and saving applies
 * changes into the live `config` object + S3 runtime + transcode queue immediately without
 * restarting the Docker container.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

const RUNTIME_CONFIG_FILENAME = 'runtime-config.json';

const EDITABLE_KEYS = [
  'clientGatewayUrl',
  'clientFallbackGatewayUrls',
  'storageMode',
  'directNodeMedia',
  'homeNodeUrl',
  'homeNodeApiKey',
  'hybridPrimaryTarget',
  'hybridFallbackToS3',
  's3Endpoint',
  's3Region',
  's3Bucket',
  's3ForcePathStyle',
  's3StreamProxy',
  's3ConfirmVerifyMode',
  'defaultUserQuotaBytes',
  'maxUploadBytes',
  'transcodeConcurrency',
  's3AccessKeyId',
  's3SecretAccessKey',
];

const SECRET_KEYS = new Set(['s3AccessKeyId', 's3SecretAccessKey', 'homeNodeApiKey']);

function maskKeyPreview(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.length <= 4) return '••••';
  return `••••${s.slice(-4)}`;
}

function validateHttpsUrl(raw, fieldName) {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${fieldName} must be a valid https:// URL.`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`${fieldName} must use https://.`);
  }
  return trimmed;
}

function validateHttpOrHttpsUrl(raw, fieldName) {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${fieldName} must be a valid http:// or https:// URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${fieldName} must use http:// or https://.`);
  }
  return trimmed;
}

function parseFallbackUrls(raw) {
  const list = Array.isArray(raw)
    ? raw
    : String(raw || '')
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
  const out = [];
  for (const item of list) {
    const clean = validateHttpsUrl(item, 'clientFallbackGatewayUrls');
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

function parseStrictBoolean(raw, fieldName) {
  if (typeof raw === 'boolean') return raw;
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'yes') return true;
  if (s === 'false' || s === '0' || s === 'no') return false;
  throw new Error(`${fieldName} must be a boolean.`);
}

function snapshotBaseConfig(config) {
  const vt = config.videoTranscode || {};
  const defaultTranscodeConc =
    Number(vt.proxyQueueConcurrency) ||
    Number(vt.ffmpegConcurrency) ||
    (vt.hwaccel === 'nvenc' ? 3 : 1);

  return {
    clientGatewayUrl: String(config.clientGatewayUrl || ''),
    clientFallbackGatewayUrls: Array.isArray(config.clientFallbackGatewayUrls)
      ? [...config.clientFallbackGatewayUrls]
      : [],
    storageMode: String(config.storageMode || 's3'),
    directNodeMedia: Boolean(config.directNodeMedia),
    homeNodeUrl: String((config.homeNode && config.homeNode.url) || ''),
    homeNodeApiKey: String((config.homeNode && config.homeNode.apiKey) || ''),
    hybridPrimaryTarget: String(config.hybridPrimaryTarget || 'home_node'),
    hybridFallbackToS3: config.hybridFallbackToS3 !== false,
    s3Endpoint: String((config.s3 && config.s3.endpoint) || ''),
    s3Region: String((config.s3 && config.s3.region) || 'us-east-1'),
    s3Bucket: String((config.s3 && config.s3.bucket) || ''),
    s3ForcePathStyle: Boolean(!config.s3 || config.s3.forcePathStyle !== false),
    s3StreamProxy: Boolean(!config.s3 || config.s3.streamProxy !== false),
    s3ConfirmVerifyMode: String((config.s3 && config.s3.confirmVerifyMode) || 'head'),
    s3AccessKeyId: String((config.s3 && config.s3.accessKeyId) || ''),
    s3SecretAccessKey: String((config.s3 && config.s3.secretAccessKey) || ''),
    defaultUserQuotaBytes: Math.max(0, Number(config.freeTierQuotaBytes) || 0),
    maxUploadBytes: Math.max(10 * 1024 * 1024, Number(config.maxFileSizeBytes) || 50000 * 1024 * 1024),
    transcodeConcurrency: Math.min(8, Math.max(1, Math.floor(defaultTranscodeConc))),
    rawProxyQueueConcurrency: Number(vt.proxyQueueConcurrency) || 0,
    rawFfmpegConcurrency: Number(vt.ffmpegConcurrency) || 0,
  };
}

class RuntimeConfigService {
  constructor({ config, onConfigApplied = null }) {
    this.config = config;
    this.onConfigApplied = onConfigApplied;
    this.filePath = path.join(config.dataDir, RUNTIME_CONFIG_FILENAME);
    this.base = snapshotBaseConfig(config);
    this.overrides = {};
  }

  async init() {
    await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
    if (fs.existsSync(this.filePath)) {
      try {
        const raw = await fsp.readFile(this.filePath, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const clean = {};
          for (const key of EDITABLE_KEYS) {
            if (Object.prototype.hasOwnProperty.call(parsed, key)) {
              clean[key] = parsed[key];
            }
          }
          this.overrides = clean;
        }
      } catch {
        this.overrides = {};
      }
    }
    this._applyToLiveConfig();
  }

  _hasOverride(key) {
    return Object.prototype.hasOwnProperty.call(this.overrides, key);
  }

  _effectiveValue(key) {
    return this._hasOverride(key) ? this.overrides[key] : this.base[key];
  }

  _applyToLiveConfig() {
    this.config.clientGatewayUrl = String(this._effectiveValue('clientGatewayUrl') || '');
    this.config.clientFallbackGatewayUrls = Array.isArray(this._effectiveValue('clientFallbackGatewayUrls'))
      ? [...this._effectiveValue('clientFallbackGatewayUrls')]
      : [];

    this.config.storageMode = String(this._effectiveValue('storageMode') || 's3');
    this.config.directNodeMedia = Boolean(this._effectiveValue('directNodeMedia'));
    if (!this.config.homeNode) this.config.homeNode = {};
    this.config.homeNode.url = String(this._effectiveValue('homeNodeUrl') || '');
    this.config.homeNode.apiKey = String(this._effectiveValue('homeNodeApiKey') || '');
    this.config.hybridPrimaryTarget = String(this._effectiveValue('hybridPrimaryTarget') || 'home_node');
    this.config.hybridFallbackToS3 = Boolean(this._effectiveValue('hybridFallbackToS3'));

    if (!this.config.s3) this.config.s3 = {};
    this.config.s3.endpoint = String(this._effectiveValue('s3Endpoint') || '');
    this.config.s3.region = String(this._effectiveValue('s3Region') || 'us-east-1');
    this.config.s3.bucket = String(this._effectiveValue('s3Bucket') || '');
    this.config.s3.forcePathStyle = Boolean(this._effectiveValue('s3ForcePathStyle'));
    this.config.s3.streamProxy = Boolean(this._effectiveValue('s3StreamProxy'));
    this.config.s3.confirmVerifyMode = String(this._effectiveValue('s3ConfirmVerifyMode') || 'head');
    this.config.s3.accessKeyId = String(this._effectiveValue('s3AccessKeyId') || '');
    this.config.s3.secretAccessKey = String(this._effectiveValue('s3SecretAccessKey') || '');

    this.config.freeTierQuotaBytes = Math.max(0, Number(this._effectiveValue('defaultUserQuotaBytes')) || 0);
    this.config.maxFileSizeBytes = Math.max(
      10 * 1024 * 1024,
      Number(this._effectiveValue('maxUploadBytes')) || 50000 * 1024 * 1024
    );

    if (!this.config.videoTranscode) this.config.videoTranscode = {};
    if (this._hasOverride('transcodeConcurrency')) {
      const conc = Math.min(8, Math.max(1, Math.floor(Number(this.overrides.transcodeConcurrency) || 1)));
      this.config.videoTranscode.proxyQueueConcurrency = conc;
      this.config.videoTranscode.ffmpegConcurrency = conc;
    } else {
      this.config.videoTranscode.proxyQueueConcurrency = this.base.rawProxyQueueConcurrency;
      this.config.videoTranscode.ffmpegConcurrency = this.base.rawFfmpegConcurrency;
    }

    if (typeof this.onConfigApplied === 'function') {
      this.onConfigApplied(this.config);
    }
  }

  async _persistAtomic() {
    await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const payload = JSON.stringify(this.overrides, null, 2);
    await fsp.writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    await fsp.rename(tmpPath, this.filePath);
  }

  validateAndNormalizePatch(patch = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('Config payload must be a JSON object.');
    }

    const normalized = {};
    const resets = [];

    for (const [key, rawVal] of Object.entries(patch)) {
      if (!EDITABLE_KEYS.includes(key)) continue;

      if (rawVal === null) {
        resets.push(key);
        continue;
      }

      switch (key) {
        case 'clientGatewayUrl':
          normalized.clientGatewayUrl = validateHttpsUrl(rawVal, 'clientGatewayUrl');
          break;
        case 'clientFallbackGatewayUrls':
          normalized.clientFallbackGatewayUrls = parseFallbackUrls(rawVal);
          break;
        case 'storageMode': {
          const mode = String(rawVal || '').trim().toLowerCase();
          if (mode !== 's3' && mode !== 'home_node' && mode !== 'hybrid') {
            throw new Error('storageMode must be "s3", "home_node", or "hybrid".');
          }
          normalized.storageMode = mode;
          break;
        }
        case 'directNodeMedia':
          normalized.directNodeMedia = parseStrictBoolean(rawVal, 'directNodeMedia');
          break;
        case 'homeNodeUrl':
          normalized.homeNodeUrl = validateHttpOrHttpsUrl(rawVal, 'homeNodeUrl');
          break;
        case 'homeNodeApiKey': {
          const trimmed = String(rawVal || '').trim();
          if (trimmed) normalized.homeNodeApiKey = trimmed;
          break;
        }
        case 'hybridPrimaryTarget': {
          const target = String(rawVal || '').trim().toLowerCase();
          if (target !== 'home_node' && target !== 's3') {
            throw new Error('hybridPrimaryTarget must be "home_node" or "s3".');
          }
          normalized.hybridPrimaryTarget = target;
          break;
        }
        case 'hybridFallbackToS3':
          normalized.hybridFallbackToS3 = parseStrictBoolean(rawVal, 'hybridFallbackToS3');
          break;
        case 's3Endpoint':
          normalized.s3Endpoint = validateHttpsUrl(rawVal, 's3Endpoint');
          break;
        case 's3Region': {
          const region = String(rawVal || '').trim();
          if (!region) throw new Error('s3Region cannot be empty.');
          normalized.s3Region = region;
          break;
        }
        case 's3Bucket':
          normalized.s3Bucket = String(rawVal || '').trim();
          break;
        case 's3ForcePathStyle':
          normalized.s3ForcePathStyle = parseStrictBoolean(rawVal, 's3ForcePathStyle');
          break;
        case 's3StreamProxy':
          normalized.s3StreamProxy = parseStrictBoolean(rawVal, 's3StreamProxy');
          break;
        case 's3ConfirmVerifyMode': {
          const mode = String(rawVal || '').trim().toLowerCase();
          if (mode !== 'head' && mode !== 'stream') {
            throw new Error('s3ConfirmVerifyMode must be "head" or "stream".');
          }
          normalized.s3ConfirmVerifyMode = mode;
          break;
        }
        case 'defaultUserQuotaBytes': {
          const num = Number(rawVal);
          if (!Number.isFinite(num) || num < 0) {
            throw new Error('defaultUserQuotaBytes must be a non-negative number.');
          }
          normalized.defaultUserQuotaBytes = Math.round(num);
          break;
        }
        case 'maxUploadBytes': {
          const num = Number(rawVal);
          const minBytes = 10 * 1024 * 1024;
          if (!Number.isFinite(num) || num < minBytes) {
            throw new Error('maxUploadBytes must be at least 10 MB.');
          }
          normalized.maxUploadBytes = Math.round(num);
          break;
        }
        case 'transcodeConcurrency': {
          const num = Math.floor(Number(rawVal));
          if (!Number.isFinite(num) || num < 1 || num > 8) {
            throw new Error('transcodeConcurrency must be an integer between 1 and 8.');
          }
          normalized.transcodeConcurrency = num;
          break;
        }
        case 's3AccessKeyId': {
          const trimmed = String(rawVal || '').trim();
          if (trimmed) normalized.s3AccessKeyId = trimmed;
          break;
        }
        case 's3SecretAccessKey': {
          const trimmed = String(rawVal || '').trim();
          if (trimmed) normalized.s3SecretAccessKey = trimmed;
          break;
        }
        default:
          break;
      }
    }

    return { normalized, resets };
  }

  async update(patch = {}) {
    const { normalized, resets } = this.validateAndNormalizePatch(patch);
    for (const key of resets) {
      delete this.overrides[key];
    }
    for (const [key, val] of Object.entries(normalized)) {
      this.overrides[key] = val;
    }
    await this._persistAtomic();
    this._applyToLiveConfig();
    return this.getEffectiveConfig();
  }

  async reset(keys = null) {
    if (Array.isArray(keys) && keys.length > 0) {
      for (const key of keys) {
        if (EDITABLE_KEYS.includes(key)) {
          delete this.overrides[key];
        }
      }
    } else if (typeof keys === 'string' && keys.trim()) {
      const k = keys.trim();
      if (EDITABLE_KEYS.includes(k)) {
        delete this.overrides[k];
      }
    } else {
      this.overrides = {};
    }
    await this._persistAtomic();
    this._applyToLiveConfig();
    return this.getEffectiveConfig();
  }

  /**
   * Returns sanitized effective config + per-key source metadata (`env` vs `override`).
   * NEVER leaks raw S3 access or secret keys.
   */
  getEffectiveConfig() {
    const values = {
      clientGatewayUrl: this.config.clientGatewayUrl || '',
      clientFallbackGatewayUrls: Array.isArray(this.config.clientFallbackGatewayUrls)
        ? [...this.config.clientFallbackGatewayUrls]
        : [],
      storageMode: this.config.storageMode || 's3',
      directNodeMedia: Boolean(this.config.directNodeMedia),
      homeNodeUrl: (this.config.homeNode && this.config.homeNode.url) || '',
      hasHomeNodeApiKey: Boolean(this.config.homeNode && this.config.homeNode.apiKey),
      homeNodeApiKeyPreview: maskKeyPreview(this.config.homeNode && this.config.homeNode.apiKey),
      hybridPrimaryTarget: this.config.hybridPrimaryTarget || 'home_node',
      hybridFallbackToS3: this.config.hybridFallbackToS3 !== false,
      s3Endpoint: (this.config.s3 && this.config.s3.endpoint) || '',
      s3Region: (this.config.s3 && this.config.s3.region) || 'us-east-1',
      s3Bucket: (this.config.s3 && this.config.s3.bucket) || '',
      s3ForcePathStyle: Boolean(!this.config.s3 || this.config.s3.forcePathStyle !== false),
      s3StreamProxy: Boolean(!this.config.s3 || this.config.s3.streamProxy !== false),
      s3ConfirmVerifyMode: (this.config.s3 && this.config.s3.confirmVerifyMode) || 'head',
      defaultUserQuotaBytes: Math.max(0, Number(this.config.freeTierQuotaBytes) || 0),
      maxUploadBytes: Math.max(0, Number(this.config.maxFileSizeBytes) || 0),
      transcodeConcurrency: Math.min(
        8,
        Math.max(
          1,
          Number(this.config.videoTranscode && this.config.videoTranscode.proxyQueueConcurrency) || 1
        )
      ),
      hasAccessKey: Boolean(this.config.s3 && this.config.s3.accessKeyId),
      accessKeyPreview: maskKeyPreview(this.config.s3 && this.config.s3.accessKeyId),
      hasSecretKey: Boolean(this.config.s3 && this.config.s3.secretAccessKey),
    };

    const sources = {};
    for (const key of EDITABLE_KEYS) {
      if (SECRET_KEYS.has(key)) continue;
      sources[key] = this._hasOverride(key) ? 'override' : 'env';
    }
    sources.s3Credentials =
      this._hasOverride('s3AccessKeyId') || this._hasOverride('s3SecretAccessKey')
        ? 'override'
        : 'env';
    sources.homeNodeApiKey = this._hasOverride('homeNodeApiKey') ? 'override' : 'env';

    const envDefaults = {};
    for (const key of EDITABLE_KEYS) {
      if (SECRET_KEYS.has(key)) continue;
      envDefaults[key] = Array.isArray(this.base[key]) ? [...this.base[key]] : this.base[key];
    }

    return {
      values,
      sources,
      envDefaults,
      overrideCount: Object.keys(this.overrides).length,
      overrideKeys: Object.keys(this.overrides).filter((k) => !SECRET_KEYS.has(k)),
    };
  }
}

module.exports = {
  RuntimeConfigService,
  EDITABLE_KEYS,
  maskKeyPreview,
  validateHttpsUrl,
  validateHttpOrHttpsUrl,
};
