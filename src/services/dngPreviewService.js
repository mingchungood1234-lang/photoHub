/**
 * ZERO-DEPENDENCY DNG EMBEDDED JPEG PREVIEW EXTRACTOR
 *
 * DNG (Adobe Digital Negative, including iPhone ProRAW & Android DNG) uses a TIFF container.
 * Feeding raw `.dng` files directly to `sharp` (`libtiff`) or standard `ffmpeg` decodes the
 * unprocessed Bayer/CFA sensor plane without demosaicing or white balance, producing solid
 * green or heavily green-tinted thumbnails/previews.
 *
 * This service walks TIFF IFD0, chained IFDs, and `SubIFDs` (0x014A) using bounded random
 * file-handle reads (`fsp.open`, never loading 50-100 MB DNGs into RAM) or in-memory Buffers,
 * locates standard baseline/progressive embedded JPEG previews while strictly rejecting
 * CFA/LinearRaw and Lossless-JPEG (SOF3) raw sensor streams, and returns the largest valid
 * preview JPEG along with IFD orientation metadata.
 */

const fsp = require('fs/promises');
const path = require('path');

const TAG_COMPRESSION = 0x0103;
const TAG_PHOTOMETRIC = 0x0106;
const TAG_STRIP_OFFSETS = 0x0111;
const TAG_ORIENTATION = 0x0112;
const TAG_STRIP_BYTE_COUNTS = 0x0117;
const TAG_SUB_IFDS = 0x014a;
const TAG_JPEG_OFFSET = 0x0201;
const TAG_JPEG_LENGTH = 0x0202;
const TAG_DNG_VERSION = 0xc612;

const PHOTOMETRIC_RGB = 2;
const PHOTOMETRIC_YCBCR = 6;
const PHOTOMETRIC_CFA = 32803;
const PHOTOMETRIC_LINEAR_RAW = 34892;

const VALID_JPEG_SOF = new Set([0xc0, 0xc1, 0xc2]);
const LOSSLESS_JPEG_SOF = new Set([0xc3, 0xc7, 0xcb, 0xcf]);

const MAX_IFDS_TO_WALK = 64;
const MAX_IFD_ENTRIES = 512;
const MAX_PREVIEW_BYTES = 50 * 1024 * 1024;
const JPEG_HEADER_PROBE_BYTES = 65536;

function isDngFilename(name = '') {
  return path.extname(String(name || '')).toLowerCase() === '.dng';
}

function createBufferReader(buf) {
  return {
    size: buf.length,
    async readSlice(offset, length) {
      if (offset < 0 || length <= 0 || offset >= buf.length) return Buffer.alloc(0);
      const end = Math.min(buf.length, offset + length);
      return buf.subarray(offset, end);
    },
  };
}

function createFileReader(fh, fileSize) {
  return {
    size: fileSize,
    async readSlice(offset, length) {
      if (offset < 0 || length <= 0 || offset >= fileSize) return Buffer.alloc(0);
      const clamped = Math.min(length, fileSize - offset);
      const out = Buffer.allocUnsafe(clamped);
      const { bytesRead } = await fh.read(out, 0, clamped, offset);
      return out.subarray(0, bytesRead);
    },
  };
}

function makeEndianHelpers(le) {
  return {
    u16(buf, off) {
      if (off < 0 || off + 2 > buf.length) return 0;
      return le ? buf.readUInt16LE(off) : buf.readUInt16BE(off);
    },
    u32(buf, off) {
      if (off < 0 || off + 4 > buf.length) return 0;
      return le ? buf.readUInt32LE(off) : buf.readUInt32BE(off);
    },
  };
}

function tiffTypeByteSize(type) {
  switch (type) {
    case 1: // BYTE
    case 2: // ASCII
    case 6: // SBYTE
    case 7: // UNDEFINED
      return 1;
    case 3: // SHORT
    case 8: // SSHORT
      return 2;
    case 4: // LONG
    case 9: // SLONG
    case 11: // FLOAT
    case 13: // IFD
      return 4;
    case 5: // RATIONAL
    case 10: // SRATIONAL
    case 12: // DOUBLE
      return 8;
    default:
      return 0;
  }
}

