export interface TtfRepairStats {
  compositeBboxesFixed: number;
}

interface SfntTableEntry {
  dirOffset: number;
  offset: number;
  length: number;
}

type Bbox4 = [number, number, number, number];

const SFNT_TRUETYPE_1 = 0x00010000;
const SFNT_TRUETYPE_MAC = 0x74727565; // 'true'
const CHECKSUM_MAGIC = 0xb1b0afba;

const ARG_1_AND_2_ARE_WORDS = 0x0001;
const ARGS_ARE_XY_VALUES = 0x0002;
const WE_HAVE_A_SCALE = 0x0008;
const MORE_COMPONENTS = 0x0020;
const WE_HAVE_AN_X_AND_Y_SCALE = 0x0040;
const WE_HAVE_A_TWO_BY_TWO = 0x0080;
const AFFINE_TRANSFORM_MASK =
  WE_HAVE_A_SCALE | WE_HAVE_AN_X_AND_Y_SCALE | WE_HAVE_A_TWO_BY_TWO;

const MAX_COMPONENT_DEPTH = 4;

function clampInt16(value: number): number {
  if (value < -32768) return -32768;
  if (value > 32767) return 32767;
  return value;
}

/**
 * Sums big-endian uint32 words over a byte slice, zero-padding any trailing
 * non-4-byte-aligned bytes per the SFNT checksum specification.
 */
function computeSfntChecksum(bytes: Uint8Array, offset: number, length: number): number {
  let sum = 0;
  const alignedBytes = length & ~3;
  const alignedEnd = offset + alignedBytes;

  for (let i = offset; i < alignedEnd; i += 4) {
    const word =
      ((bytes[i]! << 24) |
        (bytes[i + 1]! << 16) |
        (bytes[i + 2]! << 8) |
        bytes[i + 3]!) >>>
      0;
    sum = (sum + word) >>> 0;
  }

  const rem = length & 3;
  if (rem > 0) {
    const tail = alignedEnd;
    const b0 = bytes[tail] ?? 0;
    const b1 = rem > 1 ? (bytes[tail + 1] ?? 0) : 0;
    const b2 = rem > 2 ? (bytes[tail + 2] ?? 0) : 0;
    const tailWord = ((b0 << 24) | (b1 << 16) | (b2 << 8)) >>> 0;
    sum = (sum + tailWord) >>> 0;
  }

  return sum >>> 0;
}

function parseRequiredTables(
  bytes: Uint8Array,
  view: DataView
): {
  head: SfntTableEntry;
  maxp: SfntTableEntry;
  loca: SfntTableEntry;
  glyf: SfntTableEntry;
} | null {
  if (bytes.byteLength < 12) {
    return null;
  }

  const sfntTag = view.getUint32(0, false);
  if (sfntTag !== SFNT_TRUETYPE_1 && sfntTag !== SFNT_TRUETYPE_MAC) {
    return null;
  }

  const numTables = view.getUint16(4, false);
  const directoryEnd = 12 + numTables * 16;
  if (bytes.byteLength < directoryEnd) {
    return null;
  }

  let head: SfntTableEntry | null = null;
  let maxp: SfntTableEntry | null = null;
  let loca: SfntTableEntry | null = null;
  let glyf: SfntTableEntry | null = null;

  for (let i = 0; i < numTables; i++) {
    const dirOffset = 12 + i * 16;
    const tag = String.fromCharCode(
      bytes[dirOffset]!,
      bytes[dirOffset + 1]!,
      bytes[dirOffset + 2]!,
      bytes[dirOffset + 3]!
    );
    const offset = view.getUint32(dirOffset + 8, false);
    const length = view.getUint32(dirOffset + 12, false);

    if ((length > 0 && offset < directoryEnd) || offset + length > bytes.byteLength) {
      return null;
    }

    if (tag === 'head') head = { dirOffset, offset, length };
    else if (tag === 'maxp') maxp = { dirOffset, offset, length };
    else if (tag === 'loca') loca = { dirOffset, offset, length };
    else if (tag === 'glyf') glyf = { dirOffset, offset, length };
  }

  if (
    !head ||
    !maxp ||
    !loca ||
    !glyf ||
    head.length < 54 ||
    maxp.length < 6 ||
    loca.length < 4 ||
    glyf.length < 10
  ) {
    return null;
  }

  return { head, maxp, loca, glyf };
}

/**
 * Repairs TrueType composite glyph bounding boxes in-place when their stored
 * `glyf` header bounds underestimate the union of translated component bounds.
 * Legacy Hancom/Hanyang TTFs shift composite `(ymin, ymax)` down by `-145`,
 * causing CoreText/Skia to clip the top of composite Hangul syllables.
 */
