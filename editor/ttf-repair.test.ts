import { assert, test } from 'orca/testing';
import { repairTrueTypeFont } from './ttf-repair';

function checksumBytes(bytes: Uint8Array): number {
  let sum = 0;
  const aligned = bytes.byteLength & ~3;
  for (let i = 0; i < aligned; i += 4) {
    const word =
      ((bytes[i]! << 24) |
        (bytes[i + 1]! << 16) |
        (bytes[i + 2]! << 8) |
        bytes[i + 3]!) >>>
      0;
    sum = (sum + word) >>> 0;
  }
  const rem = bytes.byteLength & 3;
  if (rem > 0) {
    const b0 = bytes[aligned] ?? 0;
    const b1 = rem > 1 ? (bytes[aligned + 1] ?? 0) : 0;
    const b2 = rem > 2 ? (bytes[aligned + 2] ?? 0) : 0;
    sum = (sum + (((b0 << 24) | (b1 << 16) | (b2 << 8)) >>> 0)) >>> 0;
  }
  return sum >>> 0;
}

function buildSyntheticTtf(): { bytes: Uint8Array; compositeOffset: number } {
  // Header (12) + 4 table records (64) = 76
  // head: offset 76, len 54 (padded to 132)
  // maxp: offset 132, len 6 (padded to 140)
  // loca: offset 140, len 8 (4 uint16 entries for 3 glyphs) -> ends at 148
  // glyf: offset 148, len 50 (glyph0: 12B, glyph1: 12B, glyph2 composite: 26B) -> padded to 200
  const bytes = new Uint8Array(200);
  const view = new DataView(bytes.buffer);

  view.setUint32(0, 0x00010000, false);
  view.setUint16(4, 4, false);

  const records: Array<[string, number, number]> = [
    ['glyf', 148, 50],
    ['head', 76, 54],
    ['loca', 140, 8],
    ['maxp', 132, 6]
  ];
  records.forEach(([tag, offset, length], i) => {
    const dir = 12 + i * 16;
    for (let c = 0; c < 4; c++) {
      bytes[dir + c] = tag.charCodeAt(c);
    }
    view.setUint32(dir + 8, offset, false);
    view.setUint32(dir + 12, length, false);
  });

  // head: indexToLocFormat = 0 (short) at +50
  view.setInt16(76 + 50, 0, false);

  // maxp: numGlyphs = 3 at +4
  view.setUint16(132 + 4, 3, false);

  // loca: [0, 6, 12, 25] -> byte offsets [0, 12, 24, 50]
  view.setUint16(140, 0, false);
  view.setUint16(142, 6, false);
  view.setUint16(144, 12, false);
  view.setUint16(146, 25, false);

  // glyph 0 (simple, 1 contour): [10, 100, 200, 400]
  view.setInt16(148, 1, false);
  view.setInt16(150, 10, false);
  view.setInt16(152, 100, false);
  view.setInt16(154, 200, false);
  view.setInt16(156, 400, false);

  // glyph 1 (simple, 2 contours): [50, 500, 300, 800]
  view.setInt16(160, 2, false);
  view.setInt16(162, 50, false);
  view.setInt16(164, 500, false);
  view.setInt16(166, 300, false);
  view.setInt16(168, 800, false);

  // glyph 2 (composite, -1): stored bbox shifted down by -145 -> [10, -45, 300, 655]
  const compOff = 172;
  view.setInt16(compOff, -1, false);
  view.setInt16(compOff + 2, 10, false);
  view.setInt16(compOff + 4, -45, false);
  view.setInt16(compOff + 6, 300, false);
  view.setInt16(compOff + 8, 655, false);

  // Component 0: subGid=0, dx=0, dy=0, MORE_COMPONENTS | ARG_1_AND_2_ARE_WORDS | ARGS_ARE_XY_VALUES
  view.setUint16(compOff + 10, 0x0023, false);
  view.setUint16(compOff + 12, 0, false);
  view.setInt16(compOff + 14, 0, false);
  view.setInt16(compOff + 16, 0, false);

  // Component 1: subGid=1, dx=0, dy=0, ARG_1_AND_2_ARE_WORDS | ARGS_ARE_XY_VALUES
  view.setUint16(compOff + 18, 0x0003, false);
  view.setUint16(compOff + 20, 1, false);
  view.setInt16(compOff + 22, 0, false);
  view.setInt16(compOff + 24, 0, false);

  return { bytes, compositeOffset: compOff };
}

