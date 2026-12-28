/**
 * MOTION PHOTO BYTE VERIFIER & TIER 1 STATIC PROXY SANITIZER
 *
 * Dependency-free utilities for:
 *  1. Inspecting a small raw byte window (first 256 KB + last 256 KB, never decoding the image)
 *     to verify real Android Motion Photos:
 *       - Google Motion Photo 1.0 (`motion_photo_xmp`): `Camera:MotionPhoto="1"` + `Item:Semantic="MotionPhoto"`
 *         + positive `Item:Length` pointing to a trailing ISO BMFF `ftyp` box (rejects stale XMP without video).
 *       - HEIC/AVIF Motion Photo (`heic_mpvd`): ISO BMFF HEIC/HEIF/AVIF container with an `mpvd` box.
 *       - Legacy GCamera MicroVideo (`gcamera_microvideo`): `GCamera:MicroVideo="1"` + positive
 *         `GCamera:MicroVideoOffset` pointing to a trailing `ftyp` box.
 *       - Samsung Motion Photo (`samsung_sef`): Samsung SEF footer (`MotionPhoto_Data` + `ftyp` / `SEFT`).
 *  2. Stripping XMP MotionPhoto/MicroVideo segments, trailing MP4 bytes, and Apple MakerNote
 *     tag `17` (`ContentIdentifier`) from generated Tier 1 static JPEG proxies while preserving EXIF date & GPS.
 */

const fsp = require('fs/promises');

const MOTION_SCAN_MAX_BYTES = 256 * 1024; // 256 KB head/tail scan window
const VALID_MOTION_PHOTO_FORMATS = new Set([
  'motion_photo_xmp',
  'gcamera_microvideo',
  'samsung_sef',
  'heic_mpvd',
]);

const FTYP_MARKER = Buffer.from('ftyp', 'ascii');
const MPVD_MARKER = Buffer.from('mpvd', 'ascii');
const SEF_MOTION_MARKER = Buffer.from('MotionPhoto_Data', 'ascii');
const SEFT_MARKER = Buffer.from('SEFT', 'ascii');

function isHeicOrAvifHeader(headBuf) {
  if (!Buffer.isBuffer(headBuf) || headBuf.length < 12) return false;
  if (headBuf.compare(FTYP_MARKER, 0, 4, 4, 8) !== 0) return false;
  const brandSlice = headBuf.subarray(8, Math.min(headBuf.length, 48)).toString('ascii').toLowerCase();
  return /(?:heic|heix|hevc|hevx|mif1|msf1|avif|avis)/.test(brandSlice);
}

/**
 * Checks whether `buf` has an ISO BMFF box header (`[4-byte BE size][boxType]`) at `offset`.
 * Validates that the box size field is structurally plausible (0, 1 for 64-bit, or >= 8).
 */
function hasIsoBoxAt(buf, offset, boxTypeMarker) {
  if (!Buffer.isBuffer(buf) || offset < 0 || offset + 8 > buf.length) return false;
  if (buf.compare(boxTypeMarker, 0, 4, offset + 4, offset + 8) !== 0) return false;
  const boxSize = buf.readUInt32BE(offset);
  return boxSize === 0 || boxSize === 1 || boxSize >= 8;
}

/**
 * Checks whether `buf` contains a valid ISO BMFF box of `boxTypeMarker` (e.g., `ftyp` or `mpvd`)
 * starting at or after `fromIndex`.
 */
function findIsoBoxOffset(buf, boxTypeMarker, fromIndex = 0) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) return -1;
  let searchFrom = Math.max(4, fromIndex + 4);
  while (searchFrom + 4 <= buf.length) {
    const idx = buf.indexOf(boxTypeMarker, searchFrom);
    if (idx < 4) return -1;
    const boxStart = idx - 4;
    if (hasIsoBoxAt(buf, boxStart, boxTypeMarker)) {
      return boxStart;
    }
    searchFrom = idx + 4;
  }
  return -1;
}

/**
 * Extracts `Item:Length` associated with `Item:Semantic="MotionPhoto"` from XMP text.
 * Handles both attribute orderings (`Item:Semantic` before/after `Item:Length`) and XML element syntax.
 */