export function repairTrueTypeFont(bytes: Uint8Array): TtfRepairStats {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tables = parseRequiredTables(bytes, view);
  if (!tables) {
    return { compositeBboxesFixed: 0 };
  }

  const { head, maxp, loca, glyf } = tables;
  const indexToLocFormat = view.getInt16(head.offset + 50, false);
  if (indexToLocFormat !== 0 && indexToLocFormat !== 1) {
    return { compositeBboxesFixed: 0 };
  }

  const numGlyphs = view.getUint16(maxp.offset + 4, false);
  const requiredLocaBytes = (numGlyphs + 1) * (indexToLocFormat === 1 ? 4 : 2);
  if (numGlyphs === 0 || loca.length < requiredLocaBytes) {
    return { compositeBboxesFixed: 0 };
  }

  const getGlyphRange = (gid: number): [number, number] | null => {
    if (gid < 0 || gid >= numGlyphs) {
      return null;
    }
    let startRel: number;
    let endRel: number;
    if (indexToLocFormat === 1) {
      startRel = view.getUint32(loca.offset + gid * 4, false);
      endRel = view.getUint32(loca.offset + (gid + 1) * 4, false);
    } else {
      startRel = view.getUint16(loca.offset + gid * 2, false) * 2;
      endRel = view.getUint16(loca.offset + (gid + 1) * 2, false) * 2;
    }
    if (endRel > glyf.length || startRel > endRel) {
      return null;
    }
    return [glyf.offset + startRel, glyf.offset + endRel];
  };

  const resolveGlyphBbox = (gid: number, depth: number): Bbox4 | null => {
    if (depth > MAX_COMPONENT_DEPTH) {
      return null;
    }
    const range = getGlyphRange(gid);
    if (!range) {
      return null;
    }
    const [s, e] = range;
    if (e - s < 10) {
      return null;
    }

    const numberOfContours = view.getInt16(s, false);
    if (numberOfContours >= 0) {
      return [
        view.getInt16(s + 2, false),
        view.getInt16(s + 4, false),
        view.getInt16(s + 6, false),
        view.getInt16(s + 8, false)
      ];
    }

    let cxmin = 32767;
    let cymin = 32767;
    let cxmax = -32768;
    let cymax = -32768;
    let pos = s + 10;

    while (pos + 4 <= e) {
      const flags = view.getUint16(pos, false);
      const subGid = view.getUint16(pos + 2, false);
      pos += 4;

      if ((flags & ARGS_ARE_XY_VALUES) === 0 || (flags & AFFINE_TRANSFORM_MASK) !== 0) {
        return null;
      }

      let dx: number;
      let dy: number;
      if ((flags & ARG_1_AND_2_ARE_WORDS) !== 0) {
        if (pos + 4 > e) return null;
        dx = view.getInt16(pos, false);
        dy = view.getInt16(pos + 2, false);
        pos += 4;
      } else {
        if (pos + 2 > e) return null;
        dx = view.getInt8(pos);
        dy = view.getInt8(pos + 1);
        pos += 2;
      }

      const sub = resolveGlyphBbox(subGid, depth + 1);
      if (!sub) {
        return null;
      }

      cxmin = Math.min(cxmin, sub[0] + dx);
      cymin = Math.min(cymin, sub[1] + dy);
      cxmax = Math.max(cxmax, sub[2] + dx);
      cymax = Math.max(cymax, sub[3] + dy);

      if ((flags & MORE_COMPONENTS) === 0) {
        break;
      }
    }

    if (cxmin > cxmax || cymin > cymax) {
      return null;
    }

    return [
      clampInt16(cxmin),
      clampInt16(cymin),
      clampInt16(cxmax),
      clampInt16(cymax)
    ];
  };

  let compositeBboxesFixed = 0;

  for (let gid = 0; gid < numGlyphs; gid++) {
    const range = getGlyphRange(gid);
    if (!range) continue;
    const [s, e] = range;
    if (e - s < 10) continue;

    const numberOfContours = view.getInt16(s, false);
    if (numberOfContours >= 0) continue;

    const computed = resolveGlyphBbox(gid, 0);
    if (!computed) continue;

    const ox0 = view.getInt16(s + 2, false);
    const oy0 = view.getInt16(s + 4, false);
    const ox1 = view.getInt16(s + 6, false);
    const oy1 = view.getInt16(s + 8, false);

    if (
      computed[0] < ox0 ||
      computed[1] < oy0 ||
      computed[2] > ox1 ||
      computed[3] > oy1
    ) {
      view.setInt16(s + 2, computed[0], false);
      view.setInt16(s + 4, computed[1], false);
      view.setInt16(s + 6, computed[2], false);
      view.setInt16(s + 8, computed[3], false);
      compositeBboxesFixed += 1;
    }
  }

  if (compositeBboxesFixed === 0) {
    return { compositeBboxesFixed: 0 };
  }

  // Update glyf checksum, recompute head checksum with adjustment zeroed, then finalize file adjustment.
  view.setUint32(
    glyf.dirOffset + 4,
    computeSfntChecksum(bytes, glyf.offset, glyf.length),
    false
  );
  view.setUint32(head.offset + 8, 0, false);
  view.setUint32(
    head.dirOffset + 4,
    computeSfntChecksum(bytes, head.offset, head.length),
    false
  );
  const total = computeSfntChecksum(bytes, 0, bytes.byteLength);
  view.setUint32(head.offset + 8, (CHECKSUM_MAGIC - total) >>> 0, false);

  return { compositeBboxesFixed };
}
