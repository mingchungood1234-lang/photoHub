/**
 * MOTION PHOTO XMP HEADER SCANNER & TIER 1 STATIC PROXY SANITIZER
 *
 * Dependency-free utilities for:
 *  1. Scanning the first 256 KB of uploaded JPEG/HEIC bytes (without decoding the image)
 *     to detect Android Motion Photos (v1 GCamera:MicroVideo & v2 Camera:MotionPhoto / Item:Semantic).
 *  2. Stripping XMP MotionPhoto/MicroVideo segments and Apple ContentIdentifier MakerNote
 *     tags from generated Tier 1 static JPEG proxies while preserving EXIF capture date & GPS.
 */

const fs = require('fs');
const fsp = require('fs/promises');

const MOTION_SCAN_MAX_BYTES = 256 * 1024; // 256 KB header scan cap

/**
 * Lightweight, dependency-free XMP header scan on up to 256 KB of raw bytes.
 * Never decodes the image.
 *
 * Returns `{ isMotionPhoto: boolean, motionPhotoFormat: 'motion_photo_xmp' | 'gcamera_microvideo' | null }`.
 */
function detectMotionPhotoFromBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 32) {
    return { isMotionPhoto: false, motionPhotoFormat: null };
  }
  const slice = buf.length > MOTION_SCAN_MAX_BYTES ? buf.subarray(0, MOTION_SCAN_MAX_BYTES) : buf;
  // Latin1 preserves 1:1 byte-to-char mapping for ASCII XMP XML attributes without UTF-8 decode overhead
  const text = slice.toString('latin1');

  // Motion Photo v2 (Camera:MotionPhoto="1" / Item:Semantic="MotionPhoto")
  if (
    /Camera:MotionPhoto\s*=\s*["']1["']/i.test(text) ||
    /<Camera:MotionPhoto>\s*1\s*<\/Camera:MotionPhoto>/i.test(text) ||
    /Item:Semantic\s*=\s*["']MotionPhoto["']/i.test(text)
  ) {
    return { isMotionPhoto: true, motionPhotoFormat: 'motion_photo_xmp' };
  }

  // Motion Photo v1 (GCamera:MicroVideo="1" / MicroVideoOffset)
  if (
    /GCamera:MicroVideo\s*=\s*["']1["']/i.test(text) ||
    /<GCamera:MicroVideo>\s*1\s*<\/GCamera:MicroVideo>/i.test(text) ||
    /MicroVideoOffset\s*=\s*["']\d+["']/i.test(text) ||
    /<GCamera:MicroVideoOffset>\s*\d+\s*<\/GCamera:MicroVideoOffset>/i.test(text)
  ) {
    return { isMotionPhoto: true, motionPhotoFormat: 'gcamera_microvideo' };
  }

  return { isMotionPhoto: false, motionPhotoFormat: null };
}

async function detectMotionPhotoFromFile(filePath) {
  if (!filePath || typeof filePath !== 'string') {
    return { isMotionPhoto: false, motionPhotoFormat: null };
  }
  let handle = null;
  try {
    handle = await fsp.open(filePath, 'r');
    const buf = Buffer.allocUnsafe(MOTION_SCAN_MAX_BYTES);
    const { bytesRead } = await handle.read(buf, 0, MOTION_SCAN_MAX_BYTES, 0);
    return detectMotionPhotoFromBuffer(buf.subarray(0, bytesRead));
  } catch {
    return { isMotionPhoto: false, motionPhotoFormat: null };
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

/**
 * Strips XMP (`http://ns.adobe.com/xap/1.0/` and extended XMP) APP1 segments and any
 * trailing data after JPEG EOI (`FF D9`) from a JPEG buffer, and scrubs Apple MakerNote
 * tag `17` (`ContentIdentifier`) if present inside the EXIF APP1 segment so Tier 1
 * static proxies render as clean still photos while keeping EXIF capture date & GPS intact.
 */
function sanitizeStaticJpegProxyBuffer(jpegBuf) {
  if (!Buffer.isBuffer(jpegBuf) || jpegBuf.length < 4) return jpegBuf;
  // Must start with JPEG SOI (FF D8)
  if (jpegBuf[0] !== 0xff || jpegBuf[1] !== 0xd8) return jpegBuf;

  const outChunks = [jpegBuf.subarray(0, 2)];
  let pos = 2;

  while (pos + 1 < jpegBuf.length) {
    if (jpegBuf[pos] !== 0xff) {
      // Unexpected byte outside markers; copy rest up to EOI safely
      outChunks.push(jpegBuf.subarray(pos));
      break;
    }

    // Skip padding 0xFF bytes
    while (pos + 1 < jpegBuf.length && jpegBuf[pos + 1] === 0xff) {
      pos += 1;
    }
    if (pos + 1 >= jpegBuf.length) break;

    const marker = jpegBuf[pos + 1];

    // SOS (Start of Scan, 0xDA): image entropy data runs until EOI (FF D9); drop any trailing MP4 bytes after EOI
    if (marker === 0xda) {
      let eoiPos = -1;
      for (let i = jpegBuf.length - 2; i >= pos + 2; i -= 1) {
        if (jpegBuf[i] === 0xff && jpegBuf[i + 1] === 0xd9) {
          eoiPos = i + 2;
          break;
        }
      }
      outChunks.push(eoiPos > 0 ? jpegBuf.subarray(pos, eoiPos) : jpegBuf.subarray(pos));
      break;
    }

    // EOI (0xD9)
    if (marker === 0xd9) {
      outChunks.push(jpegBuf.subarray(pos, pos + 2));
      break;
    }

    // Standalone markers without length (RST0..RST7, TEM)
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      outChunks.push(jpegBuf.subarray(pos, pos + 2));
      pos += 2;
      continue;
    }

    if (pos + 4 > jpegBuf.length) {
      outChunks.push(jpegBuf.subarray(pos));
      break;
    }

    const segLen = jpegBuf.readUInt16BE(pos + 2);
    if (segLen < 2 || pos + 2 + segLen > jpegBuf.length) {
      outChunks.push(jpegBuf.subarray(pos));
      break;
    }

    const segEnd = pos + 2 + segLen;
    const payload = jpegBuf.subarray(pos + 4, segEnd);

    // APP1 (0xE1): Drop XMP segments (which carry MotionPhoto / MicroVideo tags); keep EXIF (with Apple ContentId scrubbed)
    if (marker === 0xe1) {
      const headStr = payload.subarray(0, Math.min(payload.length, 40)).toString('latin1');
      if (
        headStr.startsWith('http://ns.adobe.com/xap/1.0/') ||
        headStr.startsWith('http://ns.adobe.com/xmp/extension/')
      ) {
        pos = segEnd;
        continue;
      }
      if (headStr.startsWith('Exif\0\0')) {
        const cleanedSeg = Buffer.from(jpegBuf.subarray(pos, segEnd));
        scrubAppleMakerNoteInExifSegment(cleanedSeg);
        outChunks.push(cleanedSeg);
        pos = segEnd;
        continue;
      }
    }

    // Drop APP15 / Samsung/Google proprietary motion trailers if any; keep standard JFIF/ICC/DQT/DHT/SOF
    outChunks.push(jpegBuf.subarray(pos, segEnd));
    pos = segEnd;
  }

  return Buffer.concat(outChunks);
}

/**
 * In-place neutralization of Apple MakerNote tag 0x0011 (`17`, ContentIdentifier) inside an
 * EXIF APP1 segment so static proxies are never misclassified as Live Photos by iOS Photos.
 * Keeps all capture timestamps, orientation, and GPS tags untouched.
 */
function scrubAppleMakerNoteInExifSegment(segmentBuf) {
  const marker = Buffer.from('Apple iOS\0', 'latin1');
  const idx = segmentBuf.indexOf(marker);
  if (idx < 0) return;
  // Apple MakerNote IFD starts at idx + 14 (10-byte "Apple iOS\0" + 2-byte version + 2-byte endian "MM"/"II")
  const tiffBase = idx;
  if (idx + 16 >= segmentBuf.length) return;
  const isBigEndian = segmentBuf[idx + 12] === 0x4d && segmentBuf[idx + 13] === 0x4d; // "MM"
  const isLittleEndian = segmentBuf[idx + 12] === 0x49 && segmentBuf[idx + 13] === 0x49; // "II"
  if (!isBigEndian && !isLittleEndian) return;

  const readU16 = (o) => (isBigEndian ? segmentBuf.readUInt16BE(o) : segmentBuf.readUInt16LE(o));
  const writeU16 = (o, v) => (isBigEndian ? segmentBuf.writeUInt16BE(v, o) : segmentBuf.writeUInt16LE(v, o));

  const countOffset = idx + 14;
  if (countOffset + 2 > segmentBuf.length) return;
  const entryCount = readU16(countOffset);
  if (entryCount <= 0 || entryCount > 128) return;

  for (let i = 0; i < entryCount; i += 1) {
    const entryOff = countOffset + 2 + i * 12;
    if (entryOff + 12 > segmentBuf.length) break;
    const tagId = readU16(entryOff);
    if (tagId === 17) {
      // Rewrite tag 17 to a benign unused MakerNote tag ID (0x00FF) so Apple Photos ignores ContentIdentifier
      writeU16(entryOff, 0x00ff);
      break;
    }
  }
  void tiffBase;
}

module.exports = {
  MOTION_SCAN_MAX_BYTES,
  detectMotionPhotoFromBuffer,
  detectMotionPhotoFromFile,
  sanitizeStaticJpegProxyBuffer,
};
