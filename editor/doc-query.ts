import type { HwpDocument } from './vendor/rhwp/rhwp.js';
import {
  hasSelectionRange,
  hitTestResponseToCursor,
  orderPair,
  sameCell,
  sameFootnote,
  sameHeaderFooter,
  type CharFormatInput
} from './cursor-utils';
import { parseJsonSafe } from './engine';
import type {
  CellCursor,
  CellInfo,
  CharProps,
  CursorPosition,
  CursorRect,
  FootnoteCursor,
  HeaderFooterCursor,
  HitTestResponse,
  LineInfo,
  ParaProps,
  SelectionRect,
  TableDimensions
} from './types';
import { countCodePoints } from './utils';

import { atCellRange, atParagraph, cellPathFor } from './doc-position';

const DEFAULT_CELL_INFO: CellInfo = { row: 0, col: 0, rowSpan: 1, colSpan: 1 };
const DEFAULT_TABLE_DIMS: TableDimensions = { rowCount: 1, colCount: 1, cellCount: 1 };

interface RawFootnoteInfo {
  ok?: boolean;
  paraCount?: number;
  totalTextLen?: number;
  number?: number;
  texts?: string[];
}

interface RawPageFootnoteInfo {
  ok?: boolean;
  sectionIdx?: number;
  paraIdx?: number;
  controlIdx?: number;
}

export interface RawHeaderFooterInfo {
  ok?: boolean;
  exists?: boolean;
  paraCount?: number;
  text?: string;
  label?: string;
}

export interface HeaderFooterZoneHit {
  sectionIndex: number;
  isHeader: boolean;
  applyTo: number;
}

export function readHeaderFooterInfo(
  doc: HwpDocument,
  sectionIndex: number,
  isHeader: boolean,
  applyTo: number
): RawHeaderFooterInfo | null {
  try {
    const raw = doc.getHeaderFooter(sectionIndex, isHeader, applyTo);
    const parsed = parseJsonSafe<RawHeaderFooterInfo | null>(raw, null);
    return parsed?.ok && parsed.exists ? parsed : null;
  } catch {
    return null;
  }
}

export function hitTestHeaderFooterZone(
  doc: HwpDocument,
  pageIndex: number,
  x: number,
  y: number
): HeaderFooterZoneHit | null {
  try {
    const parsed = parseJsonSafe<{
      hit?: boolean;
      isHeader?: boolean;
      sectionIndex?: number;
      applyTo?: number;
    } | null>(doc.hitTestHeaderFooter(pageIndex, x, y), null);
    if (
      !parsed?.hit ||
      typeof parsed.isHeader !== 'boolean' ||
      typeof parsed.sectionIndex !== 'number' ||
      typeof parsed.applyTo !== 'number'
    ) {
      return null;
    }
    return {
      sectionIndex: parsed.sectionIndex,
      isHeader: parsed.isHeader,
      applyTo: parsed.applyTo
    };
  } catch {
    return null;
  }
}

export function readFootnoteInfo(doc: HwpDocument, pos: FootnoteCursor): RawFootnoteInfo | null {
  try {
    const raw = doc.getFootnoteInfo(pos.sectionIndex, pos.parentParaIndex, pos.controlIndex);
    const parsed = parseJsonSafe<RawFootnoteInfo | null>(raw, null);
    return parsed?.ok ? parsed : null;
  } catch {
    return null;
  }
}

export function locateFootnoteOnPage(
  doc: HwpDocument,
  pos: FootnoteCursor
): { pageIndex: number; footnoteIndex: number } | null {
  const matches = (raw: string): boolean => {
    const info = parseJsonSafe<RawPageFootnoteInfo | null>(raw, null);
    return Boolean(
      info?.ok &&
        info.sectionIdx === pos.sectionIndex &&
        info.paraIdx === pos.parentParaIndex &&
        info.controlIdx === pos.controlIndex
    );
  };

  try {
    if (
      pos.pageIndex >= 0 &&
      pos.footnoteIndex >= 0 &&
      doc.pageHasFootnoteFootholds(pos.pageIndex) &&
      matches(doc.getPageFootnoteInfo(pos.pageIndex, pos.footnoteIndex))
    ) {
      return { pageIndex: pos.pageIndex, footnoteIndex: pos.footnoteIndex };
    }
  } catch {
    // Cached page/index may be stale after reflow; fall back to page scan
  }

  try {
    const pageCount = Math.max(0, doc.pageCount());
    for (let p = 0; p < pageCount; p++) {
      if (!doc.pageHasFootnoteFootholds(p)) continue;
      for (let fnIdx = 0; ; fnIdx++) {
        try {
          const raw = doc.getPageFootnoteInfo(p, fnIdx);
          if (matches(raw)) {
            return { pageIndex: p, footnoteIndex: fnIdx };
          }
          const parsed = parseJsonSafe<RawPageFootnoteInfo | null>(raw, null);
          if (!parsed?.ok) break;
        } catch {
          break;
        }
      }
    }
  } catch {
    // Ignore scan failure
  }
  return null;
}