function readGlyphYMax(bytes: Uint8Array, gid: number): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const numTables = view.getUint16(4, false);
  let headOff = 0;
  let locaOff = 0;
  let glyfOff = 0;

  for (let i = 0; i < numTables; i++) {
    const dir = 12 + i * 16;
    const tag = String.fromCharCode(
      bytes[dir]!,
      bytes[dir + 1]!,
      bytes[dir + 2]!,
      bytes[dir + 3]!
    );
    const off = view.getUint32(dir + 8, false);
    if (tag === 'head') headOff = off;
    else if (tag === 'loca') locaOff = off;
    else if (tag === 'glyf') glyfOff = off;
  }

  const indexToLocFormat = view.getInt16(headOff + 50, false);
  const rel =
    indexToLocFormat === 1
      ? view.getUint32(locaOff + gid * 4, false)
      : view.getUint16(locaOff + gid * 2, false) * 2;
  return view.getInt16(glyfOff + rel + 8, false);
}

test('repairs composite glyph bounding boxes in synthetic TTF and maintains SFNT checksum', () => {
  const { bytes, compositeOffset } = buildSyntheticTtf();
  const view = new DataView(bytes.buffer);

  const first = repairTrueTypeFont(bytes);
  assert.equal(first.compositeBboxesFixed, 1);

  assert.equal(view.getInt16(compositeOffset + 2, false), 10);
  assert.equal(view.getInt16(compositeOffset + 4, false), 100);
  assert.equal(view.getInt16(compositeOffset + 6, false), 300);
  assert.equal(view.getInt16(compositeOffset + 8, false), 800);
  assert.equal(checksumBytes(bytes), 0xb1b0afba);

  const second = repairTrueTypeFont(bytes);
  assert.equal(second.compositeBboxesFixed, 0);
});

test('ignores empty, non-TTF (OTTO), and truncated font buffers safely', () => {
  assert.equal(repairTrueTypeFont(new Uint8Array(0)).compositeBboxesFixed, 0);

  const otto = new Uint8Array(12);
  otto.set([0x4f, 0x54, 0x54, 0x4f], 0); // 'OTTO'
  assert.equal(repairTrueTypeFont(otto).compositeBboxesFixed, 0);

  const truncated = new Uint8Array([0x00, 0x01, 0x00, 0x00, 0x00, 0x04]);
  assert.equal(repairTrueTypeFont(truncated).compositeBboxesFixed, 0);
});

test('fixes all 10,749 clipped composite glyphs in Hancom HBatang.TTF while skipping valid HANBatang.ttf', async () => {
  const fs = await import('node:fs');

  const hbatangPath =
    '/Applications/Hancom Office HWP.app/Contents/Resources/Hnc/Shared/TTF/Install/HBatang.TTF';
  if (fs.existsSync(hbatangPath)) {
    const bytes = new Uint8Array(fs.readFileSync(hbatangPath));
    const stats = repairTrueTypeFont(bytes);
    assert.equal(stats.compositeBboxesFixed, 10749);
    assert.equal(readGlyphYMax(bytes, 19600), 786); // 균
    assert.equal(readGlyphYMax(bytes, 21837), 809); // 뚝
    assert.equal(readGlyphYMax(bytes, 27732), 856); // 춤
    assert.equal(readGlyphYMax(bytes, 24784), 839); // 술
    assert.equal(checksumBytes(bytes), 0xb1b0afba);
  }

  const hanBatangPath =
    '/Applications/Hancom Office HWP.app/Contents/Resources/Hnc/Shared/TTF/Install/HANBatang.ttf';
  if (fs.existsSync(hanBatangPath)) {
    const bytes = new Uint8Array(fs.readFileSync(hanBatangPath));
    const stats = repairTrueTypeFont(bytes);
    assert.equal(stats.compositeBboxesFixed, 0);
  }
});

test('skips repair if the head table starts inside the directory', () => {
  const { bytes } = buildSyntheticTtf();
  new DataView(bytes.buffer).setUint32(12 + 16 + 8, 0);
  const before = bytes.slice();
  assert.equal(repairTrueTypeFont(bytes).compositeBboxesFixed, 0);
  assert.deepEqual(bytes, before);
});
