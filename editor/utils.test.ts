import { assert, test } from 'orca/testing';
import {
  DEFAULT_A4_HEIGHT,
  DEFAULT_A4_WIDTH,
  countCodePoints,
  decodeBase64ToBytes,
  defaultPageInfo,
  detectInitialColorScheme,
  escapeHtml,
  exportNameFromText,
  sanitizeExportFileName,
  toExactArrayBuffer
} from './utils';

test('toExactArrayBuffer returns backing buffer for full views and slices subarrays cleanly', () => {
  const full = new Uint8Array([10, 20, 30, 40]);
  const fullAb = toExactArrayBuffer(full);
  assert.equal(fullAb, full.buffer);
  assert.equal(fullAb.byteLength, 4);

  const sub = full.subarray(1, 3);
  const subAb = toExactArrayBuffer(sub);
  assert.notEqual(subAb, full.buffer);
  assert.deepEqual(Array.from(new Uint8Array(subAb)), [20, 30]);

  const emptyAb = toExactArrayBuffer(new Uint8Array(0));
  assert.equal(emptyAb.byteLength, 0);
});

test('decodeBase64ToBytes decodes ASCII, UTF-8, and arbitrary binary payloads', () => {
  assert.deepEqual(Array.from(decodeBase64ToBytes('')), []);

  const ascii = decodeBase64ToBytes(btoa('HWPX-Test'));
  assert.equal(new TextDecoder().decode(ascii), 'HWPX-Test');

  const raw = new Uint8Array([0x00, 0x7f, 0x80, 0xff, 0x50, 0x4b]);
  const encoded = Buffer.from(raw).toString('base64');
  assert.deepEqual(Array.from(decodeBase64ToBytes(encoded)), Array.from(raw));
});

test('defaultPageInfo produces standard A4 fallback geometry for the given page index', () => {
  const info = defaultPageInfo(3);
  assert.equal(info.pageIndex, 3);
  assert.equal(info.width, DEFAULT_A4_WIDTH);
  assert.equal(info.height, DEFAULT_A4_HEIGHT);
  assert.equal(info.sectionIndex, 0);
  assert.ok(info.marginLeft > 0 && info.marginTop > 0);
});

test('detectInitialColorScheme defaults to dark outside a browser DOM', () => {
  assert.equal(detectInitialColorScheme(), 'dark');
});

test('sanitizeExportFileName normalizes paths, extensions, invalid chars, length, and fallbacks', () => {
  assert.equal(sanitizeExportFileName('/sample/docs/학사일정_안내.hwpx'), '학사일정_안내');
  assert.equal(sanitizeExportFileName('C:\\work\\공고문.HWP'), '공고문');
  assert.equal(sanitizeExportFileName('보고서.hml'), '보고서');
  assert.equal(sanitizeExportFileName('..2026: 1학기*?"<>|\u0007계획안..'), '2026 1학기 계획안');
  assert.equal(sanitizeExportFileName('..2026: 1학기/계획*?"<>|\u0007안..', '한글 문서', false), '2026 1학기 계획 안');

  const longTitle = '가'.repeat(80);
  assert.equal(sanitizeExportFileName(longTitle).length, 60);

  assert.equal(sanitizeExportFileName(''), '한글 문서');
  assert.equal(sanitizeExportFileName('...///:::'), '한글 문서');
  assert.equal(sanitizeExportFileName('***', ''), '');
});

test('escapeHtml preserves literal entity text and escapes markup characters', () => {
  assert.equal(escapeHtml('&lt; <a title="한글">'), '&amp;lt; &lt;a title=&quot;한글&quot;&gt;');
});

test('exportNameFromText skips unusable lines and treats slashes as title punctuation', () => {
  assert.equal(exportNameFromText('...\r\nSample / title\nAnother line'), 'Sample title');
  assert.equal(exportNameFromText('***\n...?'), '');
});

test('countCodePoints counts Unicode scalar values across ASCII, Hangul, emoji, and empty strings', () => {
  assert.equal(countCodePoints(''), 0);
  assert.equal(countCodePoints('Hello'), 5);
  assert.equal(countCodePoints('한글테스트'), 5);
  assert.equal(countCodePoints('A😀BC'), 4);
  assert.equal(countCodePoints('😀😃😄'), 3);
  assert.equal(countCodePoints('가𠀋나'), 3);
});