async function readTiffUintArray(reader, entry, r) {
  if (!entry || entry.count <= 0) return [];
  const elemSize = tiffTypeByteSize(entry.type);
  if (elemSize !== 1 && elemSize !== 2 && elemSize !== 4) return [];
  const count = Math.min(entry.count, 32);
  const totalBytes = count * elemSize;

  let dataBuf;
  if (entry.count * elemSize <= 4) {
    dataBuf = entry.inlineBytes;
  } else {
    const dataOffset = r.u32(entry.inlineBytes, 0);
    if (dataOffset <= 0 || dataOffset + totalBytes > reader.size) return [];
    dataBuf = await reader.readSlice(dataOffset, totalBytes);
    if (dataBuf.length < totalBytes) return [];
  }

  const values = [];
  for (let i = 0; i < count; i++) {
    const off = i * elemSize;
    if (elemSize === 1) values.push(dataBuf[off]);
    else if (elemSize === 2) values.push(r.u16(dataBuf, off));
    else values.push(r.u32(dataBuf, off));
  }
  return values;
}

async function readTiffSingleUint(reader, entry, r) {
  const arr = await readTiffUintArray(reader, entry, r);
  return arr.length > 0 ? arr[0] : null;
}

async function readIfd(reader, ifdOffset, r) {
  if (ifdOffset <= 0 || ifdOffset + 2 > reader.size) return null;
  const countBuf = await reader.readSlice(ifdOffset, 2);
  if (countBuf.length < 2) return null;
  const rawCount = r.u16(countBuf, 0);
  if (rawCount === 0) {
    const nextBuf = await reader.readSlice(ifdOffset + 2, 4);
    const nextIfdOffset = nextBuf.length === 4 ? r.u32(nextBuf, 0) : 0;
    return { tags: new Map(), nextIfdOffset };
  }
  const count = Math.min(rawCount, MAX_IFD_ENTRIES);
  const bytesNeeded = count * 12 + 4;
  const entriesBuf = await reader.readSlice(ifdOffset + 2, bytesNeeded);
  if (entriesBuf.length < count * 12) return null;

  const tags = new Map();
  for (let i = 0; i < count; i++) {
    const base = i * 12;
    const tag = r.u16(entriesBuf, base);
    const type = r.u16(entriesBuf, base + 2);
    const valCount = r.u32(entriesBuf, base + 4);
    const inlineBytes = Buffer.from(entriesBuf.subarray(base + 8, base + 12));
    tags.set(tag, { tag, type, count: valCount, inlineBytes });
  }

  const nextIfdOffset =
    rawCount <= MAX_IFD_ENTRIES && entriesBuf.length >= count * 12 + 4
      ? r.u32(entriesBuf, count * 12)
      : 0;
  return { tags, nextIfdOffset };
}

/**
 * Checks whether an APP1 Exif payload inside a JPEG contains an explicit Orientation (0x0112) tag.
 */
function exifPayloadHasOrientation(buf, tiffStart, limitEnd) {
  if (tiffStart < 0 || tiffStart + 8 > limitEnd || limitEnd > buf.length) return false;
  const endian = buf.toString('ascii', tiffStart, tiffStart + 2);
  if (endian !== 'II' && endian !== 'MM') return false;
  const r = makeEndianHelpers(endian === 'II');
  if (r.u16(buf, tiffStart + 2) !== 0x002a) return false;
  const ifd0Off = tiffStart + r.u32(buf, tiffStart + 4);
  if (ifd0Off < tiffStart || ifd0Off + 2 > limitEnd) return false;
  const count = Math.min(r.u16(buf, ifd0Off), 256);
  for (let i = 0; i < count; i++) {
    const entryOff = ifd0Off + 2 + i * 12;
    if (entryOff + 12 > limitEnd) break;
    if (r.u16(buf, entryOff) === TAG_ORIENTATION) {
      return true;
    }
  }
  return false;
}

/**
 * Validates that a candidate preview buffer is a standard baseline/extended/progressive JPEG
 * (SOF0/SOF1/SOF2) and NOT a Lossless JPEG (SOF3/SOF7/SOF11/SOF15) used for raw CFA sensor data.
 */
function inspectJpegHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;

  let pos = 2;
  let hasExifOrientation = false;
  while (pos + 2 <= buf.length) {
    while (pos < buf.length && buf[pos] === 0xff && buf[pos + 1] === 0xff) {
      pos += 1;
    }
    if (pos + 2 > buf.length || buf[pos] !== 0xff) break;
    const marker = buf[pos + 1];
    if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS without SOF
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      pos += 2;
      continue;
    }
    if (pos + 4 > buf.length) break;
    const segLen = buf.readUInt16BE(pos + 2);
    if (segLen < 2) break;

    if (LOSSLESS_JPEG_SOF.has(marker)) {
      return null; // Reject Lossless JPEG raw sensor stream
    }
    if (VALID_JPEG_SOF.has(marker)) {
      const height = pos + 7 <= buf.length ? buf.readUInt16BE(pos + 5) : 0;
      const width = pos + 9 <= buf.length ? buf.readUInt16BE(pos + 7) : 0;
      return { valid: true, sof: marker, width, height, hasExifOrientation };
    }

    if (
      marker === 0xe1 &&
      segLen >= 16 &&
      pos + 10 <= buf.length &&
      buf.toString('ascii', pos + 4, pos + 10) === 'Exif\0\0'
    ) {
      const segEnd = Math.min(buf.length, pos + 2 + segLen);
      if (exifPayloadHasOrientation(buf, pos + 10, segEnd)) {
        hasExifOrientation = true;
      }
    }

    pos += 2 + segLen;
  }
  return null;
}