export function hitTestToCursor(
  doc: HwpDocument,
  pageIndex: number,
  x: number,
  y: number
): CursorPosition | null {
  try {
    if (doc.pageHasFootnoteFootholds(pageIndex)) {
      const zone = parseJsonSafe<{ hit?: boolean }>(doc.hitTestFootnote(pageIndex, x, y), {});
      if (zone.hit) {
        const fnHit = parseJsonSafe<{
          hit?: boolean;
          footnoteIndex?: number;
          fnParaIndex?: number;
          charOffset?: number;
        }>(doc.hitTestInFootnote(pageIndex, x, y), {});
        if (fnHit.hit && typeof fnHit.footnoteIndex === 'number') {
          const pageFn = parseJsonSafe<RawPageFootnoteInfo>(
            doc.getPageFootnoteInfo(pageIndex, fnHit.footnoteIndex),
            {}
          );
          if (
            pageFn.ok &&
            typeof pageFn.sectionIdx === 'number' &&
            typeof pageFn.paraIdx === 'number' &&
            typeof pageFn.controlIdx === 'number'
          ) {
            const cursor: FootnoteCursor = {
              kind: 'footnote',
              sectionIndex: pageFn.sectionIdx,
              parentParaIndex: pageFn.paraIdx,
              controlIndex: pageFn.controlIdx,
              fnParaIndex: Number(fnHit.fnParaIndex ?? 0),
              charOffset: Number(fnHit.charOffset ?? 0),
              pageIndex,
              footnoteIndex: fnHit.footnoteIndex
            };
            const info = readFootnoteInfo(doc, cursor);
            if (typeof info?.number === 'number') {
              cursor.footnoteNumber = info.number;
            }
            return cursor;
          }
        }
      }
    }
  } catch {
    // Fall back to body/table hit-test if footnote probe fails
  }

  try {
    const zone = hitTestHeaderFooterZone(doc, pageIndex, x, y);
    if (zone && readHeaderFooterInfo(doc, zone.sectionIndex, zone.isHeader, zone.applyTo)) {
      const hfHit = parseJsonSafe<{
        hit?: boolean;
        sectionIndex?: number;
        applyTo?: number;
        paraIndex?: number;
        charOffset?: number;
      }>(
        doc.hitTestInHeaderFooterTarget(pageIndex, zone.sectionIndex, zone.isHeader, zone.applyTo, x, y),
        {}
      );
      if (hfHit.hit) {
        return {
          kind: 'headerFooter',
          sectionIndex: Number(hfHit.sectionIndex ?? zone.sectionIndex),
          isHeader: zone.isHeader,
          applyTo: Number(hfHit.applyTo ?? zone.applyTo),
          hfParaIndex: Number(hfHit.paraIndex ?? 0),
          charOffset: Number(hfHit.charOffset ?? 0),
          pageIndex
        };
      }
    }
  } catch {
    // Fall back to body/table hit-test if header/footer probe fails
  }

  try {
    const raw = doc.hitTest(pageIndex, x, y);
    return hitTestResponseToCursor(parseJsonSafe<HitTestResponse | null>(raw, null));
  } catch {
    return null;
  }
}

export function getParaLen(doc: HwpDocument, pos: CursorPosition): number {
  if (pos.kind === 'footnote') {
    const info = readFootnoteInfo(doc, pos);
    return countCodePoints(info?.texts?.[pos.fnParaIndex] ?? '');
  }
  if (pos.kind === 'headerFooter') {
    try {
      const info = parseJsonSafe<{ ok?: boolean; charCount?: number; text?: string } | null>(
        doc.getHeaderFooterParaInfo(pos.sectionIndex, pos.isHeader, pos.applyTo, pos.hfParaIndex),
        null
      );
      if (!info?.ok) return 0;
      return typeof info.charCount === 'number' ? info.charCount : countCodePoints(info.text ?? '');
    } catch {
      return 0;
    }
  }
  try {
    return atParagraph(
      pos,
      (...args) => doc.getParagraphLength(...args),
      (...args) => doc.getCellParagraphLength(...args),
      (...args) => doc.getCellParagraphLengthByPath(...args)
    );
  } catch {
    return 0;
  }
}

