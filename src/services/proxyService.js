/**
 * SERVER-SIDE PROXY TRANSCODING SERVICE (`sharp` + `ffmpeg`)
 *
 * Where this belongs: `src/services/proxyService.js` (Service Layer).
 * Called by:
 *   - `src/controllers/proxyController.js` (`generateProxy` -> compresses images/videos on server under `.proxies/`)
 *   - `src/controllers/photoController.js` (`isVideoFilename` -> checks whether a filename is a video)
 * How fallback works: If neither `sharp` nor `ffmpeg` is installed, throws HTTP `501` with
 * `fallbackToClient: true` so the Android/iOS app automatically compresses locally instead.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const {
  isDngFilename,
  isDngSource,
  extractDngEmbeddedJpeg,
} = require('./dngPreviewService');
const { sanitizeStaticJpegProxyBuffer } = require('./motionPhotoService');

let sharpModule = null;
try {
  // Optional dependency; gracefully falls back if unavailable
  sharpModule = require('sharp');
  if (sharpModule && typeof sharpModule.cache === 'function') {
    // Disable libvips file-descriptor cache so deleted/moved files never trigger EBUSY on Windows
    sharpModule.cache(false);
  }
} catch {
  sharpModule = null;
}

const VIDEO_EXTENSIONS = new Set(['.mov', '.mp4', '.m4v', '.3gp', '.avi']);
const HEIC_EXTENSIONS = new Set(['.heic', '.heif', '.avif']);
const NON_BROWSER_IMAGE_EXTENSIONS = new Set(['.heic', '.heif', '.dng', '.tif', '.tiff']);

let cachedFfmpegAvailable = null;
let cachedFfprobeAvailable = null;
let cachedNvencAvailable = null;
let cachedHeifConvertAvailable = null;
let cachedZscaleTonemapAvailable = null;
let cachedDcrawBin = undefined;
let ffmpegProbePromise = null;
let ffprobeProbePromise = null;
let nvencProbePromise = null;
let heifConvertProbePromise = null;
let zscaleTonemapProbePromise = null;
let dcrawProbePromise = null;
const warnedDngSources = new Set();
let transcodeSettings = {
  hwaccel: 'auto', // 'auto' | 'nvenc' | 'cpu'
  nvencPreset: 'p4',
  ffmpegConcurrency: 0, // 0 = auto (3 on NVENC, 1 on CPU)
};

function createConcurrencyGate(getMaxConcurrent) {
  let active = 0;
  const queue = [];
  const resolveLimit = () =>
    Math.max(1, Number(typeof getMaxConcurrent === 'function' ? getMaxConcurrent() : getMaxConcurrent) || 1);

  return async function runLimited(fn) {
    if (active >= resolveLimit()) {
      await new Promise((resolve) => queue.push(resolve));
    }
    active += 1;
    try {
      return await fn();
    } finally {
      active -= 1;
      const limit = resolveLimit();
      if (active < limit && queue.length > 0) {
        const next = queue.shift();
        if (next) next();
      }
    }
  };
}

function getEffectiveFfmpegConcurrency() {
  if (transcodeSettings.ffmpegConcurrency > 0) {
    return transcodeSettings.ffmpegConcurrency;
  }
  return cachedNvencAvailable === true ? 3 : 1;
}

const sharpGate = createConcurrencyGate(2);
const thumbGate = createConcurrencyGate(4);
const heifGate = createConcurrencyGate(3);
const ffmpegGate = createConcurrencyGate(() => getEffectiveFfmpegConcurrency());
const thumbInFlight = new Map(); // cachePath -> Promise<Buffer|null>

function configureProxyService(videoTranscode = {}) {
  if (!videoTranscode || typeof videoTranscode !== 'object') return;
  const prevHwaccel = transcodeSettings.hwaccel;
  if (videoTranscode.hwaccel) {
    transcodeSettings.hwaccel = videoTranscode.hwaccel;
  }
  if (videoTranscode.nvencPreset && /^p[1-7]$/.test(String(videoTranscode.nvencPreset))) {
    transcodeSettings.nvencPreset = String(videoTranscode.nvencPreset);
  }
  if (videoTranscode.ffmpegConcurrency !== undefined) {
    const num = Number(videoTranscode.ffmpegConcurrency);
    transcodeSettings.ffmpegConcurrency = Number.isFinite(num) && num > 0 ? Math.min(8, Math.floor(num)) : 0;
  }
  if (prevHwaccel !== transcodeSettings.hwaccel) {
    cachedNvencAvailable = null;
    nvencProbePromise = null;
  }
}

function isVideoFilename(name = '') {
  return VIDEO_EXTENSIONS.has(path.extname(String(name)).toLowerCase());
}

function isHeicFilename(name = '') {
  return HEIC_EXTENSIONS.has(path.extname(String(name)).toLowerCase());
}

function isNonBrowserImageFilename(name = '') {
  return NON_BROWSER_IMAGE_EXTENSIONS.has(path.extname(String(name)).toLowerCase());
}

/**
 * Shared SSD thumbnail cache directory resolver so `photoController`, `proxyQueueService`,
 * and `storageHygieneService` all read/write/prune the exact same cache path per user folder.
 */
function resolveThumbCacheDir({ dataDir = null, folderName = null, storageDir = '' } = {}) {
  if (dataDir) {
    const safeFolder =
      String(folderName || '_root_')
        .trim()
        .replace(/[^a-zA-Z0-9_-]/g, '_') || '_root_';
    return path.join(dataDir, 'thumb-cache', safeFolder);
  }
  return path.join(storageDir, '.proxies', 'thumbs');
}

async function hasHeifConvert() {
  if (cachedHeifConvertAvailable !== null) {
    return cachedHeifConvertAvailable;
  }
  if (!heifConvertProbePromise) {
    heifConvertProbePromise = new Promise((resolve) => {
      execFile('heif-convert', ['--version'], { timeout: 3000 }, (err) => {
        cachedHeifConvertAvailable = !err;
        heifConvertProbePromise = null;
        resolve(cachedHeifConvertAvailable);
      });
    });
  }
  return heifConvertProbePromise;
}

