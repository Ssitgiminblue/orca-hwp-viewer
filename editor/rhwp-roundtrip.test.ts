import { assert, test } from 'orca/testing';
import {
  applyCharFormatToSelection,
  readCharPropsAt,
  readSelectionCharProps
} from './doc-ops';
import {
  exportDocumentBytes,
  initRhwpEngine,
  openHwpBytes,
  safeFreeDocument
} from './engine';
import { deriveDocumentBaseName } from './export-menu';
import { exportToMarkdown, exportToPlainText } from './exporter';
import { SnapshotHistory } from './history';
import { findAllMatches, replaceAllMatches } from './search';
import type { BodyCursor, CellCursor } from './types';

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

test('round-trips blank hwpx editing, table creation, undo/redo, search, and markdown export', async () => {
  const wasmBytes = await loadWasmBytes();
  await initRhwpEngine(wasmBytes);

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
  const wasmBytes = await loadWasmBytes();
  await initRhwpEngine(wasmBytes);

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
  const wasmBytes = await loadWasmBytes();
  await initRhwpEngine(wasmBytes);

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
      if (i > 0) doc.insertParagraph(0, i, 0);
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
  const wasmBytes = await loadWasmBytes();
  await initRhwpEngine(wasmBytes);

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
    doc.insertParagraph(0, 1, 0);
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
  const wasmBytes = await loadWasmBytes();
  await initRhwpEngine(wasmBytes);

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