export function getLineInfo(doc: HwpDocument, pos: CursorPosition): LineInfo {
  const fallback: LineInfo = {
    lineIndex: 0,
    lineCount: 1,
    charStart: 0,
    charEnd: getParaLen(doc, pos)
  };
  // The engine exposes per-line bounds only for body and direct cell paragraphs.
  if (
    pos.kind === 'footnote' ||
    pos.kind === 'headerFooter' ||
    (pos.kind === 'cell' && (pos.cellPath?.length ?? 0) > 1)
  ) {
    return fallback;
  }
  try {
    const raw =
      pos.kind === 'body'
        ? doc.getLineInfo(pos.sectionIndex, pos.paragraphIndex, pos.charOffset)
        : doc.getLineInfoInCell(
            pos.sectionIndex,
            pos.parentParaIndex,
            pos.controlIndex,
            pos.cellIndex,
            pos.cellParaIndex,
            pos.charOffset
          );
    return parseJsonSafe<LineInfo>(raw, fallback);
  } catch {
    return fallback;
  }
}

export function getCursorRect(doc: HwpDocument, pos: CursorPosition): CursorRect | null {
  if (pos.kind === 'footnote') {
    try {
      const loc = locateFootnoteOnPage(doc, pos);
      if (!loc) return null;
      const rect = parseJsonSafe<CursorRect | null>(
        doc.getCursorRectInFootnote(loc.pageIndex, loc.footnoteIndex, pos.fnParaIndex, pos.charOffset),
        null
      );
      if (!rect) return null;
      if (rect.height > 0) return rect;

      const len = getParaLen(doc, pos);
      if (len > 0) {
        const probeStart = pos.charOffset < len ? pos.charOffset : len - 1;
        const probeRects = parseJsonSafe<SelectionRect[]>(
          doc.getSelectionRectsInFootnote(
            loc.pageIndex,
            loc.footnoteIndex,
            pos.fnParaIndex,
            probeStart,
            pos.fnParaIndex,
            probeStart + 1
          ),
          []
        );
        if (probeRects.length > 0 && probeRects[0].height > 0) {
          return { ...rect, y: probeRects[0].y, height: probeRects[0].height };
        }
      }
      return { ...rect, y: Math.max(0, rect.y - 10), height: 12 };
    } catch {
      return null;
    }
  }
  if (pos.kind === 'headerFooter') {
    try {
      const pageHint = Math.max(0, Math.min(pos.pageIndex, Math.max(0, doc.pageCount() - 1)));
      const rect = parseJsonSafe<CursorRect | null>(
        doc.getCursorRectInHeaderFooter(
          pos.sectionIndex,
          pos.isHeader,
          pos.applyTo,
          pos.hfParaIndex,
          pos.charOffset,
          pageHint
        ),
        null
      );
      if (!rect) return null;
      return rect.height > 0 ? rect : { ...rect, height: 12 };
    } catch {
      return null;
    }
  }
  try {
    const raw = atParagraph(
      pos,
      (...args) => doc.getCursorRect(...args, pos.charOffset),
      (...args) => doc.getCursorRectInCell(...args, pos.charOffset),
      (...args) => doc.getCursorRectByPath(...args, pos.charOffset)
    );
    return parseJsonSafe<CursorRect | null>(raw, null);
  } catch {
    return null;
  }
}

