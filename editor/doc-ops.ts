import type { HwpDocument } from './vendor/rhwp/rhwp.js';
import {
  buildCharFormatPayload,
  clonePos,
  hasSelectionRange,
  hitTestResponseToCursor,
  isDistributionErrorMessage,
  orderPair,
  sameCell,
  type CharFormatInput
} from './cursor-utils';
import { parseJsonSafe } from './engine';
import type {
  CellCursor,
  CellInfo,
  CharProps,
  CursorPosition,
  CursorRect,
  HitTestResponse,
  LineInfo,
  ParaProps,
  SelectionRect,
  TableDimensions
} from './types';

export type DistributionBlockedHandler = () => void;

const DEFAULT_CELL_INFO: CellInfo = { row: 0, col: 0, rowSpan: 1, colSpan: 1 };
const DEFAULT_TABLE_DIMS: TableDimensions = { rowCount: 1, colCount: 1, cellCount: 1 };

export function runEditCall(
  fn: () => string,
  onDistributionBlocked: DistributionBlockedHandler
): boolean {
  try {
    const raw = fn();
    const parsed = parseJsonSafe<{ ok?: boolean; error?: string }>(raw, { ok: true });
    if (parsed.ok === false) {
      if (isDistributionErrorMessage(parsed.error)) {
        onDistributionBlocked();
      }
      return false;
    }
    return true;
  } catch (error) {
    if (isDistributionErrorMessage(error)) {
      onDistributionBlocked();
    }
    return false;
  }
}

export function hitTestToCursor(
  doc: HwpDocument,
  pageIndex: number,
  x: number,
  y: number
): CursorPosition | null {
  try {
    const raw = doc.hitTest(pageIndex, x, y);
    return hitTestResponseToCursor(parseJsonSafe<HitTestResponse | null>(raw, null));
  } catch {
    return null;
  }
}

