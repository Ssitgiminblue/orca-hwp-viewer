import { assert, test } from 'orca/testing';
import { buildPdfFromJpegPages, exportDocumentToPdfBytes } from './pdf-export';
import type { HwpDocument } from './vendor/rhwp/rhwp.js';

// Minimal syntactically valid JPEG header + EOI payload for unit testing structure/xref offsets
const SAMPLE_JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46,
  0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xd9
]);

function asciiSlice(bytes: Uint8Array, start: number, len: number): string {
  let out = '';
  const end = Math.min(bytes.byteLength, start + len);
  for (let i = start; i < end; i++) {
    out += String.fromCharCode(bytes[i]!);
  }
  return out;
}

test('builds valid multi-page PDF 1.4 structure with accurate xref byte offsets', () => {
  const pdf = buildPdfFromJpegPages([
    {
      widthPt: 595.28,
      heightPt: 841.89,
      pixelWidth: 1587,
      pixelHeight: 2245,
      jpegBytes: SAMPLE_JPEG
    },
    {
      widthPt: 841.89,
      heightPt: 595.28,
      pixelWidth: 2245,
      pixelHeight: 1587,
      jpegBytes: SAMPLE_JPEG
    }
  ]);

  const text = asciiSlice(pdf, 0, pdf.byteLength);
  assert.ok(text.startsWith('%PDF-1.4\n'));
  assert.ok(text.endsWith('%%EOF\n'));
  assert.ok(text.includes('/Count 2'));
  assert.ok(text.includes('/MediaBox [0 0 595.28 841.89]'));
  assert.ok(text.includes('/MediaBox [0 0 841.89 595.28]'));
  assert.ok(text.includes('/Filter /DCTDecode'));

  const xrefPos = text.indexOf('\nxref\n');
  assert.ok(xrefPos > 0);
  const startxrefMatch = /startxref\n(\d+)\n%%EOF\n$/.exec(text);
  assert.ok(startxrefMatch !== null);
  assert.equal(Number(startxrefMatch[1]), xrefPos + 1);

  const xrefSection = text.slice(xrefPos + 1);
  const lines = xrefSection.split('\n');
  assert.equal(lines[0], 'xref');
  assert.equal(lines[1], '0 9');
  assert.equal(lines[2], '0000000000 65535 f ');

  for (let objNum = 1; objNum <= 8; objNum++) {
    const entry = lines[2 + objNum];
    assert.ok(entry !== undefined);
    const match = /^(\d{10}) 00000 n $/.exec(entry);
    assert.ok(match !== null, `invalid xref entry: ${entry}`);
    const byteOffset = Number(match[1]);
    const expectedHeader = `${objNum} 0 obj\n`;
    assert.equal(asciiSlice(pdf, byteOffset, expectedHeader.length), expectedHeader);
  }
});

test('throws when given zero pages', () => {
  assert.throws(() => buildPdfFromJpegPages([]), /페이지/);
});

test('exportDocumentToPdfBytes rejects with AbortError when signal is already aborted', async () => {
  const ac = new AbortController();
  ac.abort();
  const fakeDoc = {
    pageCount() {
      throw new Error('should not read pageCount after abort');
    }
  } as unknown as HwpDocument;
  await assert.rejects(
    () => exportDocumentToPdfBytes(fakeDoc, { signal: ac.signal }),
    (err: unknown) => err instanceof Error && err.name === 'AbortError'
  );
});
