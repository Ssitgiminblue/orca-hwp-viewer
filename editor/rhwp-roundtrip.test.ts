import { assert, test } from 'orca/testing';
import { moveCaretByKey, selectCurrentContainer } from './caret-navigation';
import { applyParagraphFormat } from './doc-mutate';
import {
  applyCharFormatToSelection,
  deleteSelectionRange,
  deleteTextAt,
  getCursorRect,
  getParaLen,
  getSelectionRects,
  hitTestToCursor,
  insertTextAt,
  mergePrevParagraph,
  pasteContentAt,
  readCharPropsAt,
  readFootnoteInfo,
  readHeaderFooterInfo,
  readParaPropsAt,
  readSelectedPlainText,
  readSelectionCharProps,
  splitParagraphAt
} from './doc-ops';
import {
  exportDocumentBytes,
  initRhwpEngine,
  openHwpBytes,
  safeFreeDocument,
  syncCanvasMetrics
} from './engine';
import { deriveDocumentBaseName } from './export-menu';
import { exportPageSvg, exportToMarkdown, exportToPlainText, exportToStandaloneHtml } from './exporter';
import { SnapshotHistory } from './history';
import { resolvePageLink } from './page-links';
import {
  findAllMatches,
  getMatchHighlightRects,
  getMatchPageIndex,
  matchStillMatches,
  replaceAllMatches,
  replaceMatchAt
} from './search';
import { countCodePoints, toExactArrayBuffer } from './utils';
import type { BodyCursor, CellCursor, FootnoteCursor, HeaderFooterCursor, SelectionRect } from './types';

async function loadWasmBytes(): Promise<Uint8Array> {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const url = await import('node:url');
  const dir = path.join(path.dirname(url.fileURLToPath(import.meta.url)), 'vendor', 'rhwp');
  const manifest = JSON.parse(
    fs.readFileSync(path.join(dir, 'wasm-manifest.json'), 'utf8')
  ) as { encoding?: 'raw' | 'gzip'; parts: string[] };
  const chunks = manifest.parts.map((part) => fs.readFileSync(path.join(dir, part)));
  const combined =
    chunks.length === 1
      ? new Uint8Array(chunks[0])
      : (() => {
          const out = new Uint8Array(chunks.reduce((sum, c) => sum + c.byteLength, 0));
          let offset = 0;
          for (const c of chunks) {
            out.set(c, offset);
            offset += c.byteLength;
          }
          return out;
        })();

  if (manifest.encoding === 'gzip') {
    const zlib = await import('node:zlib');
    return new Uint8Array(zlib.gunzipSync(combined));
  }
  return combined;
}

let rhwpReady: Promise<void> | undefined;

function ensureRhwpReady(): Promise<void> {
  return rhwpReady ??= loadWasmBytes().then((bytes) => initRhwpEngine(toExactArrayBuffer(bytes)));
}

test('exports the MIME type of a body image to Markdown', async () => {
  await ensureRhwpReady();
  const { doc } = openHwpBytes(new Uint8Array(0), 'hwpx');
  try {
    const png = Uint8Array.from(atob(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4WQAAAAASUVORK5CYII='
    ), (c) => c.charCodeAt(0));
    doc.insertPicture(0, 0, 0, '[]', png, 100, 100, 1, 1, 'png', '');
    assert.ok(exportToMarkdown(doc).includes('![이미지](embedded:image/png)'));
  } finally {
    safeFreeDocument(doc);
  }
});

test('round-trips blank hwpx editing, table creation, undo/redo, search, and markdown export', async () => {
  await ensureRhwpReady();

  const opened = openHwpBytes(new Uint8Array(0), 'hwpx');
  const doc = opened.doc;
  const history = new SnapshotHistory();
  history.syncCapacity(doc);

  try {
    doc.insertText(0, 0, 0, '안녕하세요 Orca 한글 편집 테스트');
    const bodyFontId = doc.findOrCreateFontId('HY견명조');
    assert.ok(bodyFontId >= 0);
    doc.applyCharFormat(
      0,
      0,
      0,
      5,
      JSON.stringify({ bold: true, fontSize: 1400, textColor: '#1d4ed8', fontId: bodyFontId })
    );
    const bodyCharProps = JSON.parse(doc.getCharPropertiesAt(0, 0, 1)) as { fontFamily?: string };
    assert.equal(bodyCharProps.fontFamily, 'HY견명조');

    const tbl = JSON.parse(doc.createTable(0, 0, 10, 2, 2)) as {
      ok: boolean;
      paraIdx: number;
      controlIdx: number;
    };
    assert.equal(tbl.ok, true);
    doc.insertTextInCell(0, tbl.paraIdx, tbl.controlIdx, 0, 0, 0, '표셀데이터');
    const cellFontId = doc.findOrCreateFontId('함초롬돋움');
    assert.ok(cellFontId >= 0);
    doc.applyCharFormatInCell(
      0,
      tbl.paraIdx,
      tbl.controlIdx,
      0,
      0,
      0,
      5,
      JSON.stringify({ fontId: cellFontId })
    );
    const cellCharProps = JSON.parse(
      doc.getCellCharPropertiesAt(0, tbl.paraIdx, tbl.controlIdx, 0, 0, 1)
    ) as { fontFamily?: string };
    assert.equal(cellCharProps.fontFamily, '함초롬돋움');

    // Undo / Redo check using WASM snapshots
    const caretBefore = { kind: 'body' as const, sectionIndex: 0, paragraphIndex: 0, charOffset: 0 };
    history.pushBeforeEdit(doc, caretBefore);
    doc.insertText(0, 0, 0, '취소될텍스트 ');
    assert.ok(exportToPlainText(doc).includes('취소될텍스트'));

    const undoRes = history.undo(doc, caretBefore);
    assert.equal(undoRes.ok, true);
    assert.ok(!exportToPlainText(doc).includes('취소될텍스트'));

    const redoRes = history.redo(doc, caretBefore);
    assert.equal(redoRes.ok, true);
    assert.ok(exportToPlainText(doc).includes('취소될텍스트'));

    history.undo(doc, caretBefore);

    // Search & replace across body + table cells
    const matches = findAllMatches(doc, '표셀', false);
    assert.equal(matches.length, 1);
    assert.ok(matches[0].cellContext !== undefined);
    assert.equal(replaceAllMatches(doc, '표셀데이터', '수정된셀', false), 1);

    // Round-trip export and reopen
    const { bytes: savedBytes, lossReport } = exportDocumentBytes(doc, 'hwpx');
    assert.ok(savedBytes.byteLength > 100);
    assert.equal(lossReport?.count ?? 0, 0);

    const reopened = openHwpBytes(savedBytes, 'hwpx');
    try {
      const md = exportToMarkdown(reopened.doc);
      assert.ok(md.includes('안녕하세요'));
      assert.ok(md.includes('수정된셀'));
      const reopenedProps = JSON.parse(reopened.doc.getCharPropertiesAt(0, 0, 1)) as {
        fontFamily?: string;
      };
      assert.equal(reopenedProps.fontFamily, 'HY견명조');
      const svg = reopened.doc.renderPageSvg(0);
      assert.ok(svg.includes('<svg'));
    } finally {
      safeFreeDocument(reopened.doc);
    }
  } finally {
    history.clear(doc);
    safeFreeDocument(doc);
  }
});