function extractMotionPhotoItemLength(xmpText) {
  // 1. Check within individual rdf:Description or Container:Item tags that contain Semantic="MotionPhoto"
  const tagRegex = /<[^>]*(?:Item:Semantic\s*=\s*["']MotionPhoto["']|<Item:Semantic>\s*MotionPhoto\s*<\/Item:Semantic>)[^>]*>/gi;
  let match;
  while ((match = tagRegex.exec(xmpText)) !== null) {
    const tag = match[0];
    const lenMatch = /Item:Length\s*=\s*["'](\d+)["']/i.exec(tag);
    if (lenMatch) {
      const parsed = Number(lenMatch[1]);
      if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
    }
  }

  // 2. Check element-style sibling `<Item:Semantic>MotionPhoto</Item:Semantic> ... <Item:Length>12345</Item:Length>`
  const blockRegex = /<Item:Semantic>\s*MotionPhoto\s*<\/Item:Semantic>[\s\S]{0,400}?<Item:Length>\s*(\d+)\s*<\/Item:Length>/i;
  const blockMatch = blockRegex.exec(xmpText);
  if (blockMatch) {
    const parsed = Number(blockMatch[1]);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  const reverseBlockRegex = /<Item:Length>\s*(\d+)\s*<\/Item:Length>[\s\S]{0,400}?<Item:Semantic>\s*MotionPhoto\s*<\/Item:Semantic>/i;
  const revMatch = reverseBlockRegex.exec(xmpText);
  if (revMatch) {
    const parsed = Number(revMatch[1]);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }

  // 3. Fallback: attribute near Semantic="MotionPhoto" within 320 chars in the same container item
  const semIdx = xmpText.search(/Item:Semantic\s*=\s*["']MotionPhoto["']/i);
  if (semIdx >= 0) {
    const windowStart = Math.max(0, semIdx - 200);
    const windowEnd = Math.min(xmpText.length, semIdx + 320);
    const snippet = xmpText.slice(windowStart, windowEnd);
    const nearLen = /Item:Length\s*=\s*["'](\d+)["']/i.exec(snippet);
    if (nearLen) {
      const parsed = Number(nearLen[1]);
      if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
    }
  }
  return 0;
}

function extractMicroVideoOffset(xmpText) {
  const attrMatch = /(?:GCamera:)?MicroVideoOffset\s*=\s*["'](\d+)["']/i.exec(xmpText);
  if (attrMatch) {
    const parsed = Number(attrMatch[1]);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  const elemMatch = /<(?:GCamera:)?MicroVideoOffset>\s*(\d+)\s*<\/(?:GCamera:)?MicroVideoOffset>/i.exec(xmpText);
  if (elemMatch) {
    const parsed = Number(elemMatch[1]);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

/**
 * Verifies whether a video box (`ftyp` or `mpvd`) exists at `expectedFileOffset`
 * using the available head/tail windows (and optional synchronous/pre-read probe buffer).
 */
function verifyVideoBoxAtOffset({
  headBuf,
  tailBuf,
  totalLength,
  expectedFileOffset,
  probeBuf = null,
  probeOffset = -1,
  allowMpvd = false,
}) {
  if (!Number.isSafeInteger(expectedFileOffset) || expectedFileOffset < 0 || expectedFileOffset >= totalLength) {
    return null;
  }

  const checkWindow = (buf, bufStartOffset) => {
    if (!Buffer.isBuffer(buf) || buf.length < 8) return null;
    const rel = expectedFileOffset - bufStartOffset;
    if (rel < 0 || rel + 8 > buf.length) return null;
    // Allow exact match or small alignment slack (e.g. MP4 padding / mpvd box header)
    for (const delta of [0, 8, -8, 4, -4, 16, -16]) {
      const pos = rel + delta;
      if (hasIsoBoxAt(buf, pos, FTYP_MARKER)) return 'ftyp';
      if (allowMpvd && hasIsoBoxAt(buf, pos, MPVD_MARKER)) return 'mpvd';
    }
    return null;
  };

  if (probeBuf && probeOffset >= 0) {
    const hit = checkWindow(probeBuf, probeOffset);
    if (hit) return hit;
  }

  const tailStartOffset = Math.max(0, totalLength - tailBuf.length);
  const tailHit = checkWindow(tailBuf, tailStartOffset);
  if (tailHit) return tailHit;

  const headHit = checkWindow(headBuf, 0);
  if (headHit) return headHit;

  return null;
}

/**
 * Verifies Motion Photo structure from head (up to 256 KB) + tail (up to 256 KB) + total file byte length.
 * Never decodes image pixels. Rejects stale XMP tags when no actual trailing video track exists.
 *
 * Returns `{ isMotionPhoto: boolean, motionPhotoFormat: 'motion_photo_xmp' | 'gcamera_microvideo' | 'samsung_sef' | 'heic_mpvd' | null }`.
 */
function detectMotionPhotoFromHeadAndTail(headBuf, tailBuf, totalLength, { probeBuf = null, probeOffset = -1 } = {}) {
  const head = Buffer.isBuffer(headBuf) ? headBuf : Buffer.alloc(0);
  const tail = Buffer.isBuffer(tailBuf) ? tailBuf : head;
  const total = Number.isSafeInteger(totalLength) && totalLength > 0 ? totalLength : Math.max(head.length, tail.length);

  if (head.length < 16 || total < 32) {
    return { isMotionPhoto: false, motionPhotoFormat: null };
  }

  const isHeic = isHeicOrAvifHeader(head);

  // 1. HEIC/AVIF embedded `mpvd` box (Motion Photo video track inside ISO BMFF)
  if (isHeic) {
    if (findIsoBoxOffset(head, MPVD_MARKER, 12) >= 0 || findIsoBoxOffset(tail, MPVD_MARKER, 0) >= 0) {
      return { isMotionPhoto: true, motionPhotoFormat: 'heic_mpvd' };
    }
  }

  // Latin1 preserves 1:1 byte-to-char mapping for ASCII XMP XML attributes without UTF-8 decode overhead
  const headText = head.subarray(0, Math.min(head.length, MOTION_SCAN_MAX_BYTES)).toString('latin1');
  const tailText = tail !== head ? tail.subarray(Math.max(0, tail.length - MOTION_SCAN_MAX_BYTES)).toString('latin1') : '';
  const combinedXmpText = tailText ? `${headText}\n${tailText}` : headText;

  // 2. Google Motion Photo 1.0 XMP:
  //    Must have Camera:MotionPhoto="1" AND Item:Semantic="MotionPhoto" AND positive Item:Length
  //    pointing to a real `ftyp` or `mpvd` box at EOF (prevents false positives on stale edited XMP).
  const hasMotionPhotoFlag =
    /Camera:MotionPhoto\s*=\s*["']1["']/i.test(combinedXmpText) ||
    /<Camera:MotionPhoto>\s*1\s*<\/Camera:MotionPhoto>/i.test(combinedXmpText);
  const hasMotionSemantic =
    /Item:Semantic\s*=\s*["']MotionPhoto["']/i.test(combinedXmpText) ||
    /<Item:Semantic>\s*MotionPhoto\s*<\/Item:Semantic>/i.test(combinedXmpText);

  if (hasMotionPhotoFlag && hasMotionSemantic) {
    const itemLength = extractMotionPhotoItemLength(combinedXmpText);
    if (itemLength > 0 && itemLength < total) {
      const videoOffset = total - itemLength;
      const boxHit = verifyVideoBoxAtOffset({
        headBuf: head,
        tailBuf: tail,
        totalLength: total,
        expectedFileOffset: videoOffset,
        probeBuf,
        probeOffset,
        allowMpvd: true,
      });
      if (boxHit === 'mpvd' || (boxHit === 'ftyp' && isHeic)) {
        return { isMotionPhoto: true, motionPhotoFormat: 'heic_mpvd' };
      }
      if (boxHit === 'ftyp') {
        return { isMotionPhoto: true, motionPhotoFormat: 'motion_photo_xmp' };
      }
      // Large video (> 256 KB tail window) in streaming mode where `videoOffset` lies before `tailStart`:
      // Verify the tail itself contains MP4 movie metadata (`moov`/`mdat`/`ftyp` or `trak`/`mvhd`) and not raw JPEG EOI at EOF
      const tailStart = Math.max(0, total - tail.length);
      if (videoOffset < tailStart && !probeBuf) {
        const endsWithJpegEoi = tail.length >= 2 && tail[tail.length - 2] === 0xff && tail[tail.length - 1] === 0xd9;
        const hasMp4TailBox =
          tail.includes(Buffer.from('moov', 'ascii')) ||
          tail.includes(Buffer.from('trak', 'ascii')) ||
          tail.includes(Buffer.from('mvhd', 'ascii')) ||
          findIsoBoxOffset(tail, FTYP_MARKER, 0) >= 0 ||
          findIsoBoxOffset(tail, MPVD_MARKER, 0) >= 0;
        if (!endsWithJpegEoi && hasMp4TailBox) {
          return { isMotionPhoto: true, motionPhotoFormat: isHeic ? 'heic_mpvd' : 'motion_photo_xmp' };
        }
      }
    }
  }

  // 3. Legacy Google GCamera MicroVideo:
  //    Must have GCamera:MicroVideo="1" AND positive GCamera:MicroVideoOffset pointing to trailing `ftyp`.
  const hasMicroVideoFlag =
    /GCamera:MicroVideo\s*=\s*["']1["']/i.test(combinedXmpText) ||
    /<GCamera:MicroVideo>\s*1\s*<\/GCamera:MicroVideo>/i.test(combinedXmpText);
  if (hasMicroVideoFlag) {
    const microOffset = extractMicroVideoOffset(combinedXmpText);
    if (microOffset > 0 && microOffset < total) {
      const videoOffset = total - microOffset;
      const boxHit = verifyVideoBoxAtOffset({
        headBuf: head,
        tailBuf: tail,
        totalLength: total,
        expectedFileOffset: videoOffset,
        probeBuf,
        probeOffset,
        allowMpvd: false,
      });
      if (boxHit === 'ftyp') {
        return { isMotionPhoto: true, motionPhotoFormat: 'gcamera_microvideo' };
      }
      const tailStart = Math.max(0, total - tail.length);
      if (videoOffset < tailStart && !probeBuf) {
        const endsWithJpegEoi = tail.length >= 2 && tail[tail.length - 2] === 0xff && tail[tail.length - 1] === 0xd9;
        const hasMp4TailBox =
          tail.includes(Buffer.from('moov', 'ascii')) ||
          tail.includes(Buffer.from('trak', 'ascii')) ||
          tail.includes(Buffer.from('mvhd', 'ascii')) ||
          findIsoBoxOffset(tail, FTYP_MARKER, 0) >= 0;
        if (!endsWithJpegEoi && hasMp4TailBox) {
          return { isMotionPhoto: true, motionPhotoFormat: 'gcamera_microvideo' };
        }
      }
    }
  }

  // 4. Samsung SEF Motion Photo (`MotionPhoto_Data` + trailing `ftyp` or `SEFT` footer)
  const sefIdxTail = tail.indexOf(SEF_MOTION_MARKER);
  const sefIdxHead = sefIdxTail < 0 ? head.indexOf(SEF_MOTION_MARKER) : -1;
  if (sefIdxTail >= 0) {
    const hasFtypAfter = findIsoBoxOffset(tail, FTYP_MARKER, sefIdxTail + SEF_MOTION_MARKER.length) >= 0;
    const hasSeftFooter = tail.indexOf(SEFT_MARKER, Math.max(0, tail.length - 64)) >= 0;
    if (hasFtypAfter || hasSeftFooter) {
      return { isMotionPhoto: true, motionPhotoFormat: 'samsung_sef' };
    }
  } else if (sefIdxHead >= 0) {
    const hasFtypAfter =
      findIsoBoxOffset(head, FTYP_MARKER, sefIdxHead + SEF_MOTION_MARKER.length) >= 0 ||
      findIsoBoxOffset(tail, FTYP_MARKER, 0) >= 0;
    const hasSeftFooter = tail.indexOf(SEFT_MARKER, Math.max(0, tail.length - 64)) >= 0;
    if (hasFtypAfter || hasSeftFooter) {
      return { isMotionPhoto: true, motionPhotoFormat: 'samsung_sef' };
    }
  }

  return { isMotionPhoto: false, motionPhotoFormat: null };
}

/**
 * Convenience single-buffer verifier (inspects first 256 KB + last 256 KB without decoding).
 */
function detectMotionPhotoFromBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 32) {
    return { isMotionPhoto: false, motionPhotoFormat: null };
  }
  const head = buf.length > MOTION_SCAN_MAX_BYTES ? buf.subarray(0, MOTION_SCAN_MAX_BYTES) : buf;
  const tail = buf.length > MOTION_SCAN_MAX_BYTES ? buf.subarray(buf.length - MOTION_SCAN_MAX_BYTES) : buf;
  // If an offset falls in the middle of a large in-memory buffer, pass the full buffer as probeBuf
  return detectMotionPhotoFromHeadAndTail(head, tail, buf.length, {
    probeBuf: buf.length > MOTION_SCAN_MAX_BYTES * 2 ? buf : null,
    probeOffset: buf.length > MOTION_SCAN_MAX_BYTES * 2 ? 0 : -1,
  });
}

/**
 * File-based Motion Photo verifier: reads at most first 256 KB, last 256 KB, and (if a declared
 * `Item:Length` or `GCamera:MicroVideoOffset` falls between head & tail) a tiny 64-byte probe
 * directly at `fileSize - offset` to verify the ISO BMFF `ftyp`/`mpvd` box header.
 */
async function detectMotionPhotoFromFile(filePath) {
  if (!filePath || typeof filePath !== 'string') {
    return { isMotionPhoto: false, motionPhotoFormat: null };
  }
  let handle = null;
  try {
    handle = await fsp.open(filePath, 'r');
    const stat = await handle.stat();
    const totalLength = Number(stat.size) || 0;
    if (totalLength < 32) {
      return { isMotionPhoto: false, motionPhotoFormat: null };
    }

    const headLen = Math.min(totalLength, MOTION_SCAN_MAX_BYTES);
    const headBuf = Buffer.allocUnsafe(headLen);
    const headRead = await handle.read(headBuf, 0, headLen, 0);
    const head = headBuf.subarray(0, headRead.bytesRead);

    let tail = head;
    if (totalLength > MOTION_SCAN_MAX_BYTES) {
      const tailLen = Math.min(totalLength, MOTION_SCAN_MAX_BYTES);
      const tailBuf = Buffer.allocUnsafe(tailLen);
      const tailRead = await handle.read(tailBuf, 0, tailLen, totalLength - tailLen);
      tail = tailBuf.subarray(0, tailRead.bytesRead);
    }

    // If XMP declares an offset outside the 256 KB tail window, do an exact 64-byte seek probe
    let probeBuf = null;
    let probeOffset = -1;
    const tailStart = Math.max(0, totalLength - tail.length);
    const xmpText = head.toString('latin1');
    const declaredLen = extractMotionPhotoItemLength(xmpText) || extractMicroVideoOffset(xmpText);
    if (declaredLen > 0 && declaredLen < totalLength) {
      const targetOff = totalLength - declaredLen;
      if (targetOff >= head.length && targetOff < tailStart) {
        const probeStart = Math.max(0, targetOff - 16);
        const probeSize = Math.min(64, totalLength - probeStart);
        const tmp = Buffer.allocUnsafe(probeSize);
        const res = await handle.read(tmp, 0, probeSize, probeStart);
        probeBuf = tmp.subarray(0, res.bytesRead);
        probeOffset = probeStart;
      }
    }

    return detectMotionPhotoFromHeadAndTail(head, tail, totalLength, { probeBuf, probeOffset });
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
      outChunks.push(jpegBuf.subarray(pos));
      break;
    }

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

    if (marker === 0xd9) {
      outChunks.push(jpegBuf.subarray(pos, pos + 2));
      break;
    }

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
      writeU16(entryOff, 0x00ff);
      break;
    }
  }
}

module.exports = {
  MOTION_SCAN_MAX_BYTES,
  VALID_MOTION_PHOTO_FORMATS,
  detectMotionPhotoFromBuffer,
  detectMotionPhotoFromHeadAndTail,
  detectMotionPhotoFromFile,
  sanitizeStaticJpegProxyBuffer,
};