export function getSelectionRects(
  doc: HwpDocument,
  anchor: CursorPosition | null,
  caret: CursorPosition | null
): SelectionRect[] {
  if (!hasSelectionRange(anchor, caret)) {
    return [];
  }
  const { start, end } = orderPair(anchor!, caret!);
  try {
    if (start.kind === 'body' && end.kind === 'body' && start.sectionIndex === end.sectionIndex) {
      return parseJsonSafe<SelectionRect[]>(
        doc.getSelectionRects(
          start.sectionIndex,
          start.paragraphIndex,
          start.charOffset,
          end.paragraphIndex,
          end.charOffset
        ),
        []
      );
    }
    if (start.kind === 'cell' && end.kind === 'cell' && sameCell(start, end)) {
      return parseJsonSafe<SelectionRect[]>(
        atCellRange(
          start,
          end,
          (...args) => doc.getSelectionRectsInCell(...args),
          (...args) => doc.getSelectionRectsInCellByPath(...args)
        ),
        []
      );
    }
    if (start.kind === 'footnote' && end.kind === 'footnote' && sameFootnote(start, end)) {
      const loc = locateFootnoteOnPage(doc, start);
      if (!loc) return [];
      return parseJsonSafe<SelectionRect[]>(
        doc.getSelectionRectsInFootnote(
          loc.pageIndex,
          loc.footnoteIndex,
          start.fnParaIndex,
          start.charOffset,
          end.fnParaIndex,
          end.charOffset
        ),
        []
      );
    }
    if (start.kind === 'headerFooter' && end.kind === 'headerFooter' && sameHeaderFooter(start, end)) {
      const pageNum = Math.max(0, Math.min(start.pageIndex, Math.max(0, doc.pageCount() - 1)));
      return parseJsonSafe<SelectionRect[]>(
        doc.getSelectionRectsInHeaderFooter(
          start.sectionIndex,
          start.isHeader,
          start.applyTo,
          pageNum,
          start.hfParaIndex,
          start.charOffset,
          end.hfParaIndex,
          end.charOffset
        ),
        []
      );
    }
  } catch {
    return [];
  }
  return [];
}

export function readSelectedPlainText(
  doc: HwpDocument,
  anchor: CursorPosition | null,
  caret: CursorPosition | null
): string {
  if (!hasSelectionRange(anchor, caret)) {
    return '';
  }
  const { start, end } = orderPair(anchor!, caret!);
  try {
    if (start.kind === 'body' && end.kind === 'body' && start.sectionIndex === end.sectionIndex) {
      const res = parseJsonSafe<{ ok?: boolean; text?: string }>(
        doc.copySelection(
          start.sectionIndex,
          start.paragraphIndex,
          start.charOffset,
          end.paragraphIndex,
          end.charOffset
        ),
        {}
      );
      return res.text ?? '';
    }
    if (start.kind === 'cell' && end.kind === 'cell' && sameCell(start, end)) {
      const res = parseJsonSafe<{ ok?: boolean; text?: string }>(
        atCellRange(
          start,
          end,
          (...args) => doc.copySelectionInCell(...args),
          (...args) => doc.copySelectionInCellByPath(...args)
        ),
        {}
      );
      return res.text ?? '';
    }
    if (start.kind === 'footnote' && end.kind === 'footnote' && sameFootnote(start, end)) {
      const info = readFootnoteInfo(doc, start);
      const texts = info?.texts ?? [];
      const lines: string[] = [];
      for (let p = start.fnParaIndex; p <= end.fnParaIndex; p++) {
        const chars = Array.from(texts[p] ?? '');
        const from = p === start.fnParaIndex ? start.charOffset : 0;
        const to = p === end.fnParaIndex ? end.charOffset : chars.length;
        lines.push(chars.slice(from, to).join(''));
      }
      return lines.join('\n');
    }
    if (start.kind === 'headerFooter' && end.kind === 'headerFooter' && sameHeaderFooter(start, end)) {
      const res = parseJsonSafe<{ ok?: boolean; text?: string }>(
        doc.copySelectionInHeaderFooter(
          start.sectionIndex,
          start.isHeader,
          start.applyTo,
          start.hfParaIndex,
          start.charOffset,
          end.hfParaIndex,
          end.charOffset
        ),
        {}
      );
      return res.text ?? '';
    }
  } catch {
    // Ignore selection copy errors
  }
  return '';
}

export function readCellInfo(doc: HwpDocument, pos: CellCursor): CellInfo {
  return { ...DEFAULT_CELL_INFO, ...readCellInfoOrNull(doc, pos) };
}

export function readCellInfoOrNull(doc: HwpDocument, pos: CellCursor): Partial<CellInfo> | null {
  try {
    const raw =
      (pos.cellPath?.length ?? 0) > 1
        ? doc.getCellInfoByPath(pos.sectionIndex, pos.parentParaIndex, JSON.stringify(pos.cellPath))
        : doc.getCellInfo(pos.sectionIndex, pos.parentParaIndex, pos.controlIndex, pos.cellIndex);
    return parseJsonSafe<Partial<CellInfo> | null>(raw, null);
  } catch {
    return null;
  }
}