test('opens sample .hwpx/.hwp documents from HWP_TEST_SAMPLES when provided', async () => {
  const rawList = (process.env.HWP_TEST_SAMPLES ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (rawList.length === 0) {
    return;
  }

  const fs = await import('node:fs');
  await ensureRhwpReady();

  for (const filePath of rawList) {
    if (!fs.existsSync(filePath)) {
      continue;
    }
    const raw = new Uint8Array(fs.readFileSync(filePath));
    const opened = openHwpBytes(raw);
    try {
      assert.ok(opened.doc.pageCount() >= 1);
      const svg = opened.doc.renderPageSvg(0);
      assert.ok(svg.includes('<svg'));
      const md = exportToMarkdown(opened.doc);
      assert.ok(md.trim().length > 0);
    } finally {
      safeFreeDocument(opened.doc);
    }
  }
});

test('prevents body text from overlapping footnote area on multi-page footnote documents', async () => {
  const fs = await import('node:fs');
  await ensureRhwpReady();

  const inspectFootnotes = (
    doc: ReturnType<typeof openHwpBytes>['doc']
  ): { overlapCount: number; separatorCount: number } => {
    let overlapCount = 0;
    let separatorCount = 0;
    const total = doc.pageCount();
    for (let p = 0; p < total; p++) {
      const svg = doc.renderPageSvg(p);
      const sepMatch = svg.match(/<line[^>]*y1="([0-9.]+)"[^>]*x2="302\.[^"]*"/);
      if (!sepMatch) continue;
      separatorCount += 1;
      const sepY = parseFloat(sepMatch[1]);
      const bodyPart = svg.slice(0, sepMatch.index);
      const ys = [
        ...[...bodyPart.matchAll(/translate\([0-9.]+,([0-9.]+)\)/g)].map((m) => parseFloat(m[1])),
        ...[...bodyPart.matchAll(/<text[^>]*\by="([0-9.]+)"/g)].map((m) => parseFloat(m[1]))
      ];
      if (ys.length > 0 && Math.max(...ys) > sepY - 2) {
        overlapCount += 1;
      }
    }
    return { overlapCount, separatorCount };
  };

  // Self-contained synthetic multi-page footnote regression check
  const blank = openHwpBytes(new Uint8Array(0), 'hwpx');
  try {
    const doc = blank.doc;
    for (let i = 0; i < 48; i++) {
      if (i > 0) doc.insertParagraph(0, i);
      doc.insertText(0, i, 0, '한글 각주 본문 레이아웃 검증 문단입니다. '.repeat(3));
    }
    const fn1 = JSON.parse(doc.insertFootnote(0, 5, 4)) as { ok?: boolean; controlIdx?: number };
    assert.equal(fn1.ok, true);
    doc.insertTextInFootnote(0, 5, Number(fn1.controlIdx ?? 0), 0, 0, '첫 번째 페이지 각주 내용');

    const fn2 = JSON.parse(doc.insertFootnote(0, 42, 4)) as { ok?: boolean; controlIdx?: number };
    assert.equal(fn2.ok, true);
    doc.insertTextInFootnote(0, 42, Number(fn2.controlIdx ?? 0), 0, 0, '후속 페이지 각주 내용');

    assert.ok(doc.pageCount() >= 2);
    const beforeReflow = inspectFootnotes(doc);
    assert.ok(beforeReflow.separatorCount >= 2);
    assert.equal(beforeReflow.overlapCount, 0);

    doc.reflowLinesegs();
    const afterReflow = inspectFootnotes(doc);
    assert.ok(afterReflow.separatorCount >= 2);
    assert.equal(afterReflow.overlapCount, 0);
  } finally {
    safeFreeDocument(blank.doc);
  }

  // Optional extra check against a local document passed via HWP_TEST_FOOTNOTE_DOC
  const extraDocPath = (process.env.HWP_TEST_FOOTNOTE_DOC ?? '').trim();
  if (extraDocPath && fs.existsSync(extraDocPath)) {
    const raw = new Uint8Array(fs.readFileSync(extraDocPath));
    const opened = openHwpBytes(raw, 'hwpx');
    try {
      assert.equal(inspectFootnotes(opened.doc).overlapCount, 0);
      opened.doc.reflowLinesegs();
      assert.equal(inspectFootnotes(opened.doc).overlapCount, 0);
    } finally {
      safeFreeDocument(opened.doc);
    }
  }
});

test('toggles char formatting ON/OFF across selection, mixed runs, multi-para, cell, and boundary carets', async () => {
  await ensureRhwpReady();

  const opened = openHwpBytes(new Uint8Array(0), 'hwpx');
  const doc = opened.doc;
  const noopBlocked = () => {};
  const noopMutate = () => {};

  try {
    doc.insertText(0, 0, 0, '가나다라마바사');

    // 1. L->R and R->L selection ON -> OFF across bold/italic/underline/strikethrough
    const anchor1: BodyCursor = { kind: 'body', sectionIndex: 0, paragraphIndex: 0, charOffset: 1 };
    const caret4: BodyCursor = { kind: 'body', sectionIndex: 0, paragraphIndex: 0, charOffset: 4 };

    for (const flag of ['bold', 'italic', 'underline', 'strikethrough'] as const) {
      assert.equal(Boolean(readSelectionCharProps(doc, anchor1, caret4)[flag]), false);
      assert.equal(
        applyCharFormatToSelection(doc, anchor1, caret4, { [flag]: true }, noopMutate, noopBlocked),
        true
      );
      assert.equal(readSelectionCharProps(doc, anchor1, caret4)[flag], true);
      assert.equal(readSelectionCharProps(doc, caret4, anchor1)[flag], true);
      assert.equal(
        applyCharFormatToSelection(doc, anchor1, caret4, { [flag]: false }, noopMutate, noopBlocked),
        true
      );
      assert.equal(readSelectionCharProps(doc, anchor1, caret4)[flag], false);
      assert.equal(readSelectionCharProps(doc, caret4, anchor1)[flag], false);
    }

    // 2. Mixed selection [0, 4) where [1, 4) is bold and [0, 1) is plain
    applyCharFormatToSelection(doc, anchor1, caret4, { bold: true }, noopMutate, noopBlocked);
    const start0: BodyCursor = { kind: 'body', sectionIndex: 0, paragraphIndex: 0, charOffset: 0 };
    assert.equal(readSelectionCharProps(doc, start0, caret4).bold, false);
    applyCharFormatToSelection(doc, start0, caret4, { bold: true }, noopMutate, noopBlocked);
    assert.equal(readSelectionCharProps(doc, start0, caret4).bold, true);
    applyCharFormatToSelection(doc, start0, caret4, { bold: false }, noopMutate, noopBlocked);
    assert.equal(readSelectionCharProps(doc, start0, caret4).bold, false);

    // 3. Collapsed caret at trailing boundary of bold run [0, 3)
    const end3: BodyCursor = { kind: 'body', sectionIndex: 0, paragraphIndex: 0, charOffset: 3 };
    applyCharFormatToSelection(doc, start0, end3, { bold: true }, noopMutate, noopBlocked);
    assert.equal(readCharPropsAt(doc, end3).bold, true);
    assert.equal(readCharPropsAt(doc, end3, { bold: false }).bold, false);

    // 4. Multi-paragraph selection starting at end of paragraph 0
    doc.insertParagraph(0, 1);
    doc.insertText(0, 1, 0, '둘째줄텍스트');
    const len0 = doc.getParagraphLength(0, 0);
    const p0End: BodyCursor = { kind: 'body', sectionIndex: 0, paragraphIndex: 0, charOffset: len0 };
    const p1Start: BodyCursor = { kind: 'body', sectionIndex: 0, paragraphIndex: 1, charOffset: 0 };
    const p1End: BodyCursor = { kind: 'body', sectionIndex: 0, paragraphIndex: 1, charOffset: 3 };
    assert.equal(readSelectionCharProps(doc, p0End, p1End).bold, false);
    applyCharFormatToSelection(doc, p1Start, p1End, { bold: true }, noopMutate, noopBlocked);
    assert.equal(readSelectionCharProps(doc, p0End, p1End).bold, true);
    applyCharFormatToSelection(doc, p0End, p1End, { bold: false }, noopMutate, noopBlocked);
    assert.equal(readSelectionCharProps(doc, p0End, p1End).bold, false);

    // 5. Table cell selection Bold ON -> OFF
    const tbl = JSON.parse(doc.createTable(0, 1, 6, 2, 2)) as {
      ok: boolean;
      paraIdx: number;
      controlIdx: number;
    };
    assert.equal(tbl.ok, true);
    doc.insertTextInCell(0, tbl.paraIdx, tbl.controlIdx, 0, 0, 0, '셀내용입니다');
    const cellA: CellCursor = {
      kind: 'cell',
      sectionIndex: 0,
      parentParaIndex: tbl.paraIdx,
      controlIndex: tbl.controlIdx,
      cellIndex: 0,
      cellParaIndex: 0,
      charOffset: 1
    };
    const cellB: CellCursor = { ...cellA, charOffset: 4 };
    assert.equal(readSelectionCharProps(doc, cellA, cellB).bold, false);
    assert.equal(
      applyCharFormatToSelection(doc, cellA, cellB, { bold: true }, noopMutate, noopBlocked),
      true
    );
    assert.equal(readSelectionCharProps(doc, cellA, cellB).bold, true);
    assert.equal(readSelectionCharProps(doc, cellB, cellA).bold, true);
    assert.equal(
      applyCharFormatToSelection(doc, cellA, cellB, { bold: false }, noopMutate, noopBlocked),
      true
    );
    assert.equal(readSelectionCharProps(doc, cellA, cellB).bold, false);
  } finally {
    safeFreeDocument(doc);
  }
});

test('deriveDocumentBaseName prefers host fileName, then doc heading/text, then fallback', async () => {
  await ensureRhwpReady();

  const empty = openHwpBytes(new Uint8Array(0), 'hwpx');
  try {
    assert.equal(deriveDocumentBaseName(null), '한글 문서');
    assert.equal(deriveDocumentBaseName(empty.doc), '한글 문서');
    assert.equal(deriveDocumentBaseName(empty.doc, '/sample/dir/최종_제안서.hwpx'), '최종_제안서');

    empty.doc.insertText(0, 0, 0, '2026학년도/1학기 강의계획서\n세부 내용');
    assert.equal(deriveDocumentBaseName(empty.doc, null), '2026학년도 1학기 강의계획서');
    assert.equal(
      deriveDocumentBaseName(empty.doc, '/sample/dir/별도파일명.hwp'),
      '별도파일명'
    );
  } finally {
    safeFreeDocument(empty.doc);
  }
});

test('syncs Canvas2D supplemental metrics and native OTF font faces into rhwp without errors', async () => {
  const fs = await import('node:fs');
  await ensureRhwpReady();

  // 1. Plain default document with embedded metric font (0 canvas metric requests)
  const plain = openHwpBytes(new Uint8Array(0), 'hwpx');
  try {
    plain.doc.insertText(0, 0, 0, '기본 함초롬바탕 문단');
    assert.equal(syncCanvasMetrics(plain.doc, 1, 1), true);
  } finally {
    safeFreeDocument(plain.doc);
  }

  // 2. Document with a synthetic unembedded font
  const opened = openHwpBytes(new Uint8Array(0), 'hwpx');
  const doc = opened.doc;
  try {
    const text = '가나다라 ABC 12345';
    doc.insertText(0, 0, 0, text);
    const fontId = doc.findOrCreateFontId('SyntheticUnembeddedFont');
    assert.ok(fontId >= 0);
    doc.applyCharFormat(0, 0, 0, text.length, JSON.stringify({ fontId }));

    assert.equal(doc.canvasMetricsActive(), false);
    const traceBefore = JSON.parse(doc.getFontDecisionTrace(0, '{}')) as {
      records?: Array<{ layoutMetric?: { widthSource?: string } }>;
    };
    const sourcesBefore = new Set(
      (traceBefore.records ?? []).map((r) => r.layoutMetric?.widthSource).filter(Boolean)
    );
    assert.ok(
      sourcesBefore.has('heuristicFullwidth') || sourcesBefore.has('heuristicHalfwidth')
    );

    const fakeMeasure = (_font: string, cluster: string): number =>
      (cluster.codePointAt(0) ?? 0) > 0x2000 ? 14 : 7.5;

    assert.equal(syncCanvasMetrics(doc, 1, 1, fakeMeasure), true);
    assert.equal(doc.canvasMetricsActive(), true);

    // Font generation bump after async font load
    assert.equal(syncCanvasMetrics(doc, 1, 2, fakeMeasure), true);
    assert.equal(doc.canvasMetricsActive(), true);

    // Native OTF face registration when a matching system Korean TTF without embedded rhwp metrics exists
    const appleMyungjoPath = '/System/Library/Fonts/Supplemental/AppleMyungjo.ttf';
    if (fs.existsSync(appleMyungjoPath)) {
      const otfOpened = openHwpBytes(new Uint8Array(0), 'hwpx');
      try {
        const otfDoc = otfOpened.doc;
        otfDoc.insertText(0, 0, 0, text);
        const amFontId = otfDoc.findOrCreateFontId('AppleMyungjo');
        assert.ok(amFontId >= 0);
        otfDoc.applyCharFormat(0, 0, 0, text.length, JSON.stringify({ fontId: amFontId }));

        const fontBytes = new Uint8Array(fs.readFileSync(appleMyungjoPath));
        const changed = otfDoc.prepareNativeOtfFontFaces(() => ({
          bytes: fontBytes,
          faceIndex: 0
        }));
        assert.equal(changed, true);

        const traceAfter = JSON.parse(otfDoc.getFontDecisionTrace(0, '{}')) as {
          records?: Array<{ layoutMetric?: { widthSource?: string } }>;
        };
        const sourcesAfter = new Set(
          (traceAfter.records ?? []).map((r) => r.layoutMetric?.widthSource).filter(Boolean)
        );
        assert.ok(sourcesAfter.has('nativeTrueType'));
        assert.ok(otfDoc.pageCount() >= 1);
        assert.ok(otfDoc.renderPageSvg(0).includes('<svg'));
      } finally {
        safeFreeDocument(otfOpened.doc);
      }
    }

    assert.ok(doc.pageCount() >= 1);
    assert.ok(exportPageSvg(doc, 0).includes('<svg'));
    assert.equal(doc.canvasMetricsActive(), true);
    assert.ok(exportToStandaloneHtml(doc, '테스트').includes('<svg'));
    assert.equal(doc.canvasMetricsActive(), true);
  } finally {
    safeFreeDocument(doc);
  }
});

test('handles Unicode scalar offsets in search, replace, paste, and insertion after emoji', async () => {
  await ensureRhwpReady();

  const opened = openHwpBytes(new Uint8Array(0), 'hwpx');
  const doc = opened.doc;
  try {
    doc.insertText(0, 0, 0, 'A😀BC');

    // Exact case-sensitive match after astral emoji
    const exactMatches = findAllMatches(doc, 'B', true);
    assert.equal(exactMatches.length, 1);
    assert.equal(exactMatches[0].charOffset, 2);
    assert.equal(exactMatches[0].length, 1);
    assert.equal(replaceMatchAt(doc, exactMatches[0], 'X', { query: 'B', caseSensitive: true }), true);
    assert.equal(doc.getTextRange(0, 0, 0, doc.getParagraphLength(0, 0)), 'A😀XC');

    // Case-insensitive match after emoji
    const ciMatches = findAllMatches(doc, 'x', false);
    assert.equal(ciMatches.length, 1);
    assert.equal(ciMatches[0].charOffset, 2);
    assert.equal(ciMatches[0].length, 1);
    assert.equal(replaceMatchAt(doc, ciMatches[0], 'Y', { query: 'x', caseSensitive: false }), true);
    assert.equal(doc.getTextRange(0, 0, 0, doc.getParagraphLength(0, 0)), 'A😀YC');

    // Middle-of-paragraph insertion after emoji using scalar counts via pasteContentAt
    const startCaret: BodyCursor = { kind: 'body', sectionIndex: 0, paragraphIndex: 0, charOffset: 1 };
    const pasted = pasteContentAt(doc, startCaret, '', '🚀Z', () => {});
    assert.equal(pasted.charOffset, 1 + countCodePoints('🚀Z'));
    doc.insertText(0, 0, pasted.charOffset, '!');
    assert.equal(doc.getTextRange(0, 0, 0, doc.getParagraphLength(0, 0)), 'A🚀Z!😀YC');
  } finally {
    safeFreeDocument(doc);
  }
});

test('replaces more than 1,000 matches, guards stale replaceMatchAt, and undoes via commitPreparedSnapshot', async () => {
  await ensureRhwpReady();

  const opened = openHwpBytes(new Uint8Array(0), 'hwpx');
  const doc = opened.doc;
  const history = new SnapshotHistory();
  history.syncCapacity(doc);
  try {
    // 1. Stale match verification refuses to corrupt modified text
    doc.insertText(0, 0, 0, 'alpha beta gamma');
    const betaMatches = findAllMatches(doc, 'beta', true);
    assert.equal(betaMatches.length, 1);
    doc.deleteText(0, 0, 6, 4);
    doc.insertText(0, 0, 6, 'XXXX');
    assert.equal(
      replaceMatchAt(doc, betaMatches[0], 'Z', { query: 'beta', caseSensitive: true }),
      false
    );
    assert.equal(doc.getTextRange(0, 0, 0, doc.getParagraphLength(0, 0)), 'alpha XXXX gamma');

    // 2. Replace All > 1,000 occurrences across paragraphs inside one prepared undo snapshot
    doc.deleteText(0, 0, 0, doc.getParagraphLength(0, 0));
    const paraCount = 25;
    const perPara = 40;
    const extraInLast = 5;
    const totalOccurrences = paraCount * perPara + extraInLast;
    for (let p = 0; p < paraCount; p++) {
      if (p > 0) doc.insertParagraph(0, p);
      const reps = p === paraCount - 1 ? perPara + extraInLast : perPara;
      doc.insertText(0, p, 0, 'ab '.repeat(reps));
    }
    const originalLastText = doc.getTextRange(0, paraCount - 1, 0, doc.getParagraphLength(0, paraCount - 1));

    const snapId = doc.saveSnapshot();
    const replacedCount = replaceAllMatches(doc, 'ab', 'cd', true);
    assert.equal(replacedCount, totalOccurrences);
    history.commitPreparedSnapshot(doc, snapId, {
      kind: 'body',
      sectionIndex: 0,
      paragraphIndex: 0,
      charOffset: 0
    });

    assert.equal(findAllMatches(doc, 'ab', true, Number.POSITIVE_INFINITY).length, 0);
    assert.equal(findAllMatches(doc, 'cd', true, Number.POSITIVE_INFINITY).length, totalOccurrences);

    // 3. Single undo restores all 1,005 replacements atomically
    const undoRes = history.undo(doc, null);
    assert.equal(undoRes.ok, true);
    assert.equal(findAllMatches(doc, 'ab', true, Number.POSITIVE_INFINITY).length, totalOccurrences);
    assert.equal(
      doc.getTextRange(0, paraCount - 1, 0, doc.getParagraphLength(0, paraCount - 1)),
      originalLastText
    );
  } finally {
    history.clear(doc);
    safeFreeDocument(doc);
  }
});

test('resolvePageLink returns URL inside real WASM hyperlink span and null outside', async () => {
  await ensureRhwpReady();

  const opened = openHwpBytes(new Uint8Array(0), 'hwpx');
  const doc = opened.doc;
  try {
    doc.insertText(0, 0, 0, '앞텍스트 링크 뒤텍스트');
    const fieldId = doc.insertHyperlinkEx(
      JSON.stringify({
        target: { section: 0, para: 0, cellPath: [] },
        start: 5,
        end: 7,
        uri: 'https://example.org/demo'
      })
    );
    assert.ok(fieldId > 0);

    const rectFor = (offset: number): SelectionRect => {
      const rects = JSON.parse(doc.getSelectionRects(0, 0, offset, 0, offset + 1)) as SelectionRect[];
      assert.ok(rects.length > 0);
      return rects[0];
    };

    const beforeRect = rectFor(0);
    const insideRect = rectFor(5);
    const endRect = rectFor(7);

    assert.equal(
      resolvePageLink(doc, {
        pageIndex: beforeRect.pageIndex,
        x: beforeRect.x + 1,
        y: beforeRect.y + beforeRect.height / 2
      }),
      null
    );
    assert.equal(
      resolvePageLink(doc, {
        pageIndex: insideRect.pageIndex,
        x: insideRect.x + 1,
        y: insideRect.y + insideRect.height / 2
      }),
      'https://example.org/demo'
    );
    assert.equal(
      resolvePageLink(doc, {
        pageIndex: endRect.pageIndex,
        x: endRect.x + 1,
        y: endRect.y + endRect.height / 2
      }),
      null
    );
  } finally {
    safeFreeDocument(doc);
  }
});

test('edits, navigates, selects, and round-trips footnote content via WASM APIs', async () => {
  await ensureRhwpReady();

  const opened = openHwpBytes(new Uint8Array(0), 'hwpx');
  const doc = opened.doc;
  const noopBlocked = () => {};
  try {
    doc.insertText(0, 0, 0, '가나다라마바사');
    const fn1 = JSON.parse(doc.insertFootnote(0, 0, 2)) as {
      ok: boolean;
      paraIdx: number;
      controlIdx: number;
      footnoteNumber: number;
    };
    assert.equal(fn1.ok, true);
    doc.insertTextInFootnote(0, fn1.paraIdx, fn1.controlIdx, 0, 0, '첫째 각주');

    const fn2 = JSON.parse(doc.insertFootnote(0, 0, 5)) as {
      ok: boolean;
      paraIdx: number;
      controlIdx: number;
      footnoteNumber: number;
    };
    assert.equal(fn2.ok, true);
    doc.insertTextInFootnote(0, fn2.paraIdx, fn2.controlIdx, 0, 0, '둘째 각주');

    // Hit-testing body stays 'body', hit-testing footnote area returns 'footnote'
    const bodyRect = JSON.parse(doc.getCursorRect(0, 0, 1)) as SelectionRect;
    const bodyHit = hitTestToCursor(doc, 0, bodyRect.x + 2, bodyRect.y + 4);
    assert.equal(bodyHit?.kind, 'body');

    const fn1Sel = JSON.parse(doc.getSelectionRectsInFootnote(0, 0, 0, 0, 0, 4)) as SelectionRect[];
    assert.ok(fn1Sel.length > 0);
    const hit1 = hitTestToCursor(doc, 0, fn1Sel[0].x + 10, fn1Sel[0].y + 4);
    assert.equal(hit1?.kind, 'footnote');
    const c1 = hit1 as FootnoteCursor;
    assert.equal(c1.controlIndex, fn1.controlIdx);
    assert.equal(c1.footnoteNumber, 1);

    const fn2Sel = JSON.parse(doc.getSelectionRectsInFootnote(0, 1, 0, 0, 0, 4)) as SelectionRect[];
    assert.ok(fn2Sel.length > 0);
    const hit2 = hitTestToCursor(doc, 0, fn2Sel[0].x + 10, fn2Sel[0].y + 4);
    assert.equal(hit2?.kind, 'footnote');
    assert.equal((hit2 as FootnoteCursor).controlIndex, fn2.controlIdx);
    assert.equal((hit2 as FootnoteCursor).footnoteNumber, 2);

    // Cursor & selection rects are non-zero height and well-formed
    const caretRect = getCursorRect(doc, { ...c1, charOffset: 2 });
    assert.ok(caretRect && caretRect.height > 0);
    assert.ok(getSelectionRects(doc, { ...c1, charOffset: 0 }, { ...c1, charOffset: 3 }).length > 0);

    // Insert, read selection, delete, split, paste, merge
    assert.equal(insertTextAt(doc, { ...c1, charOffset: 2 }, ' 수정', noopBlocked), true);
    assert.ok(readFootnoteInfo(doc, c1)?.texts?.[0]?.includes('첫째 수정 각주'));

    const allSel = selectCurrentContainer(doc, c1);
    assert.ok(readSelectedPlainText(doc, allSel.anchor, allSel.caret).includes('첫째 수정 각주'));

    assert.equal(deleteTextAt(doc, { ...c1, charOffset: 2 }, 3, noopBlocked), true);
    assert.ok(!readFootnoteInfo(doc, c1)?.texts?.[0]?.includes('수정'));

    const splitPos = splitParagraphAt(doc, { ...c1, charOffset: 2 }, noopBlocked);
    assert.ok(splitPos && splitPos.kind === 'footnote' && splitPos.fnParaIndex === 1);
    const pastedPos = pasteContentAt(doc, splitPos!, '', '둘째문단\n셋째문단', noopBlocked);
    assert.equal(pastedPos.kind, 'footnote');
    assert.equal((pastedPos as FootnoteCursor).fnParaIndex, 2);
    assert.equal((readFootnoteInfo(doc, c1)?.paraCount ?? 0), 3);

    // Arrow navigation across footnote paragraphs
    const homePos = moveCaretByKey(doc, pastedPos, 'Home') as FootnoteCursor;
    assert.equal(homePos.charOffset, 0);
    const prevEnd = moveCaretByKey(doc, homePos, 'ArrowLeft') as FootnoteCursor;
    assert.equal(prevEnd.fnParaIndex, 1);
    const endPos = moveCaretByKey(doc, prevEnd, 'End') as FootnoteCursor;
    assert.equal(endPos.charOffset, getParaLen(doc, prevEnd));

    // Delete multi-paragraph range inside footnote
    const deletedCaret = deleteSelectionRange(
      doc,
      { ...c1, fnParaIndex: 1, charOffset: 2 },
      { ...c1, fnParaIndex: 2, charOffset: 2 },
      noopBlocked
    ) as FootnoteCursor;
    assert.equal(deletedCaret.fnParaIndex, 1);
    assert.equal((readFootnoteInfo(doc, c1)?.paraCount ?? 0), 2);

    // Paragraph alignment update inside footnote
    applyParagraphFormat(doc, c1, { alignment: 'center' });
    assert.equal(readParaPropsAt(doc, c1).alignment, 'center');

    // Merge second paragraph back into first
    const mergedPos = mergePrevParagraph(doc, { ...c1, fnParaIndex: 1, charOffset: 0 }, noopBlocked);
    assert.ok(mergedPos && mergedPos.kind === 'footnote' && mergedPos.fnParaIndex === 0);

    // Round-trip save & reopen preserves edited footnote text
    const { bytes } = exportDocumentBytes(doc, 'hwpx');
    const reopened = openHwpBytes(bytes, 'hwpx');
    try {
      const reopenedInfo = JSON.parse(reopened.doc.getFootnoteInfo(0, fn1.paraIdx, fn1.controlIdx)) as {
        texts?: string[];
      };
      assert.ok((reopenedInfo.texts ?? []).join('\n').includes('첫째'));
    } finally {
      safeFreeDocument(reopened.doc);
    }
  } finally {
    safeFreeDocument(doc);
  }
});

test('edits, formats, navigates, and round-trips header and footer content via WASM APIs', async () => {
  await ensureRhwpReady();

  const opened = openHwpBytes(new Uint8Array(0), 'hwpx');
  const doc = opened.doc;
  const noopBlocked = () => {};
  try {
    doc.insertText(0, 0, 0, '본문 문단입니다.');

    // Empty top/bottom margins do NOT hijack single-click before a header/footer exists
    const emptyTopHit = hitTestToCursor(doc, 0, 120, 76);
    assert.notEqual(emptyTopHit?.kind, 'headerFooter');

    // Create header, footer, and footnote on the same page
    const createdHeader = JSON.parse(doc.createHeaderFooter(0, true, 0)) as { ok: boolean };
    assert.equal(createdHeader.ok, true);
    doc.insertTextInHeaderFooter(0, true, 0, 0, 0, '머리말 제목');

    const createdFooter = JSON.parse(doc.createHeaderFooter(0, false, 0)) as { ok: boolean };
    assert.equal(createdFooter.ok, true);
    doc.insertTextInHeaderFooter(0, false, 0, 0, 0, '꼬리말 안내');

    const fn = JSON.parse(doc.insertFootnote(0, 0, 2)) as {
      ok: boolean;
      paraIdx: number;
      controlIdx: number;
    };
    assert.equal(fn.ok, true);
    doc.insertTextInFootnote(0, fn.paraIdx, fn.controlIdx, 0, 0, '각주 텍스트');

    // Verify hitTestToCursor cleanly distinguishes header, footer, footnote, and body
    const hRect = JSON.parse(doc.getCursorRectInHeaderFooter(0, true, 0, 0, 2, 0)) as SelectionRect;
    const fRect = JSON.parse(doc.getCursorRectInHeaderFooter(0, false, 0, 0, 2, 0)) as SelectionRect;
    const fnSel = JSON.parse(doc.getSelectionRectsInFootnote(0, 0, 0, 0, 0, 3)) as SelectionRect[];
    const bodyRect = JSON.parse(doc.getCursorRect(0, 0, 1)) as SelectionRect;

    const headerHit = hitTestToCursor(doc, 0, hRect.x + 2, hRect.y + 4) as HeaderFooterCursor | null;
    assert.equal(headerHit?.kind, 'headerFooter');
    assert.equal(headerHit?.isHeader, true);

    const footerHit = hitTestToCursor(doc, 0, fRect.x + 2, fRect.y + 4) as HeaderFooterCursor | null;
    assert.equal(footerHit?.kind, 'headerFooter');
    assert.equal(footerHit?.isHeader, false);

    assert.equal(hitTestToCursor(doc, 0, fnSel[0].x + 10, fnSel[0].y + 4)?.kind, 'footnote');
    assert.equal(hitTestToCursor(doc, 0, bodyRect.x + 2, bodyRect.y + 4)?.kind, 'body');

    const hc = headerHit!;
    const caretRect = getCursorRect(doc, { ...hc, charOffset: 2 });
    assert.ok(caretRect && caretRect.height > 0);
    assert.ok(getSelectionRects(doc, { ...hc, charOffset: 0 }, { ...hc, charOffset: 3 }).length > 0);

    // Insert, delete, split, multiline paste, copy, multi-para range delete, merge
    assert.equal(insertTextAt(doc, { ...hc, charOffset: 3 }, ' 수정', noopBlocked), true);
    assert.equal(readHeaderFooterInfo(doc, 0, true, 0)?.text, '머리말 수정 제목');

    const allHeader = selectCurrentContainer(doc, hc);
    assert.equal(readSelectedPlainText(doc, allHeader.anchor, allHeader.caret), '머리말 수정 제목');
    assert.equal(deleteTextAt(doc, { ...hc, charOffset: 3 }, 3, noopBlocked), true);

    const splitPos = splitParagraphAt(doc, { ...hc, charOffset: 3 }, noopBlocked) as HeaderFooterCursor | null;
    assert.ok(splitPos && splitPos.kind === 'headerFooter' && splitPos.hfParaIndex === 1);
    const pastedPos = pasteContentAt(doc, splitPos!, '', '둘째줄\n셋째줄', noopBlocked) as HeaderFooterCursor;
    assert.equal(pastedPos.hfParaIndex, 2);
    assert.equal(readHeaderFooterInfo(doc, 0, true, 0)?.paraCount, 3);

    const homePos = moveCaretByKey(doc, pastedPos, 'Home') as HeaderFooterCursor;
    assert.equal(homePos.charOffset, 0);
    const endPrev = moveCaretByKey(doc, moveCaretByKey(doc, homePos, 'ArrowLeft'), 'End') as HeaderFooterCursor;
    assert.equal(endPrev.hfParaIndex, 1);
    assert.equal(endPrev.charOffset, getParaLen(doc, endPrev));

    const deletedRange = deleteSelectionRange(
      doc,
      { ...hc, hfParaIndex: 1, charOffset: 1 },
      { ...hc, hfParaIndex: 2, charOffset: 2 },
      noopBlocked
    ) as HeaderFooterCursor;
    assert.equal(deletedRange.hfParaIndex, 1);
    assert.equal(readHeaderFooterInfo(doc, 0, true, 0)?.paraCount, 2);

    const mergedPos = mergePrevParagraph(doc, { ...hc, hfParaIndex: 1, charOffset: 0 }, noopBlocked) as HeaderFooterCursor | null;
    assert.ok(mergedPos && mergedPos.hfParaIndex === 0);

    // Character formatting ON -> OFF and paragraph alignment in header
    const selStart: HeaderFooterCursor = { ...hc, hfParaIndex: 0, charOffset: 0 };
    const selEnd: HeaderFooterCursor = { ...hc, hfParaIndex: 0, charOffset: 3 };
    assert.equal(Boolean(readSelectionCharProps(doc, selStart, selEnd).bold), false);
    assert.equal(applyCharFormatToSelection(doc, selStart, selEnd, { bold: true }, noopBlocked, noopBlocked), true);
    assert.equal(readSelectionCharProps(doc, selStart, selEnd).bold, true);
    assert.equal(readCharPropsAt(doc, { ...hc, hfParaIndex: 0, charOffset: 1 }).bold, true);
    assert.equal(applyCharFormatToSelection(doc, selStart, selEnd, { bold: false }, noopBlocked, noopBlocked), true);
    assert.equal(readSelectionCharProps(doc, selStart, selEnd).bold, false);

    applyParagraphFormat(doc, hc, { alignment: 'right' });
    assert.equal(readParaPropsAt(doc, hc).alignment, 'right');

    // Footer text edit
    assert.equal(insertTextAt(doc, { ...footerHit!, charOffset: 0 }, '새 ', noopBlocked), true);
    assert.equal(readHeaderFooterInfo(doc, 0, false, 0)?.text, '새 꼬리말 안내');

    // Round-trip save & reopen
    const { bytes } = exportDocumentBytes(doc, 'hwpx');
    const reopened = openHwpBytes(bytes, 'hwpx');
    try {
      assert.ok((readHeaderFooterInfo(reopened.doc, 0, true, 0)?.text ?? '').includes('머리말'));
      assert.equal(readHeaderFooterInfo(reopened.doc, 0, false, 0)?.text, '새 꼬리말 안내');
    } finally {
      safeFreeDocument(reopened.doc);
    }
  } finally {
    safeFreeDocument(doc);
  }
});

test('finds, highlights, verifies, and replaces matches across header, body, table cell, footnote, and footer', async () => {
  await ensureRhwpReady();

  const opened = openHwpBytes(new Uint8Array(0), 'hwpx');
  const doc = opened.doc;
  const history = new SnapshotHistory();
  history.syncCapacity(doc);
  try {
    doc.insertText(0, 0, 0, '본문 TARGET 항목입니다.');

    const tbl = JSON.parse(doc.createTable(0, 0, 14, 1, 1)) as {
      ok: boolean;
      paraIdx: number;
      controlIdx: number;
    };
    assert.equal(tbl.ok, true);
    doc.insertTextInCell(0, tbl.paraIdx, tbl.controlIdx, 0, 0, 0, '셀 target 내부');

    const fn = JSON.parse(doc.insertFootnote(0, 0, 2)) as {
      ok: boolean;
      paraIdx: number;
      controlIdx: number;
    };
    assert.equal(fn.ok, true);
    doc.insertTextInFootnote(0, fn.paraIdx, fn.controlIdx, 0, 0, '😀 각주 TARGET 설명');

    doc.createHeaderFooter(0, true, 0);
    doc.insertTextInHeaderFooter(0, true, 0, 0, 0, '😀 머리말 TARGET 제목');

    doc.createHeaderFooter(0, false, 0);
    doc.insertTextInHeaderFooter(0, false, 0, 0, 0, '꼬리말 target 끝');

    const all = findAllMatches(doc, 'target', false);
    assert.equal(all.length, 5);

    const headerMatch = all.find((m) => m.headerFooterContext?.isHeader === true)!;
    const footerMatch = all.find((m) => m.headerFooterContext?.isHeader === false)!;
    const footnoteMatch = all.find((m) => Boolean(m.footnoteContext))!;
    const cellMatch = all.find((m) => Boolean(m.cellContext))!;
    const bodyMatch = all.find(
      (m) => !m.headerFooterContext && !m.footnoteContext && !m.cellContext
    )!;

    assert.ok(headerMatch && footerMatch && footnoteMatch && cellMatch && bodyMatch);
    // Emoji scalar offset preserved in header & footnote
    assert.equal(headerMatch.charOffset, 6);
    assert.equal(footnoteMatch.charOffset, 5);

    for (const m of [headerMatch, footerMatch, footnoteMatch, cellMatch, bodyMatch]) {
      assert.ok(getMatchHighlightRects(doc, m).length > 0);
      assert.equal(getMatchPageIndex(doc, m), 0);
      assert.equal(matchStillMatches(doc, m, 'target', false), true);
    }

    // Individual Replace One on footnote and header
    assert.equal(
      replaceMatchAt(doc, footnoteMatch, 'FN_OK', { query: 'target', caseSensitive: false }),
      true
    );
    assert.equal(matchStillMatches(doc, footnoteMatch, 'target', false), false);
    assert.equal(
      replaceMatchAt(doc, footnoteMatch, 'STALE', { query: 'target', caseSensitive: false }),
      false
    );
    assert.ok((readFootnoteInfo(doc, {
      kind: 'footnote',
      sectionIndex: 0,
      parentParaIndex: fn.paraIdx,
      controlIndex: fn.controlIdx,
      fnParaIndex: 0,
      charOffset: 0,
      pageIndex: 0,
      footnoteIndex: 0
    })?.texts ?? [])[0]?.includes('😀 각주 FN_OK 설명'));

    assert.equal(
      replaceMatchAt(doc, headerMatch, 'HDR_OK', { query: 'target', caseSensitive: false }),
      true
    );
    assert.equal(readHeaderFooterInfo(doc, 0, true, 0)?.text, '😀 머리말 HDR_OK 제목');

    // Atomic Replace All for the remaining 3 matches (body, cell, footer) + Undo
    const snapId = doc.saveSnapshot();
    const replaced = replaceAllMatches(doc, 'target', 'ALL_OK', false);
    assert.equal(replaced, 3);
    history.commitPreparedSnapshot(doc, snapId, null);

    assert.equal(findAllMatches(doc, 'target', false).length, 0);
    assert.equal(readHeaderFooterInfo(doc, 0, false, 0)?.text, '꼬리말 ALL_OK 끝');
    assert.ok(exportToPlainText(doc).includes('ALL_OK'));

    assert.equal(history.undo(doc, null).ok, true);
    assert.equal(findAllMatches(doc, 'target', false).length, 3);
    assert.equal(readHeaderFooterInfo(doc, 0, false, 0)?.text, '꼬리말 target 끝');
  } finally {
    history.clear(doc);
    safeFreeDocument(doc);
  }
});