/**
 * Decodes an iPhone `.HEIC` / `.HEIF` image (including tiled 48MP grids and EXIF rotation)
 * to a clean JPEG Buffer using `heif-convert` (libheif). Uses an isolated temp directory so
 * multi-image/depth auxiliary outputs never leak files.
 */
async function convertHeicFileToJpegBuffer(sourcePath, qualityPercent = 88) {
  if (!sourcePath || !(await hasHeifConvert())) return null;
  const q = Math.min(96, Math.max(40, Math.round(Number(qualityPercent) || 88)));
  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'photohub-heic-'));
  const targetOut = path.join(workDir, 'out.jpg');
  try {
    await heifGate(
      () =>
        new Promise((resolve, reject) => {
          execFile(
            'heif-convert',
            ['-q', String(q), sourcePath, targetOut],
            { timeout: 30000, maxBuffer: 2 * 1024 * 1024 },
            (err, _stdout, stderr) => {
              if (err) {
                reject(new Error(`heif-convert failed: ${stderr ? String(stderr).slice(-200) : err.message}`));
                return;
              }
              resolve();
            }
          );
        })
    );

    const candidates = [
      targetOut,
      path.join(workDir, 'out-1.jpg'),
      path.join(workDir, 'out-0.jpg'),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) {
        const buf = await fsp.readFile(c);
        if (buf && buf.length > 0) return buf;
      }
    }
    const files = (await fsp.readdir(workDir)).filter(
      (f) => /\.jpe?g$/i.test(f) && !/depth|aux|alpha|gain/i.test(f)
    );
    files.sort();
    for (const f of files) {
      const buf = await fsp.readFile(path.join(workDir, f));
      if (buf && buf.length > 0) return buf;
    }
    return null;
  } catch {
    return null;
  } finally {
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function convertHeicBufferToJpegBuffer(buffer, qualityPercent = 88) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || !(await hasHeifConvert())) {
    return null;
  }
  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'photohub-heic-buf-'));
  const inPath = path.join(workDir, 'in.heic');
  try {
    await fsp.writeFile(inPath, buffer);
    return await convertHeicFileToJpegBuffer(inPath, qualityPercent);
  } finally {
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function hasFfmpeg() {
  if (cachedFfmpegAvailable !== null) {
    return cachedFfmpegAvailable;
  }
  if (!ffmpegProbePromise) {
    ffmpegProbePromise = new Promise((resolve) => {
      execFile('ffmpeg', ['-version'], { timeout: 3000 }, (err) => {
        cachedFfmpegAvailable = !err;
        ffmpegProbePromise = null;
        resolve(cachedFfmpegAvailable);
      });
    });
  }
  return ffmpegProbePromise;
}

async function hasFfprobe() {
  if (cachedFfprobeAvailable !== null) {
    return cachedFfprobeAvailable;
  }
  if (!ffprobeProbePromise) {
    ffprobeProbePromise = new Promise((resolve) => {
      execFile('ffprobe', ['-version'], { timeout: 3000 }, (err) => {
        cachedFfprobeAvailable = !err;
        ffprobeProbePromise = null;
        resolve(cachedFfprobeAvailable);
      });
    });
  }
  return ffprobeProbePromise;
}

/**
 * Probes whether this host's `ffmpeg` build includes both `zscale` (libzimg) and `tonemap`
 * so 10-bit HDR / Dolby Vision / HLG iPhone clips can be accurately tone-mapped to SDR Rec.709.
 */
async function hasZscaleTonemap() {
  if (cachedZscaleTonemapAvailable !== null) {
    return cachedZscaleTonemapAvailable;
  }
  if (!(await hasFfmpeg())) {
    cachedZscaleTonemapAvailable = false;
    return false;
  }
  if (!zscaleTonemapProbePromise) {
    zscaleTonemapProbePromise = new Promise((resolve) => {
      execFile('ffmpeg', ['-hide_banner', '-filters'], { timeout: 4000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => {
        if (err || !stdout) {
          cachedZscaleTonemapAvailable = false;
        } else {
          const text = String(stdout);
          cachedZscaleTonemapAvailable = /\bzscale\b/.test(text) && /\btonemap\b/.test(text);
        }
        zscaleTonemapProbePromise = null;
        resolve(cachedZscaleTonemapAvailable);
      });
    });
  }
  return zscaleTonemapProbePromise;
}

/**
 * Inspects the first video stream via `ffprobe` to detect 10-bit HDR / Dolby Vision (PQ `smpte2084`)
 * or HLG (`arib-std-b67`) clips so web proxies get tone-mapped instead of looking washed out.
 */
async function probeVideoHdr(sourcePath) {
  const empty = { isHdr: false, colorTransfer: null, colorPrimaries: null, pixFmt: null };
  if (!sourcePath || !(await hasFfprobe())) return empty;
  return new Promise((resolve) => {
    execFile(
      'ffprobe',
      [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'stream=color_transfer,color_primaries,pix_fmt',
        '-of', 'json',
        sourcePath,
      ],
      { timeout: 6000, maxBuffer: 512 * 1024 },
      (err, stdout) => {
        if (err || !stdout) {
          resolve(empty);
          return;
        }
        try {
          const parsed = JSON.parse(String(stdout));
          const stream = Array.isArray(parsed.streams) ? parsed.streams[0] : null;
          if (!stream) {
            resolve(empty);
            return;
          }
          const colorTransfer = String(stream.color_transfer || '').toLowerCase() || null;
          const colorPrimaries = String(stream.color_primaries || '').toLowerCase() || null;
          const pixFmt = String(stream.pix_fmt || '').toLowerCase() || null;
          const isHdrTransfer = colorTransfer === 'smpte2084' || colorTransfer === 'arib-std-b67';
          const isBt2020TenBit =
            colorPrimaries === 'bt2020' && Boolean(pixFmt && /(?:10le|10be|p010|12le|12be)/.test(pixFmt));
          resolve({
            isHdr: isHdrTransfer || isBt2020TenBit,
            colorTransfer,
            colorPrimaries,
            pixFmt,
          });
        } catch {
          resolve(empty);
        }
      }
    );
  });
}

/**
 * Probes real NVIDIA NVENC hardware encoding (`h264_nvenc`) with a tiny 1-frame 256x256 test
 * (above Turing's 145px minimum frame dimension). Automatically returns `false` on CPU-only VPS nodes.
 */
async function hasNvenc() {
  if (transcodeSettings.hwaccel === 'cpu') {
    return false;
  }
  if (cachedNvencAvailable !== null) {
    return cachedNvencAvailable;
  }
  if (!(await hasFfmpeg())) {
    cachedNvencAvailable = false;
    return false;
  }
  if (!nvencProbePromise) {
    nvencProbePromise = new Promise((resolve) => {
      execFile(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel', 'error',
          '-f', 'lavfi',
          '-i', 'color=c=black:s=256x256:d=0.1',
          '-frames:v', '1',
          '-pix_fmt', 'yuv420p',
          '-c:v', 'h264_nvenc',
          '-preset', transcodeSettings.nvencPreset || 'p4',
          '-f', 'null',
          '-',
        ],
        { timeout: 8000 },
        (err) => {
          cachedNvencAvailable = !err;
          nvencProbePromise = null;
          resolve(cachedNvencAvailable);
        }
      );
    });
  }
  return nvencProbePromise;
}

async function getCapabilities() {
  const [ffmpeg, heifConvert] = await Promise.all([hasFfmpeg(), hasHeifConvert()]);
  const [nvenc, hdrTonemap] = ffmpeg
    ? await Promise.all([hasNvenc(), hasZscaleTonemap()])
    : [false, false];
  return {
    sharp: Boolean(sharpModule),
    ffmpeg,
    nvenc,
    hdrTonemap,
    heifConvert,
    heicSupported: Boolean(heifConvert),
    videoEncoder: nvenc ? 'h264_nvenc' : ffmpeg ? 'libx264' : null,
    hwaccelMode: transcodeSettings.hwaccel,
    nvencPreset: transcodeSettings.nvencPreset,
    ffmpegConcurrency: getEffectiveFfmpegConcurrency(),
    available: Boolean(sharpModule) || ffmpeg || heifConvert,
  };
}

const HDR_TONEMAP_FILTER_CHAIN =
  'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p';

function buildVideoEncodeArgs({
  sourcePath,
  videoTmp,
  targetHeight = 720,
  qualityNum = 0.72,
  normMaster = '',
  useNvenc = false,
  nvencPreset = 'p4',
  hdrTonemap = false,
}) {
  const cqOrCrf = qualityNum >= 0.78 ? '24' : qualityNum < 0.59 ? '31' : '28';
  const videoScaleFilter = `scale='if(gte(iw,ih),-2,min(${targetHeight},iw))':'if(gte(iw,ih),min(${targetHeight},ih),-2)'`;
  const vf = hdrTonemap ? `${videoScaleFilter},${HDR_TONEMAP_FILTER_CHAIN}` : videoScaleFilter;
  const colorFlags = hdrTonemap
    ? ['-colorspace', 'bt709', '-color_trc', 'bt709', '-color_primaries', 'bt709']
    : [];

  if (useNvenc) {
    return [
      '-y',
      '-i', sourcePath,
      '-c:v', 'h264_nvenc',
      '-preset', nvencPreset || 'p4',
      '-rc', 'vbr',
      '-cq', cqOrCrf,
      '-b:v', '0',
      '-pix_fmt', 'yuv420p',
      '-vf', vf,
      ...colorFlags,
      '-c:a', 'aac',
      '-b:a', '96k',
      '-metadata', `description=PhotoHubProxy:${normMaster}`,
      '-metadata', `comment=PhotoHubProxy:${normMaster}`,
      '-movflags', '+faststart',
      videoTmp,
    ];
  }

  return [
    '-y',
    '-i', sourcePath,
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', cqOrCrf,
    '-pix_fmt', 'yuv420p',
    '-vf', vf,
    ...colorFlags,
    '-c:a', 'aac',
    '-b:a', '96k',
    '-metadata', `description=PhotoHubProxy:${normMaster}`,
    '-metadata', `comment=PhotoHubProxy:${normMaster}`,
    '-movflags', '+faststart',
    videoTmp,
  ];
}

function runFfmpeg(args, timeoutMs = 120000) {
  return ffmpegGate(
    () =>
      new Promise((resolve, reject) => {
        execFile('ffmpeg', args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, _stdout, stderr) => {
          if (err) {
            const msg = stderr ? String(stderr).slice(-300) : err.message;
            const wrapped = new Error(`ffmpeg failed: ${msg}`);
            wrapped.cause = err;
            reject(wrapped);
            return;
          }
          resolve();
        });
      })
  );
}

