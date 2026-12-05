import type { CellInfo, CharProps, CursorPosition, HitTestResponse } from './types';

export type CharFormatInput = Partial<CharProps> & { fontId?: number };

export function samePos(a: CursorPosition | null, b: CursorPosition | null): boolean {
  if (!a || !b || a.kind !== b.kind || a.sectionIndex !== b.sectionIndex) {
    return false;
  }
  if (a.kind === 'body' && b.kind === 'body') {
    return a.paragraphIndex === b.paragraphIndex && a.charOffset === b.charOffset;
  }
  if (a.kind === 'cell' && b.kind === 'cell') {
    return (
      a.parentParaIndex === b.parentParaIndex &&
      a.controlIndex === b.controlIndex &&
      a.cellIndex === b.cellIndex &&
      a.cellParaIndex === b.cellParaIndex &&
      a.charOffset === b.charOffset
    );
  }
  return false;
}

export function sameCell(a: CursorPosition, b: CursorPosition): boolean {
  return (
    a.kind === 'cell' &&
    b.kind === 'cell' &&
    a.sectionIndex === b.sectionIndex &&
    a.parentParaIndex === b.parentParaIndex &&
    a.controlIndex === b.controlIndex &&
    a.cellIndex === b.cellIndex
  );
}

export function orderPair(
  a: CursorPosition,
  b: CursorPosition
): { start: CursorPosition; end: CursorPosition } {
  if (a.kind === 'body' && b.kind === 'body') {
    if (
      a.sectionIndex < b.sectionIndex ||
      (a.sectionIndex === b.sectionIndex &&
        (a.paragraphIndex < b.paragraphIndex ||
          (a.paragraphIndex === b.paragraphIndex && a.charOffset <= b.charOffset)))
    ) {
      return { start: a, end: b };
    }
    return { start: b, end: a };
  }
  if (a.kind === 'cell' && b.kind === 'cell' && sameCell(a, b)) {
    if (
      a.cellParaIndex < b.cellParaIndex ||
      (a.cellParaIndex === b.cellParaIndex && a.charOffset <= b.charOffset)
    ) {
      return { start: a, end: b };
    }
    return { start: b, end: a };
  }
  return { start: a, end: b };
}

export function clonePos(p: CursorPosition): CursorPosition {
  return p.kind === 'body'
    ? { ...p }
    : { ...p, cellPath: p.cellPath ? p.cellPath.map((step) => ({ ...step })) : undefined };
}

export function clonePosOrNull(p: CursorPosition | null): CursorPosition | null {
  return p ? clonePos(p) : null;
}

export function hasSelectionRange(
  anchor: CursorPosition | null,
  caret: CursorPosition | null
): boolean {
  return Boolean(caret && anchor && !samePos(caret, anchor));
}

export function hitTestResponseToCursor(parsed: HitTestResponse | null): CursorPosition | null {
  if (!parsed) {
    return null;
  }
  if (typeof parsed.parentParaIndex === 'number') {
    return {
      kind: 'cell',
      sectionIndex: Number(parsed.sectionIndex ?? 0),
      parentParaIndex: parsed.parentParaIndex,
      controlIndex: Number(parsed.controlIndex ?? 0),
      cellIndex: Number(parsed.cellIndex ?? 0),
      cellParaIndex: Number(parsed.cellParaIndex ?? 0),
      charOffset: Number(parsed.charOffset ?? 0),
      cellPath: parsed.cellPath
    };
  }
  return {
    kind: 'body',
    sectionIndex: Number(parsed.sectionIndex ?? 0),
    paragraphIndex: Number(parsed.paragraphIndex ?? 0),
    charOffset: Number(parsed.charOffset ?? 0)
  };
}

export function buildCharFormatPayload(props: CharFormatInput): string {
  const wasmPayload: Record<string, unknown> = { ...props };
  if (typeof props.fontId === 'number') {
    delete wasmPayload.fontFamily;
  }
  return JSON.stringify(wasmPayload);
}

export function isDistributionErrorMessage(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return /배포용|distribution|읽기\s*전용|read-?only/i.test(msg);
}

export function formatCursorPositionLabel(
  caret: CursorPosition | null,
  cellInfo?: Partial<CellInfo> | null
): string {
  if (!caret) {
    return '위치 없음';
  }
  if (caret.kind === 'body') {
    return `${caret.sectionIndex + 1}구역 ${caret.paragraphIndex + 1}문단 · ${caret.charOffset}자`;
  }
  const cellLabel =
    typeof cellInfo?.row === 'number' && typeof cellInfo?.col === 'number'
      ? `표 ${cellInfo.row + 1}행 ${cellInfo.col + 1}열`
      : `${caret.cellIndex + 1}셀`;
  return `${cellLabel} · ${caret.cellParaIndex + 1}문단 ${caret.charOffset}자`;
}