export function readTableDimensions(doc: HwpDocument, pos: CellCursor): TableDimensions {
  try {
    return parseJsonSafe<TableDimensions>(
      (pos.cellPath?.length ?? 0) > 1
        ? doc.getTableDimensionsByPath(
            pos.sectionIndex,
            pos.parentParaIndex,
            JSON.stringify(pos.cellPath)
          )
        : doc.getTableDimensions(pos.sectionIndex, pos.parentParaIndex, pos.controlIndex),
      DEFAULT_TABLE_DIMS
    );
  } catch {
    return DEFAULT_TABLE_DIMS;
  }
}

interface CharShapeRunInfo {
  startOffset?: number;
  endOffset?: number;
  charShapeId?: number;
}

function readRawCharPropsAt(doc: HwpDocument, pos: CursorPosition): CharProps {
  if (pos.kind === 'footnote') {
    return {};
  }
  if (pos.kind === 'headerFooter') {
    try {
      const raw = doc.getCharPropertiesInHeaderFooter(
        pos.sectionIndex,
        pos.isHeader,
        pos.applyTo,
        pos.hfParaIndex,
        pos.charOffset
      );
      return parseJsonSafe<CharProps>(raw, {});
    } catch {
      return {};
    }
  }
  try {
    const raw = atParagraph(
      pos,
      (...args) => doc.getCharPropertiesAt(...args, pos.charOffset),
      (...args) => doc.getCellCharPropertiesAt(...args, pos.charOffset),
      (...args) => doc.getCellCharPropertiesAtByPath(...args, pos.charOffset)
    );
    return parseJsonSafe<CharProps>(raw, {});
  } catch {
    return {};
  }
}

export function readCharPropsAt(
  doc: HwpDocument,
  pos: CursorPosition,
  pending?: CharFormatInput | null
): CharProps {
  const probeOffset = pos.charOffset > 0 ? pos.charOffset - 1 : 0;
  const base = readRawCharPropsAt(doc, { ...pos, charOffset: probeOffset });
  return {
    ...base,
    ...(pending ?? {})
  };
}

