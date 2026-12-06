import type { BodyCursor, CellCursor, CursorPosition } from './types';

/** Builds a path to a paragraph without changing the original hit-test path. */
export function cellPathFor(pos: CellCursor, cellParaIndex = pos.cellParaIndex) {
  const path = pos.cellPath;
  if (!path?.length) {
    return [{ controlIndex: pos.controlIndex, cellIndex: pos.cellIndex, cellParaIndex }];
  }
  return path.map((step, i) => (i === path.length - 1 ? { ...step, cellParaIndex } : step));
}

/** Routes body and table-cell paragraph operations; callers handle footnotes explicitly. */
export function atParagraph<T>(
  pos: BodyCursor | CellCursor,
  body: (section: number, para: number) => T,
  cell: (section: number, parent: number, control: number, cell: number, para: number) => T,
  nested: (section: number, parent: number, path: string) => T
): T {
  if (pos.kind === 'body') return body(pos.sectionIndex, pos.paragraphIndex);
  if ((pos.cellPath?.length ?? 0) > 1) {
    return nested(pos.sectionIndex, pos.parentParaIndex, JSON.stringify(cellPathFor(pos)));
  }
  return cell(pos.sectionIndex, pos.parentParaIndex, pos.controlIndex, pos.cellIndex, pos.cellParaIndex);
}

/** Moves within the same container and keeps the leaf path in sync. */
export function paragraphAt(pos: CursorPosition, paragraph: number, charOffset: number): CursorPosition {
  if (pos.kind === 'body') return { ...pos, paragraphIndex: paragraph, charOffset };
  if (pos.kind === 'footnote') return { ...pos, fnParaIndex: paragraph, charOffset };
  if (pos.kind === 'headerFooter') return { ...pos, hfParaIndex: paragraph, charOffset };
  const next = { ...pos, cellParaIndex: paragraph, charOffset };
  if (pos.cellPath?.length) next.cellPath = cellPathFor(pos, paragraph);
  return next;
}

export function paragraphIndex(pos: CursorPosition): number {
  if (pos.kind === 'body') return pos.paragraphIndex;
  if (pos.kind === 'footnote') return pos.fnParaIndex;
  if (pos.kind === 'headerFooter') return pos.hfParaIndex;
  return pos.cellParaIndex;
}

/** Routes a range within one cell to the direct or path-aware range API. */
export function atCellRange<T>(
  start: CellCursor,
  end: CellCursor,
  cell: (
    s: number,
    parent: number,
    control: number,
    cell: number,
    p: number,
    from: number,
    q: number,
    to: number
  ) => T,
  nested: (s: number, parent: number, path: string, p: number, from: number, q: number, to: number) => T
): T {
  const range = [start.cellParaIndex, start.charOffset, end.cellParaIndex, end.charOffset] as const;
  if ((start.cellPath?.length ?? 0) > 1) {
    return nested(
      start.sectionIndex,
      start.parentParaIndex,
      JSON.stringify(cellPathFor(start)),
      ...range
    );
  }
  return cell(start.sectionIndex, start.parentParaIndex, start.controlIndex, start.cellIndex, ...range);
}