export function getParaLen(doc: HwpDocument, pos: CursorPosition): number {
  try {
    if (pos.kind === 'body') {
      return doc.getParagraphLength(pos.sectionIndex, pos.paragraphIndex);
    }
    return doc.getCellParagraphLength(
      pos.sectionIndex,
      pos.parentParaIndex,
      pos.controlIndex,
      pos.cellIndex,
      pos.cellParaIndex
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
  try {
    const raw =
      pos.kind === 'body'
        ? doc.getCursorRect(pos.sectionIndex, pos.paragraphIndex, pos.charOffset)
        : doc.getCursorRectInCell(
            pos.sectionIndex,
            pos.parentParaIndex,
            pos.controlIndex,
            pos.cellIndex,
            pos.cellParaIndex,
            pos.charOffset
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
        doc.getSelectionRectsInCell(
          start.sectionIndex,
          start.parentParaIndex,
          start.controlIndex,
          start.cellIndex,
          start.cellParaIndex,
          start.charOffset,
          end.cellParaIndex,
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
        doc.copySelectionInCell(
          start.sectionIndex,
          start.parentParaIndex,
          start.controlIndex,
          start.cellIndex,
          start.cellParaIndex,
          start.charOffset,
          end.cellParaIndex,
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
  try {
    return parseJsonSafe<CellInfo>(
      doc.getCellInfo(pos.sectionIndex, pos.parentParaIndex, pos.controlIndex, pos.cellIndex),
      DEFAULT_CELL_INFO
    );
  } catch {
    return DEFAULT_CELL_INFO;
  }
}

export function readCellInfoOrNull(doc: HwpDocument, pos: CellCursor): Partial<CellInfo> | null {
  try {
    return parseJsonSafe<Partial<CellInfo> | null>(
      doc.getCellInfo(pos.sectionIndex, pos.parentParaIndex, pos.controlIndex, pos.cellIndex),
      null
    );
  } catch {
    return null;
  }
}

export function readTableDimensions(doc: HwpDocument, pos: CellCursor): TableDimensions {
  try {
    return parseJsonSafe<TableDimensions>(
      doc.getTableDimensions(pos.sectionIndex, pos.parentParaIndex, pos.controlIndex),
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

function buildCellPathForPara(pos: CellCursor, cellParaIndex: number) {
  if (pos.cellPath && pos.cellPath.length > 0) {
    return pos.cellPath.map((step, idx) =>
      idx === pos.cellPath!.length - 1 ? { ...step, cellParaIndex } : { ...step }
    );
  }
  return [{ controlIndex: pos.controlIndex, cellIndex: pos.cellIndex, cellParaIndex }];
}

function readRawCharPropsAt(doc: HwpDocument, pos: CursorPosition): CharProps {
  try {
    const raw =
      pos.kind === 'body'
        ? doc.getCharPropertiesAt(pos.sectionIndex, pos.paragraphIndex, pos.charOffset)
        : pos.cellPath && pos.cellPath.length > 1
          ? doc.getCellCharPropertiesAtByPath(
              pos.sectionIndex,
              pos.parentParaIndex,
              JSON.stringify(pos.cellPath),
              pos.charOffset
            )
          : doc.getCellCharPropertiesAt(
              pos.sectionIndex,
              pos.parentParaIndex,
              pos.controlIndex,
              pos.cellIndex,
              pos.cellParaIndex,
              pos.charOffset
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
      const len = doc.getCellParagraphLength(
        start.sectionIndex,
        start.parentParaIndex,
        start.controlIndex,
        start.cellIndex,
        cp
      );
      const sOff = cp === start.cellParaIndex ? start.charOffset : 0;
      const eOff = cp === end.cellParaIndex ? end.charOffset : len;
      if (eOff <= sOff) continue;

      const cellPath = buildCellPathForPara(start, cp);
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
  try {
    const raw =
      pos.kind === 'body'
        ? doc.getParaPropertiesAt(pos.sectionIndex, pos.paragraphIndex)
        : doc.getCellParaPropertiesAt(
            pos.sectionIndex,
            pos.parentParaIndex,
            pos.controlIndex,
            pos.cellIndex,
            pos.cellParaIndex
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

export function insertTextAt(
  doc: HwpDocument,
  pos: CursorPosition,
  text: string,
  onDistributionBlocked: DistributionBlockedHandler
): boolean {
  return runEditCall(() => {
    if (pos.kind === 'body') {
      return doc.insertText(pos.sectionIndex, pos.paragraphIndex, pos.charOffset, text);
    }
    if (pos.cellPath && pos.cellPath.length > 1) {
      return doc.insertTextInCellByPath(
        pos.sectionIndex,
        pos.parentParaIndex,
        JSON.stringify(pos.cellPath),
        pos.charOffset,
        text
      );
    }
    return doc.insertTextInCell(
      pos.sectionIndex,
      pos.parentParaIndex,
      pos.controlIndex,
      pos.cellIndex,
      pos.cellParaIndex,
      pos.charOffset,
      text
    );
  }, onDistributionBlocked);
}

export function deleteTextAt(
  doc: HwpDocument,
  pos: CursorPosition,
  count: number,
  onDistributionBlocked: DistributionBlockedHandler
): boolean {
  return runEditCall(() => {
    if (pos.kind === 'body') {
      return doc.deleteText(pos.sectionIndex, pos.paragraphIndex, pos.charOffset, count);
    }
    if (pos.cellPath && pos.cellPath.length > 1) {
      return doc.deleteTextInCellByPath(
        pos.sectionIndex,
        pos.parentParaIndex,
        JSON.stringify(pos.cellPath),
        pos.charOffset,
        count
      );
    }
    return doc.deleteTextInCell(
      pos.sectionIndex,
      pos.parentParaIndex,
      pos.controlIndex,
      pos.cellIndex,
      pos.cellParaIndex,
      pos.charOffset,
      count
    );
  }, onDistributionBlocked);
}

export function splitParagraphAt(
  doc: HwpDocument,
  pos: CursorPosition,
  onDistributionBlocked: DistributionBlockedHandler
): CursorPosition | null {
  try {
    const raw =
      pos.kind === 'body'
        ? doc.splitParagraph(pos.sectionIndex, pos.paragraphIndex, pos.charOffset)
        : doc.splitParagraphInCell(
            pos.sectionIndex,
            pos.parentParaIndex,
            pos.controlIndex,
            pos.cellIndex,
            pos.cellParaIndex,
            pos.charOffset
          );
    const res = parseJsonSafe<{
      ok?: boolean;
      paraIdx?: number;
      cellParaIndex?: number;
      error?: string;
    }>(raw, {});
    if (!res.ok) {
      if (isDistributionErrorMessage(res.error)) {
        onDistributionBlocked();
      }
      return null;
    }
    if (pos.kind === 'body') {
      return {
        kind: 'body',
        sectionIndex: pos.sectionIndex,
        paragraphIndex: res.paraIdx ?? pos.paragraphIndex + 1,
        charOffset: 0
      };
    }
    return {
      ...pos,
      cellParaIndex: res.cellParaIndex ?? pos.cellParaIndex + 1,
      charOffset: 0
    };
  } catch (error) {
    if (isDistributionErrorMessage(error)) {
      onDistributionBlocked();
    }
    return null;
  }
}

export function mergePrevParagraph(
  doc: HwpDocument,
  pos: CursorPosition,
  onDistributionBlocked: DistributionBlockedHandler
): CursorPosition | null {
  if (pos.kind === 'body' && pos.paragraphIndex === 0) return null;
  if (pos.kind === 'cell' && pos.cellParaIndex === 0) return null;
  try {
    const raw =
      pos.kind === 'body'
        ? doc.mergeParagraph(pos.sectionIndex, pos.paragraphIndex)
        : doc.mergeParagraphInCell(
            pos.sectionIndex,
            pos.parentParaIndex,
            pos.controlIndex,
            pos.cellIndex,
            pos.cellParaIndex
          );
    const res = parseJsonSafe<{
      ok?: boolean;
      paraIdx?: number;
      cellParaIndex?: number;
      charOffset?: number;
      error?: string;
    }>(raw, {});
    if (!res.ok) {
      if (isDistributionErrorMessage(res.error)) {
        onDistributionBlocked();
      }
      return null;
    }
    if (pos.kind === 'body') {
      return {
        kind: 'body',
        sectionIndex: pos.sectionIndex,
        paragraphIndex: res.paraIdx ?? Math.max(0, pos.paragraphIndex - 1),
        charOffset: Number(res.charOffset ?? 0)
      };
    }
    return {
      ...pos,
      cellParaIndex: res.cellParaIndex ?? Math.max(0, pos.cellParaIndex - 1),
      charOffset: Number(res.charOffset ?? 0)
    };
  } catch (error) {
    if (isDistributionErrorMessage(error)) {
      onDistributionBlocked();
    }
    return null;
  }
}

export function deleteSelectionRange(
  doc: HwpDocument,
  anchor: CursorPosition,
  caret: CursorPosition,
  onDistributionBlocked: DistributionBlockedHandler
): CursorPosition {
  const { start, end } = orderPair(anchor, caret);

  if (start.kind === 'body' && end.kind === 'body' && start.sectionIndex === end.sectionIndex) {
    runEditCall(
      () =>
        doc.deleteRange(
          start.sectionIndex,
          start.paragraphIndex,
          start.charOffset,
          end.paragraphIndex,
          end.charOffset
        ),
      onDistributionBlocked
    );
    return clonePos(start);
  }

  if (start.kind === 'cell' && end.kind === 'cell' && sameCell(start, end)) {
    runEditCall(
      () =>
        doc.deleteRangeInCell(
          start.sectionIndex,
          start.parentParaIndex,
          start.controlIndex,
          start.cellIndex,
          start.cellParaIndex,
          start.charOffset,
          end.cellParaIndex,
          end.charOffset
        ),
      onDistributionBlocked
    );
    return clonePos(start);
  }

  return clonePos(start);
}

export function applyCharFormatSpan(
  doc: HwpDocument,
  pos: CursorPosition,
  startOffset: number,
  length: number,
  props: CharFormatInput,
  onDistributionBlocked: DistributionBlockedHandler
): boolean {
  if (length <= 0) {
    return false;
  }
  const jsonPayload = buildCharFormatPayload(props);
  return runEditCall(() => {
    if (pos.kind === 'body') {
      return doc.applyCharFormat(
        pos.sectionIndex,
        pos.paragraphIndex,
        startOffset,
        startOffset + length,
        jsonPayload
      );
    }
    return doc.applyCharFormatInCell(
      pos.sectionIndex,
      pos.parentParaIndex,
      pos.controlIndex,
      pos.cellIndex,
      pos.cellParaIndex,
      startOffset,
      startOffset + length,
      jsonPayload
    );
  }, onDistributionBlocked);
}

export function applyCharFormatToSelection(
  doc: HwpDocument,
  anchor: CursorPosition,
  caret: CursorPosition,
  props: CharFormatInput,
  onBeforeMutate: () => void,
  onDistributionBlocked: DistributionBlockedHandler
): boolean {
  const jsonPayload = buildCharFormatPayload(props);

  if (
    anchor.kind === 'body' &&
    caret.kind === 'body' &&
    anchor.sectionIndex === caret.sectionIndex
  ) {
    const { start, end } = orderPair(anchor, caret);
    const startBody = start as { paragraphIndex: number; charOffset: number };
    const endBody = end as { paragraphIndex: number; charOffset: number };
    onBeforeMutate();

    let anyOk = false;
    for (let p = startBody.paragraphIndex; p <= endBody.paragraphIndex; p++) {
      const len = doc.getParagraphLength(caret.sectionIndex, p);
      const sOff = p === startBody.paragraphIndex ? startBody.charOffset : 0;
      const eOff = p === endBody.paragraphIndex ? endBody.charOffset : len;
      if (eOff <= sOff) continue;
      if (
        runEditCall(
          () => doc.applyCharFormat(caret.sectionIndex, p, sOff, eOff, jsonPayload),
          onDistributionBlocked
        )
      ) {
        anyOk = true;
      }
    }
    return anyOk;
  }

  if (anchor.kind === 'cell' && caret.kind === 'cell' && sameCell(anchor, caret)) {
    const { start, end } = orderPair(anchor, caret);
    const startCell = start as { cellParaIndex: number; charOffset: number };
    const endCell = end as { cellParaIndex: number; charOffset: number };
    onBeforeMutate();

    let anyOk = false;
    for (let cp = startCell.cellParaIndex; cp <= endCell.cellParaIndex; cp++) {
      const len = doc.getCellParagraphLength(
        caret.sectionIndex,
        caret.parentParaIndex,
        caret.controlIndex,
        caret.cellIndex,
        cp
      );
      const sOff = cp === startCell.cellParaIndex ? startCell.charOffset : 0;
      const eOff = cp === endCell.cellParaIndex ? endCell.charOffset : len;
      if (eOff <= sOff) continue;
      if (
        runEditCall(
          () =>
            caret.cellPath && caret.cellPath.length > 1
              ? doc.applyCharFormatInCellByPath(
                  caret.sectionIndex,
                  caret.parentParaIndex,
                  JSON.stringify(buildCellPathForPara(caret, cp)),
                  sOff,
                  eOff,
                  jsonPayload
                )
              : doc.applyCharFormatInCell(
                  caret.sectionIndex,
                  caret.parentParaIndex,
                  caret.controlIndex,
                  caret.cellIndex,
                  cp,
                  sOff,
                  eOff,
                  jsonPayload
                ),
          onDistributionBlocked
        )
      ) {
        anyOk = true;
      }
    }
    return anyOk;
  }

  return false;
}

export function pasteContentAt(
  doc: HwpDocument,
  startPos: CursorPosition,
  html: string,
  plain: string,
  onDistributionBlocked: DistributionBlockedHandler
): CursorPosition {
  let caret = clonePos(startPos);

  if (html) {
    try {
      const resRaw =
        caret.kind === 'body'
          ? doc.pasteHtml(caret.sectionIndex, caret.paragraphIndex, caret.charOffset, html)
          : doc.pasteHtmlInCell(
              caret.sectionIndex,
              caret.parentParaIndex,
              caret.controlIndex,
              caret.cellIndex,
              caret.cellParaIndex,
              caret.charOffset,
              html
            );
      const parsed = parseJsonSafe<{ ok?: boolean; charOffset?: number }>(resRaw, {});
      if (parsed.ok) {
        if (typeof parsed.charOffset === 'number') {
          caret.charOffset = parsed.charOffset;
        }
        return caret;
      }
    } catch {
      // Fall back to plain-text paste
    }
  }

  const lines = plain.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]) {
      insertTextAt(doc, caret, lines[i], onDistributionBlocked);
      caret.charOffset += lines[i].length;
    }
    if (i < lines.length - 1) {
      const splitPos = splitParagraphAt(doc, caret, onDistributionBlocked);
      if (splitPos) {
        caret = splitPos;
      }
    }
  }
  return caret;
}