export function readSelectionCharProps(
  doc: HwpDocument,
  anchor: CursorPosition,
  caret: CursorPosition
): CharProps {
  const { start, end } = orderPair(anchor, caret);
  let firstProps: CharProps | null = null;
  let allBold = true;
  let allItalic = true;
  let allUnderline = true;
  let allStrike = true;
  let inspectedAny = false;
  const shapeCache = new Map<number, CharProps>();

  const inspect = (props: CharProps): void => {
    if (!firstProps) {
      firstProps = props;
    }
    inspectedAny = true;
    allBold = allBold && Boolean(props.bold);
    allItalic = allItalic && Boolean(props.italic);
    allUnderline = allUnderline && Boolean(props.underline);
    allStrike = allStrike && Boolean(props.strikethrough);
  };

  const allFlagsFalse = (): boolean =>
    firstProps !== null && !allBold && !allItalic && !allUnderline && !allStrike;

  const inspectRuns = (
    rawRuns: string,
    sOff: number,
    eOff: number,
    readFallbackPos: (offset: number) => CursorPosition
  ): void => {
    let runs: CharShapeRunInfo[] = [];
    try {
      const parsed = parseJsonSafe<CharShapeRunInfo[]>(rawRuns, []);
      if (Array.isArray(parsed)) {
        runs = parsed.filter((r) => (r.endOffset ?? eOff) > (r.startOffset ?? sOff));
      }
    } catch {
      runs = [];
    }

    if (runs.length > 0) {
      for (const run of runs) {
        const probeOff = Math.max(sOff, run.startOffset ?? sOff);
        let props: CharProps;
        if (typeof run.charShapeId === 'number') {
          const cached = shapeCache.get(run.charShapeId);
          if (cached) {
            props = cached;
          } else {
            props = readRawCharPropsAt(doc, readFallbackPos(probeOff));
            shapeCache.set(run.charShapeId, props);
          }
        } else {
          props = readRawCharPropsAt(doc, readFallbackPos(probeOff));
        }
        inspect(props);
        if (allFlagsFalse()) {
          break;
        }
      }
      return;
    }

    inspect(readRawCharPropsAt(doc, readFallbackPos(sOff)));
  };

  if (start.kind === 'body' && end.kind === 'body' && start.sectionIndex === end.sectionIndex) {
    for (let p = start.paragraphIndex; p <= end.paragraphIndex; p++) {
      const len = doc.getParagraphLength(start.sectionIndex, p);
      const sOff = p === start.paragraphIndex ? start.charOffset : 0;
      const eOff = p === end.paragraphIndex ? end.charOffset : len;
      if (eOff <= sOff) continue;

      let rawRuns = '';
      try {
        rawRuns = doc.getCharShapeRuns(start.sectionIndex, p, sOff, eOff);
      } catch {
        rawRuns = '';
      }
      inspectRuns(rawRuns, sOff, eOff, (offset) => ({
        kind: 'body',
        sectionIndex: start.sectionIndex,
        paragraphIndex: p,
        charOffset: offset
      }));
      if (allFlagsFalse()) break;
    }
  } else if (start.kind === 'cell' && end.kind === 'cell' && sameCell(start, end)) {
    for (let cp = start.cellParaIndex; cp <= end.cellParaIndex; cp++) {
      const len = getParaLen(doc, { ...start, cellParaIndex: cp });
      const sOff = cp === start.cellParaIndex ? start.charOffset : 0;
      const eOff = cp === end.cellParaIndex ? end.charOffset : len;
      if (eOff <= sOff) continue;

      const cellPath = cellPathFor(start, cp);
      let rawRuns = '';
      try {
        rawRuns = doc.getCharShapeRunsInCellByPath(
          start.sectionIndex,
          start.parentParaIndex,
          JSON.stringify(cellPath),
          sOff,
          eOff
        );
      } catch {
        rawRuns = '';
      }
      inspectRuns(rawRuns, sOff, eOff, (offset) => ({
        ...start,
        cellParaIndex: cp,
        cellPath,
        charOffset: offset
      }));
      if (allFlagsFalse()) break;
    }
  } else if (start.kind === 'headerFooter' && end.kind === 'headerFooter' && sameHeaderFooter(start, end)) {
    for (let p = start.hfParaIndex; p <= end.hfParaIndex; p++) {
      const len = getParaLen(doc, { ...start, hfParaIndex: p });
      const sOff = p === start.hfParaIndex ? start.charOffset : 0;
      const eOff = p === end.hfParaIndex ? end.charOffset : len;
      if (eOff <= sOff) continue;
      for (let offset = sOff; offset < eOff; offset++) {
        inspect(readRawCharPropsAt(doc, { ...start, hfParaIndex: p, charOffset: offset }));
        if (allFlagsFalse()) break;
      }
      if (allFlagsFalse()) break;
    }
  }

  if (inspectedAny && firstProps) {
    return {
      ...(firstProps as CharProps),
      bold: allBold,
      italic: allItalic,
      underline: allUnderline,
      strikethrough: allStrike
    };
  }
  return readCharPropsAt(doc, start, null);
}

export function readParaPropsAt(doc: HwpDocument, pos: CursorPosition): ParaProps {
  if (pos.kind === 'footnote') {
    try {
      const raw = doc.getParaPropertiesInFootnote(
        pos.sectionIndex,
        pos.parentParaIndex,
        pos.controlIndex,
        pos.fnParaIndex
      );
      return parseJsonSafe<ParaProps>(raw, {});
    } catch {
      return {};
    }
  }
  if (pos.kind === 'headerFooter') {
    try {
      const raw = doc.getParaPropertiesInHf(
        pos.sectionIndex,
        pos.isHeader,
        pos.applyTo,
        pos.hfParaIndex
      );
      return parseJsonSafe<ParaProps>(raw, {});
    } catch {
      return {};
    }
  }
  try {
    const raw = atParagraph(
      pos,
      (...args) => doc.getParaPropertiesAt(...args),
      (...args) => doc.getCellParaPropertiesAt(...args),
      (...args) => doc.getCellParaPropertiesAtByPath(...args)
    );
    return parseJsonSafe<ParaProps>(raw, {});
  } catch {
    return {};
  }
}

export function readStyleIdAt(doc: HwpDocument, pos: CursorPosition): number {
  if (pos.kind !== 'body') {
    return 0;
  }
  try {
    const raw = doc.getStyleAt(pos.sectionIndex, pos.paragraphIndex);
    return parseJsonSafe<{ id?: number }>(raw, {}).id ?? 0;
  } catch {
    return 0;
  }
}