async function parseTiffHeaderFromReader(reader) {
  if (!reader || reader.size < 16) return null;
  const hdr = await reader.readSlice(0, 8);
  if (hdr.length < 8) return null;
  const endian = hdr.toString('ascii', 0, 2);
  if (endian !== 'II' && endian !== 'MM') return null;
  const le = endian === 'II';
  const r = makeEndianHelpers(le);
  if (r.u16(hdr, 2) !== 0x002a) return null;
  const ifd0Offset = r.u32(hdr, 4);
  if (ifd0Offset <= 0 || ifd0Offset + 2 > reader.size) return null;
  return { le, r, ifd0Offset };
}

async function hasDngVersionTagWithReader(reader) {
  const header = await parseTiffHeaderFromReader(reader);
  if (!header) return false;
  const ifd0 = await readIfd(reader, header.ifd0Offset, header.r);
  return Boolean(ifd0 && ifd0.tags.has(TAG_DNG_VERSION));
}

/**
 * Returns true if the source is a DNG file (either by `.dng` extension or by TIFF `DNGVersion` 0xC612 tag).
 */
async function isDngSource({ sourcePath = null, sourceBuffer = null, originalName = '' } = {}) {
  if (isDngFilename(originalName) || isDngFilename(sourcePath)) {
    return true;
  }
  if (Buffer.isBuffer(sourceBuffer) && sourceBuffer.length >= 16) {
    try {
      return await hasDngVersionTagWithReader(createBufferReader(sourceBuffer));
    } catch {
      return false;
    }
  }
  if (sourcePath && typeof sourcePath === 'string') {
    let fh = null;
    try {
      fh = await fsp.open(sourcePath, 'r');
      const stat = await fh.stat();
      return await hasDngVersionTagWithReader(createFileReader(fh, stat.size));
    } catch {
      return false;
    } finally {
      if (fh) await fh.close().catch(() => {});
    }
  }
  return false;
}