async function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function makeFallbackError(message) {
  const err = new Error(message);
  err.statusCode = 501;
  err.fallbackToClient = true;
  return err;
}

async function getDcrawBinary() {
  if (cachedDcrawBin !== undefined) {
    return cachedDcrawBin;
  }
  if (!dcrawProbePromise) {
    dcrawProbePromise = (async () => {
      const probeBin = (bin, args) =>
        new Promise((resolve) => {
          execFile(bin, args, { timeout: 2500 }, (err) => {
            resolve(!err || err.code !== 'ENOENT');
          });
        });
      if (await probeBin('dcraw_emu', ['-h'])) {
        cachedDcrawBin = 'dcraw_emu';
      } else if (await probeBin('dcraw', ['-i'])) {
        cachedDcrawBin = 'dcraw';
      } else {
        cachedDcrawBin = null;
      }
      dcrawProbePromise = null;
      return cachedDcrawBin;
    })();
  }
  return dcrawProbePromise;
}

async function decodeDngWithDcraw(sourcePath) {
  if (!sourcePath || typeof sourcePath !== 'string') return null;
  const bin = await getDcrawBinary();
  if (!bin) return null;
  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'photohub-dng-'));
  try {
    if (bin === 'dcraw_emu') {
      const outTiff = path.join(workDir, 'out.tiff');
      await new Promise((resolve, reject) => {
        execFile(
          'dcraw_emu',
          ['-w', '-T', '-Z', outTiff, sourcePath],
          { timeout: 30000, maxBuffer: 2 * 1024 * 1024 },
          (err) => (err ? reject(err) : resolve())
        );
      });
      if (fs.existsSync(outTiff)) {
        const buf = await fsp.readFile(outTiff);
        if (buf && buf.length > 0) return { buffer: buf, orientation: null, hasExifOrientation: true };
      }
      return null;
    }
    const buf = await new Promise((resolve, reject) => {
      execFile(
        'dcraw',
        ['-c', '-w', '-T', sourcePath],
        { timeout: 30000, encoding: 'buffer', maxBuffer: 48 * 1024 * 1024 },
        (err, stdout) => (err ? reject(err) : resolve(stdout))
      );
    });
    if (Buffer.isBuffer(buf) && buf.length > 0) {
      return { buffer: buf, orientation: null, hasExifOrientation: true };
    }
    return null;
  } catch {
    return null;
  } finally {
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Extracts a color-accurate preview buffer from a DNG file/buffer using embedded JPEG previews
 * (or optional `dcraw_emu`/`dcraw` demosaicing). Never falls back to raw `sharp`/`libtiff`.
 */
async function decodeDngToPreviewBuffer({ sourcePath = null, sourceBuffer = null, originalName = '' } = {}) {
  const embedded = await extractDngEmbeddedJpeg({ sourcePath, sourceBuffer });
  if (embedded && Buffer.isBuffer(embedded.buffer) && embedded.buffer.length > 0) {
    return embedded;
  }

  let dcrawPath = sourcePath;
  let tmpDir = null;
  try {
    if (!dcrawPath && Buffer.isBuffer(sourceBuffer) && sourceBuffer.length > 0 && (await getDcrawBinary())) {
      tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'photohub-dng-buf-'));
      dcrawPath = path.join(tmpDir, 'in.dng');
      await fsp.writeFile(dcrawPath, sourceBuffer);
    }
    if (dcrawPath) {
      const demosaiced = await decodeDngWithDcraw(dcrawPath);
      if (demosaiced && Buffer.isBuffer(demosaiced.buffer) && demosaiced.buffer.length > 0) {
        return demosaiced;
      }
    }
  } finally {
    if (tmpDir) await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }

  const warnKey = String(originalName || sourcePath || 'buffer');
  if (!warnedDngSources.has(warnKey)) {
    if (warnedDngSources.size > 200) warnedDngSources.clear();
    warnedDngSources.add(warnKey);
    console.warn(`[proxy] Skipping DNG preview for "${path.basename(warnKey)}": no embedded JPEG preview or RAW demosaicer available.`);
  }
  return null;
}