async function extractFromReader(reader, { requireDngTag = false } = {}) {
  const header = await parseTiffHeaderFromReader(reader);
  if (!header) return null;

  const { r, ifd0Offset } = header;
  const visited = new Set();
  const queue = [ifd0Offset];
  let walked = 0;
  let ifd0Orientation = null;
  let sawDngVersion = false;
  const candidates = [];

  while (queue.length > 0 && walked < MAX_IFDS_TO_WALK) {
    const ifdOff = queue.shift();
    if (!ifdOff || ifdOff <= 0 || ifdOff >= reader.size || visited.has(ifdOff)) continue;
    visited.add(ifdOff);
    walked += 1;

    const ifd = await readIfd(reader, ifdOff, r);
    if (!ifd) continue;

    if (ifdOff === ifd0Offset) {
      sawDngVersion = ifd.tags.has(TAG_DNG_VERSION);
      if (requireDngTag && !sawDngVersion) {
        return null;
      }
      const orientVal = await readTiffSingleUint(reader, ifd.tags.get(TAG_ORIENTATION), r);
      if (orientVal && orientVal >= 1 && orientVal <= 8) {
        ifd0Orientation = orientVal;
      }
    }

    if (ifd.nextIfdOffset > 0 && !visited.has(ifd.nextIfdOffset)) {
      queue.push(ifd.nextIfdOffset);
    }

    const subIfdsEntry = ifd.tags.get(TAG_SUB_IFDS);
    if (subIfdsEntry) {
      const subOffsets = await readTiffUintArray(reader, subIfdsEntry, r);
      for (const subOff of subOffsets) {
        if (subOff > 0 && subOff < reader.size && !visited.has(subOff)) {
          queue.push(subOff);
        }
      }
    }

    const photometric = await readTiffSingleUint(reader, ifd.tags.get(TAG_PHOTOMETRIC), r);
    if (photometric === PHOTOMETRIC_CFA || photometric === PHOTOMETRIC_LINEAR_RAW) {
      continue; // Never treat CFA or LinearRaw sensor planes as embedded JPEG previews
    }

    const ifdOrient = await readTiffSingleUint(reader, ifd.tags.get(TAG_ORIENTATION), r);
    const resolvedOrientation =
      ifdOrient && ifdOrient >= 1 && ifdOrient <= 8 ? ifdOrient : ifd0Orientation;

    // Candidate path A: JPEGInterchangeFormat (0x0201) + JPEGInterchangeFormatLength (0x0202)
    const jpegOff = await readTiffSingleUint(reader, ifd.tags.get(TAG_JPEG_OFFSET), r);
    const jpegLen = await readTiffSingleUint(reader, ifd.tags.get(TAG_JPEG_LENGTH), r);
    if (
      jpegOff > 0 &&
      jpegLen >= 16 &&
      jpegLen <= MAX_PREVIEW_BYTES &&
      jpegOff + jpegLen <= reader.size &&
      (photometric === null || photometric === PHOTOMETRIC_RGB || photometric === PHOTOMETRIC_YCBCR)
    ) {
      candidates.push({ offset: jpegOff, length: jpegLen, orientation: resolvedOrientation });
    }

    // Candidate path B: Compression 6 or 7 with single-strip StripOffsets (0x0111) + StripByteCounts (0x0117)
    const compression = await readTiffSingleUint(reader, ifd.tags.get(TAG_COMPRESSION), r);
    const stripOffEntry = ifd.tags.get(TAG_STRIP_OFFSETS);
    const stripLenEntry = ifd.tags.get(TAG_STRIP_BYTE_COUNTS);
    if (
      (compression === 7 || compression === 6) &&
      (photometric === PHOTOMETRIC_RGB || photometric === PHOTOMETRIC_YCBCR) &&
      stripOffEntry &&
      stripLenEntry &&
      stripOffEntry.count === 1 &&
      stripLenEntry.count === 1
    ) {
      const stripOff = await readTiffSingleUint(reader, stripOffEntry, r);
      const stripLen = await readTiffSingleUint(reader, stripLenEntry, r);
      if (
        stripOff > 0 &&
        stripLen >= 16 &&
        stripLen <= MAX_PREVIEW_BYTES &&
        stripOff + stripLen <= reader.size
      ) {
        candidates.push({ offset: stripOff, length: stripLen, orientation: resolvedOrientation });
      }
    }
  }

  if (candidates.length === 0) return null;

  // Prefer the largest valid baseline/progressive JPEG preview across all IFDs/SubIFDs
  candidates.sort((a, b) => b.length - a.length);
  const seenOffsets = new Set();

  for (const cand of candidates) {
    const dedupeKey = `${cand.offset}:${cand.length}`;
    if (seenOffsets.has(dedupeKey)) continue;
    seenOffsets.add(dedupeKey);

    const probeLen = Math.min(cand.length, JPEG_HEADER_PROBE_BYTES);
    const headBuf = await reader.readSlice(cand.offset, probeLen);
    const info = inspectJpegHeader(headBuf);
    if (!info || !info.valid) continue;

    const fullBuf =
      cand.length === headBuf.length
        ? Buffer.from(headBuf)
        : Buffer.from(await reader.readSlice(cand.offset, cand.length));
    if (fullBuf.length < 16) continue;

    return {
      buffer: fullBuf,
      orientation: cand.orientation || null,
      hasExifOrientation: Boolean(info.hasExifOrientation),
      width: info.width || 0,
      height: info.height || 0,
    };
  }

  return null;
}

/**
 * Extracts the largest valid embedded baseline/progressive JPEG preview from a DNG file or buffer.
 * Supports `{ sourcePath }` (random-access file reads) and `{ sourceBuffer }` (S3/in-memory).
 */
async function extractDngEmbeddedJpeg({
  sourcePath = null,
  sourceBuffer = null,
  requireDngTag = false,
} = {}) {
  if (Buffer.isBuffer(sourceBuffer) && sourceBuffer.length >= 16) {
    try {
      return await extractFromReader(createBufferReader(sourceBuffer), { requireDngTag });
    } catch {
      return null;
    }
  }

  if (sourcePath && typeof sourcePath === 'string') {
    let fh = null;
    try {
      fh = await fsp.open(sourcePath, 'r');
      const stat = await fh.stat();
      return await extractFromReader(createFileReader(fh, stat.size), { requireDngTag });
    } catch {
      return null;
    } finally {
      if (fh) await fh.close().catch(() => {});
    }
  }

  return null;
}

module.exports = {
  isDngFilename,
  isDngSource,
  extractDngEmbeddedJpeg,
  inspectJpegHeader,
};