function applySharpOrientationAndColor(pipeline, { orientation = null, hasExifOrientation = true } = {}) {
  let out = pipeline;
  if (hasExifOrientation || !orientation || orientation === 1) {
    out = out.rotate();
  } else {
    switch (orientation) {
      case 2:
        out = out.flop();
        break;
      case 3:
        out = out.rotate(180);
        break;
      case 4:
        out = out.flip();
        break;
      case 5:
        out = out.rotate(90).flop();
        break;
      case 6:
        out = out.rotate(90);
        break;
      case 7:
        out = out.rotate(270).flop();
        break;
      case 8:
        out = out.rotate(270);
        break;
      default:
        out = out.rotate();
        break;
    }
  }
  return out.toColorspace('srgb');
}

async function generateImageProxyWithSharp(
  sourceInput,
  maxPixelSize,
  qualityPercent,
  orientationOpts = { orientation: null, hasExifOrientation: true }
) {
  if (!sharpModule) {
    throw makeFallbackError('sharp is not available on this server');
  }
  const metadata = await sharpModule(sourceInput).metadata();
  const longest = Math.max(metadata.width || 0, metadata.height || 0);
  let targetMax = maxPixelSize > 0 ? maxPixelSize : 1440;
  if (maxPixelSize <= 0) {
    if (longest > 4096) targetMax = 1920;
    else if (longest > 2048) targetMax = 1440;
    else if (longest > 1280) targetMax = 1024;
    else if (longest > 0) targetMax = Math.max(640, Math.round(longest * 0.75));
  } else if (longest > 0) {
    targetMax = Math.min(longest, maxPixelSize);
  }

  return sharpGate(() =>
    applySharpOrientationAndColor(sharpModule(sourceInput), orientationOpts)
      .resize({
        width: targetMax,
        height: targetMax,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .jpeg({
        quality: qualityPercent,
        mozjpeg: true,
      })
      .toBuffer()
  );
}

async function generateServerSideProxy({
  sourcePath,
  proxiesDir,
  masterHash,
  originalName,
  maxPixelSize = 0,
  quality = 0.72,
}) {
  const normMaster = String(masterHash || '').trim().toLowerCase();
  const qualityNum = Math.min(0.95, Math.max(0.3, Number(quality) || 0.72));
  const qualityPercent = Math.round(qualityNum * 100);
  const maxPx = Math.max(0, Number(maxPixelSize) || 0);

  await fsp.mkdir(proxiesDir, { recursive: true });

  if (isVideoFilename(originalName || sourcePath)) {
    if (!(await hasFfmpeg())) {
      throw makeFallbackError('ffmpeg is not installed on server to proxy videos');
    }

    const posterName = `${normMaster}.jpg`;
    const posterPath = path.join(proxiesDir, posterName);
    const posterTmp = `${posterPath}.tmp.jpg`;

    const videoName = `${normMaster}.mp4`;
    const videoPath = path.join(proxiesDir, videoName);
    const videoTmp = `${videoPath}.tmp.mp4`;

    try {
      // Detect 10-bit HDR / Dolby Vision / HLG once per video so both poster & MP4 proxy tone-map cleanly to SDR Rec.709
      const [hdrInfo, zscaleOk, useNvenc] = await Promise.all([
        probeVideoHdr(sourcePath),
        hasZscaleTonemap(),
        hasNvenc(),
      ]);
      const shouldTonemap = Boolean(hdrInfo.isHdr && zscaleOk);
      const posterVf = shouldTonemap
        ? `scale='min(800,iw)':-2,${HDR_TONEMAP_FILTER_CHAIN}`
        : "scale='min(800,iw)':-2";

      // Extract a compressed 800px poster frame quickly
      const extractPoster = async (seek, vf) => {
        const args = ['-y'];
        if (seek) args.push('-ss', seek);
        args.push('-i', sourcePath, '-frames:v', '1', '-vf', vf, '-q:v', '4', posterTmp);
        await runFfmpeg(args, 30000);
      };
      try {
        await extractPoster('00:00:00.5', posterVf);
      } catch {
        // Retry at t=0 (and without tonemap if zscale disliked an unusual pixel format)
        try {
          await extractPoster(null, posterVf);
        } catch {
          if (shouldTonemap) {
            await extractPoster(null, "scale='min(800,iw)':-2").catch(() => {});
          }
        }
      }

      // Encode lightweight compressed H.264 + AAC proxy MP4 honoring user's resolution/detail preference.
      // Uses NVIDIA NVENC (`h264_nvenc`) on GPU storage nodes + HDR-to-SDR tone-mapping when needed,
      // with automatic per-file fallback to non-tonemapped / CPU `libx264`.
      const targetHeight =
        maxPx >= 2400 ? 1440 :
        maxPx >= 1800 ? 1080 :
        maxPx >= 1100 ? 720 :
        maxPx > 0 ? 480 :
        qualityNum < 0.59 ? 540 : 720;

      const encodeAttempts = [];
      if (useNvenc) {
        if (shouldTonemap) encodeAttempts.push({ useNvenc: true, hdrTonemap: true });
        encodeAttempts.push({ useNvenc: true, hdrTonemap: false });
      }
      if (shouldTonemap) encodeAttempts.push({ useNvenc: false, hdrTonemap: true });
      encodeAttempts.push({ useNvenc: false, hdrTonemap: false });

      let lastEncodeErr = null;
      for (let i = 0; i < encodeAttempts.length; i += 1) {
        const attempt = encodeAttempts[i];
        try {
          await runFfmpeg(
            buildVideoEncodeArgs({
              sourcePath,
              videoTmp,
              targetHeight,
              qualityNum,
              normMaster,
              useNvenc: attempt.useNvenc,
              nvencPreset: transcodeSettings.nvencPreset,
              hdrTonemap: attempt.hdrTonemap,
            }),
            180000
          );
          lastEncodeErr = null;
          break;
        } catch (encErr) {
          lastEncodeErr = encErr;
          await fsp.unlink(videoTmp).catch(() => {});
          if (i < encodeAttempts.length - 1) {
            console.warn(
              `[proxy] Encode attempt (${attempt.useNvenc ? 'nvenc' : 'cpu'}${attempt.hdrTonemap ? '+hdr' : ''}) failed for ${path.basename(originalName || sourcePath)}, trying fallback:`,
              encErr && encErr.message ? encErr.message.slice(0, 160) : encErr
            );
          }
        }
      }
      if (lastEncodeErr) {
        throw lastEncodeErr;
      }

      let proxyRelativePath = null;
      let proxySize = null;
      if (fs.existsSync(posterTmp)) {
        const posterStat = await fsp.stat(posterTmp);
        if (posterStat.size > 0) {
          await fsp.rename(posterTmp, posterPath);
          proxyRelativePath = `.proxies/${posterName}`;
          proxySize = posterStat.size;
        }
      }

      const videoStat = await fsp.stat(videoTmp);
      if (!videoStat.size) {
        throw makeFallbackError('ffmpeg generated an empty video proxy');
      }
      await fsp.rename(videoTmp, videoPath);
      const proxyHash = await computeFileSha256(videoPath);

      return {
        proxyHash,
        proxyRelativePath,
        proxySize,
        videoProxyRelativePath: `.proxies/${videoName}`,
        videoProxySize: videoStat.size,
      };
    } catch (err) {
      await fsp.unlink(posterTmp).catch(() => {});
      await fsp.unlink(videoTmp).catch(() => {});
      if (err.fallbackToClient) throw err;
      throw makeFallbackError(err.message);
    }
  }

  // Image proxy: for DNG RAW files, extract embedded JPEG preview (or dcraw) and NEVER fall back
  // to raw sharp/libtiff or ffmpeg which decode raw Bayer planes as green images.
  const imgName = `${normMaster}.jpg`;
  const imgPath = path.join(proxiesDir, imgName);
  const imgTmp = `${imgPath}.tmp.jpg`;

  let imgBuf = null;
  if (await isDngSource({ sourcePath, originalName })) {
    const dngPreview = await decodeDngToPreviewBuffer({ sourcePath, originalName });
    if (!dngPreview || !dngPreview.buffer) {
      throw makeFallbackError('DNG has no embedded JPEG preview and no RAW demosaicer available');
    }
    if (sharpModule) {
      imgBuf = await generateImageProxyWithSharp(dngPreview.buffer, maxPx, qualityPercent, {
        orientation: dngPreview.orientation,
        hasExifOrientation: dngPreview.hasExifOrientation,
      }).catch(() => dngPreview.buffer);
    } else {
      imgBuf = dngPreview.buffer;
    }
  } else {
    try {
      imgBuf = await generateImageProxyWithSharp(sourcePath, maxPx, qualityPercent);
    } catch (sharpErr) {
      if (await hasHeifConvert()) {
        const decodedHeic = await convertHeicFileToJpegBuffer(sourcePath, qualityPercent);
        if (decodedHeic && decodedHeic.length > 0) {
          if (sharpModule) {
            imgBuf = await generateImageProxyWithSharp(decodedHeic, maxPx, qualityPercent).catch(
              () => decodedHeic
            );
          } else {
            imgBuf = decodedHeic;
          }
        }
      }
      if (!imgBuf && (await hasFfmpeg())) {
        const targetW = maxPx > 0 ? maxPx : 1440;
        try {
          await runFfmpeg([
            '-y',
            '-i', sourcePath,
            '-frames:v', '1',
            '-vf', `scale='min(${targetW},iw)':-2`,
            '-q:v', '3',
            imgTmp,
          ], 30000);
          imgBuf = await fsp.readFile(imgTmp);
        } catch (ffErr) {
          await fsp.unlink(imgTmp).catch(() => {});
          throw makeFallbackError(ffErr.message || sharpErr.message);
        }
      } else if (!imgBuf) {
        throw makeFallbackError(sharpErr.message);
      }
    }
  }

  if (!imgBuf || imgBuf.length === 0) {
    throw makeFallbackError('Server could not generate compressed image buffer');
  }

  await fsp.writeFile(imgTmp, imgBuf);
  await fsp.rename(imgTmp, imgPath);
  const proxyHash = crypto.createHash('sha256').update(imgBuf).digest('hex');

  return {
    proxyHash,
    proxyRelativePath: `.proxies/${imgName}`,
    proxySize: imgBuf.length,
  };
}

/**
 * Generates and atomically caches a tiny 360px grid thumbnail (WebP or JPEG, ~10-25 KB)
 * for blazing-fast webpage gallery browsing. Deduplicates concurrent requests per output path
 * and runs on a dedicated fast concurrency gate so heavy video/proxy jobs never block scrolling.
 */
async function generateGridThumbnail({
  sourcePath = null,
  sourceBuffer = null,
  originalName = '',
  thumbsDir,
  masterHash,
  width = 360,
  format = 'webp',
  isVideo = false,
}) {
  const input =
    Buffer.isBuffer(sourceBuffer) && sourceBuffer.length > 0 ? sourceBuffer : sourcePath;
  if (!input || !thumbsDir || !masterHash) return null;

  const normHash = String(masterHash).trim().toLowerCase().replace(/[^a-f0-9]/g, '');
  if (!normHash) return null;
  const targetPx = Math.min(720, Math.max(120, Math.round(Number(width) || 360)));
  const useWebp = format === 'webp';
  const ext = useWebp ? 'webp' : 'jpg';
  const suffix = targetPx === 360 ? '' : `_${targetPx}`;
  const outPath = path.join(thumbsDir, `${normHash}${suffix}.${ext}`);

  if (thumbInFlight.has(outPath)) {
    return thumbInFlight.get(outPath);
  }

  const resizeWithSharp = async (
    sharpInput,
    orientationOpts = { orientation: null, hasExifOrientation: true }
  ) => {
    if (!sharpModule) return null;
    return thumbGate(() => {
      const pipeline = applySharpOrientationAndColor(sharpModule(sharpInput), orientationOpts)
        .resize({
          width: targetPx,
          height: targetPx,
          fit: 'inside',
          withoutEnlargement: true,
        });
      return useWebp
        ? pipeline.webp({ quality: 74, effort: 3 }).toBuffer()
        : pipeline.jpeg({ quality: 76, mozjpeg: true }).toBuffer();
    });
  };

  const task = (async () => {
    const ffTmpJpg = `${outPath}.${process.pid}.${Date.now()}.ff.jpg`;
    try {
      await fsp.mkdir(thumbsDir, { recursive: true });
      let buf = null;

      // 0. DNG RAW files: extract embedded JPEG preview (or dcraw) and NEVER pass raw DNG to sharp/libtiff or ffmpeg
      const isDng = !isVideo && (await isDngSource({ sourcePath, sourceBuffer, originalName }));
      if (isDng) {
        const dngPreview = await decodeDngToPreviewBuffer({ sourcePath, sourceBuffer, originalName });
        if (!dngPreview || !dngPreview.buffer) {
          return null;
        }
        buf =
          (await resizeWithSharp(dngPreview.buffer, {
            orientation: dngPreview.orientation,
            hasExifOrientation: dngPreview.hasExifOrientation,
          }).catch(() => null)) || dngPreview.buffer;
      }

      if (!isDng && !isVideo && sharpModule) {
        try {
          buf = await resizeWithSharp(input);
        } catch {
          buf = null;
        }
      }

      // 2. Native libheif (`heif-convert`) fallback for iPhone .HEIC/.HEIF proxies & masters (both local & S3!)
      if (!isDng && !buf && !isVideo && (await hasHeifConvert())) {
        const decodedJpeg = Buffer.isBuffer(sourceBuffer) && sourceBuffer.length > 0
          ? await convertHeicBufferToJpegBuffer(sourceBuffer, 86)
          : sourcePath
            ? await convertHeicFileToJpegBuffer(sourcePath, 86)
            : null;
        if (decodedJpeg && decodedJpeg.length > 0) {
          buf = (await resizeWithSharp(decodedJpeg).catch(() => null)) || decodedJpeg;
        }
      }

      // 3. FFmpeg fallback for un-proxied videos and non-HEIC containers (TIFF/BMP/etc.)
      if (!isDng && !buf && sourcePath && typeof sourcePath === 'string' && (await hasFfmpeg())) {
        const tryExtractFrame = async (seekSec) => {
          const args = ['-y'];
          if (seekSec) args.push('-ss', seekSec);
          args.push(
            '-i', sourcePath,
            '-frames:v', '1',
            '-vf', `scale='min(${targetPx},iw)':-2`,
            '-q:v', '4',
            ffTmpJpg
          );
          await runFfmpeg(args, 20000);
        };
        try {
          await tryExtractFrame(isVideo ? '00:00:00.5' : null);
        } catch {
          if (isVideo) {
            await tryExtractFrame(null).catch(() => {});
          }
        }
        if (fs.existsSync(ffTmpJpg)) {
          buf =
            (useWebp && sharpModule
              ? await thumbGate(() => sharpModule(ffTmpJpg).webp({ quality: 74, effort: 3 }).toBuffer()).catch(() => null)
              : null) || (await fsp.readFile(ffTmpJpg));
        }
      }

      if (!buf || buf.length === 0) return null;
      const isWebpOut = buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
      const resolvedContentType = isWebpOut ? 'image/webp' : 'image/jpeg';
      const finalOutPath = isWebpOut ? outPath : path.join(thumbsDir, `${normHash}${suffix}.jpg`);
      const tmpPath = `${finalOutPath}.${process.pid}.${Date.now()}.tmp`;
      try {
        await fsp.writeFile(tmpPath, buf);
        await fsp.rename(tmpPath, finalOutPath);
      } catch {
        await fsp.unlink(tmpPath).catch(() => {});
      }
      return { buffer: buf, outPath: finalOutPath, contentType: resolvedContentType };
    } catch {
      return null;
    } finally {
      await fsp.unlink(ffTmpJpg).catch(() => {});
      thumbInFlight.delete(outPath);
    }
  })();

  thumbInFlight.set(outPath, task);
  return task;
}

/**
 * Converts a non-browser-native image (e.g. iPhone `.HEIC`/`.HEIF` proxy or `.DNG`/`.TIFF` master)
 * into a cached high-resolution JPEG (`<hash>_preview.jpg`) so Lightbox previews display cleanly
 * in Chrome, Edge, Firefox, and Safari.
 */
async function generateBrowserSafePreview({
  sourcePath = null,
  sourceBuffer = null,
  originalName = '',
  thumbsDir,
  masterHash,
  maxPixelSize = 1920,
  quality = 86,
}) {
  const input =
    Buffer.isBuffer(sourceBuffer) && sourceBuffer.length > 0 ? sourceBuffer : sourcePath;
  if (!input || !thumbsDir || !masterHash) return null;

  const normHash = String(masterHash).trim().toLowerCase().replace(/[^a-f0-9]/g, '');
  if (!normHash) return null;
  const outPath = path.join(thumbsDir, `${normHash}_preview.jpg`);

  if (thumbInFlight.has(outPath)) {
    return thumbInFlight.get(outPath);
  }

  const task = (async () => {
    const ffTmpJpg = `${outPath}.${process.pid}.${Date.now()}.ff.jpg`;
    try {
      await fsp.mkdir(thumbsDir, { recursive: true });
      let buf = null;

      // DNG RAW files: extract embedded JPEG preview (or dcraw) and NEVER fall back to raw sharp/libtiff or ffmpeg
      const isDng = await isDngSource({ sourcePath, sourceBuffer, originalName });
      if (isDng) {
        const dngPreview = await decodeDngToPreviewBuffer({ sourcePath, sourceBuffer, originalName });
        if (!dngPreview || !dngPreview.buffer) {
          return null;
        }
        buf = sharpModule
          ? await sharpGate(() =>
              applySharpOrientationAndColor(sharpModule(dngPreview.buffer), {
                orientation: dngPreview.orientation,
                hasExifOrientation: dngPreview.hasExifOrientation,
              })
                .resize({ width: maxPixelSize, height: maxPixelSize, fit: 'inside', withoutEnlargement: true })
                .jpeg({ quality, mozjpeg: true })
                .toBuffer()
            ).catch(() => dngPreview.buffer)
          : dngPreview.buffer;
      }

      if (!isDng && (await hasHeifConvert())) {
        const decoded = Buffer.isBuffer(sourceBuffer) && sourceBuffer.length > 0
          ? await convertHeicBufferToJpegBuffer(sourceBuffer, quality)
          : sourcePath
            ? await convertHeicFileToJpegBuffer(sourcePath, quality)
            : null;
        if (decoded && decoded.length > 0) {
          buf = sharpModule
            ? await sharpGate(() =>
                sharpModule(decoded)
                  .rotate()
                  .resize({ width: maxPixelSize, height: maxPixelSize, fit: 'inside', withoutEnlargement: true })
                  .jpeg({ quality, mozjpeg: true })
                  .toBuffer()
              ).catch(() => decoded)
            : decoded;
        }
      }

      if (!isDng && !buf && sharpModule) {
        buf = await sharpGate(() =>
          sharpModule(input)
            .rotate()
            .resize({ width: maxPixelSize, height: maxPixelSize, fit: 'inside', withoutEnlargement: true })
            .jpeg({ quality, mozjpeg: true })
            .toBuffer()
        ).catch(() => null);
      }

      if (!isDng && !buf && sourcePath && typeof sourcePath === 'string' && (await hasFfmpeg())) {
        await runFfmpeg(
          [
            '-y',
            '-i', sourcePath,
            '-frames:v', '1',
            '-vf', `scale='min(${maxPixelSize},iw)':-2`,
            '-q:v', '3',
            ffTmpJpg,
          ],
          30000
        ).catch(() => {});
        if (fs.existsSync(ffTmpJpg)) {
          buf = await fsp.readFile(ffTmpJpg);
        }
      }

      if (!buf || buf.length === 0) return null;
      const tmpPath = `${outPath}.${process.pid}.${Date.now()}.tmp`;
      try {
        await fsp.writeFile(tmpPath, buf);
        await fsp.rename(tmpPath, outPath);
      } catch {
        await fsp.unlink(tmpPath).catch(() => {});
      }
      return { buffer: buf, outPath, contentType: 'image/jpeg' };
    } catch {
      return null;
    } finally {
      await fsp.unlink(ffTmpJpg).catch(() => {});
      thumbInFlight.delete(outPath);
    }
  })();

  thumbInFlight.set(outPath, task);
  return task;
}

const DEVICE_PROXY_MAX_IMAGE_EDGE = 2048;
const DEVICE_PROXY_JPEG_QUALITY = 84;
const DEVICE_PROXY_VIDEO_HEIGHT = 1080;

/**
 * Generates a gallery-ready device proxy (max 2048px JPEG preserving EXIF orientation/date/GPS,
 * or H.264 MP4 up to 1080p preserving metadata) into an isolated temp directory.
 * Caller MUST invoke `result.cleanup()` in a `finally` block.
 */
async function generateDeviceProxyToTempFile({
  sourcePath,
  originalName = '',
  masterHash = '',
  isVideo = null,
  maxLongEdge = DEVICE_PROXY_MAX_IMAGE_EDGE,
  jpegQuality = DEVICE_PROXY_JPEG_QUALITY,
  videoHeight = DEVICE_PROXY_VIDEO_HEIGHT,
}) {
  if (!sourcePath || typeof sourcePath !== 'string') {
    throw new Error('sourcePath is required for device-proxy generation.');
  }
  const effectiveIsVideo =
    typeof isVideo === 'boolean' ? isVideo : isVideoFilename(originalName || sourcePath);
  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'photohub-devproxy-'));
  const cleanup = async () => {
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  };

  try {
    if (effectiveIsVideo) {
      if (!(await hasFfmpeg())) {
        const err = new Error('ffmpeg is required to generate video device proxies.');
        err.statusCode = 501;
        throw err;
      }
      const outPath = path.join(workDir, 'proxy.mp4');
      const normMaster = String(masterHash || '').trim().toLowerCase() || 'unknown';
      const useNvenc = await hasNvenc();
      const hdrInfo = await probeVideoHdr(sourcePath).catch(() => ({ isHdr: false, transfer: '' }));
      const canTonemap = hdrInfo && hdrInfo.isHdr ? await hasZscaleTonemap() : false;
      const args = buildVideoEncodeArgs({
        sourcePath,
        videoTmp: outPath,
        targetHeight: Math.min(1080, Math.max(480, Number(videoHeight) || DEVICE_PROXY_VIDEO_HEIGHT)),
        qualityNum: 0.85,
        normMaster,
        useNvenc,
        nvencPreset: transcodeSettings.nvencPreset,
        hdrInfo,
        canTonemap,
      });
      await ffmpegGate(() => runFfmpeg(args, 10 * 60 * 1000));
      const stat = await fsp.stat(outPath);
      if (!stat || stat.size <= 0) {
        throw new Error('Generated video device proxy was empty.');
      }
      return {
        filePath: outPath,
        mimeType: 'video/mp4',
        ext: '.mp4',
        size: stat.size,
        cleanup,
      };
    }

    // Image device proxy: max 2048px long edge, EXIF orientation/date/GPS preserved
    const outPath = path.join(workDir, 'proxy.jpg');
    const quality = Math.min(95, Math.max(60, Math.round(Number(jpegQuality) || DEVICE_PROXY_JPEG_QUALITY)));
    const edge = Math.min(4096, Math.max(720, Math.round(Number(maxLongEdge) || DEVICE_PROXY_MAX_IMAGE_EDGE)));
    const isDng = isDngSource(sourcePath, originalName);
    const isHeic = isHeicFilename(originalName || sourcePath);

    let input = sourcePath;
    if (isDng) {
      const embedded = await extractDngEmbeddedJpeg(sourcePath).catch(() => null);
      if (embedded && embedded.length > 0) {
        input = embedded;
      }
    } else if (isHeic) {
      const converted = await convertHeicFileToJpegBuffer(sourcePath, 92).catch(() => null);
      if (converted && converted.length > 0) {
        input = converted;
      }
    }

    let written = false;
    if (sharpModule) {
      try {
        const rawBuf = await sharpGate(() =>
          sharpModule(input, { failOn: 'none' })
            .rotate()
            .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
            .withMetadata()
            .jpeg({ quality, mozjpeg: true })
            .toBuffer()
        );
        if (rawBuf && rawBuf.length > 0) {
          const cleanBuf = sanitizeStaticJpegProxyBuffer(rawBuf);
          await fsp.writeFile(outPath, cleanBuf);
          written = true;
        }
      } catch {
        written = false;
      }
    }

    if (!written && (await hasFfmpeg())) {
      await ffmpegGate(() =>
        runFfmpeg(
          [
            '-y',
            '-i', sourcePath,
            '-frames:v', '1',
            '-map_metadata', '0',
            '-vf', `scale='min(${edge},iw)':'min(${edge},ih)':force_original_aspect_ratio=decrease`,
            '-q:v', '3',
            outPath,
          ],
          45000
        )
      );
      if (fs.existsSync(outPath)) {
        const rawFf = await fsp.readFile(outPath).catch(() => null);
        if (rawFf && rawFf.length > 0) {
          await fsp.writeFile(outPath, sanitizeStaticJpegProxyBuffer(rawFf));
          written = true;
        }
      }
    }

    if (!written) {
      const err = new Error('Unable to generate image device proxy from source file.');
      err.statusCode = 500;
      throw err;
    }

    const stat = await fsp.stat(outPath);
    return {
      filePath: outPath,
      mimeType: 'image/jpeg',
      ext: '.jpg',
      size: stat.size,
      cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

module.exports = {
  DEVICE_PROXY_MAX_IMAGE_EDGE,
  DEVICE_PROXY_JPEG_QUALITY,
  DEVICE_PROXY_VIDEO_HEIGHT,
  isVideoFilename,
  isHeicFilename,
  isDngFilename,
  isDngSource,
  isNonBrowserImageFilename,
  extractDngEmbeddedJpeg,
  resolveThumbCacheDir,
  configureProxyService,
  hasFfmpeg,
  hasFfprobe,
  hasNvenc,
  hasZscaleTonemap,
  hasHeifConvert,
  probeVideoHdr,
  convertHeicFileToJpegBuffer,
  convertHeicBufferToJpegBuffer,
  getCapabilities,
  buildVideoEncodeArgs,
  generateServerSideProxy,
  generateGridThumbnail,
  generateBrowserSafePreview,
  generateDeviceProxyToTempFile,
};
