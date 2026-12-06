import type { HwpDocument } from './vendor/rhwp/rhwp.js';
import type { BodyCursor, CellCursor } from './types';
import { readCellInfo, readTableDimensions } from './doc-query';
import { runEditCall, runEditCallWithResult, type DistributionBlockedHandler } from './edit-result';

/** Creates a table and returns its first editable cell on success. */
export function insertTable(
  doc: HwpDocument,
  pos: BodyCursor,
  rows: number,
  cols: number,
  blocked: DistributionBlockedHandler
): CellCursor | null {
  const result = runEditCallWithResult<{ paraIdx?: number; controlIdx?: number }>(
    () =>
      doc.createTable(
        pos.sectionIndex,
        pos.paragraphIndex,
        pos.charOffset,
        Math.max(1, Math.min(20, rows)),
        Math.max(1, Math.min(12, cols))
      ),
    blocked
  );
  if (!result) return null;
  return {
    kind: 'cell',
    sectionIndex: pos.sectionIndex,
    parentParaIndex: result.paraIdx ?? pos.paragraphIndex,
    controlIndex: result.controlIdx ?? 0,
    cellIndex: 0,
    cellParaIndex: 0,
    charOffset: 0
  };
}

/** Inserts or removes a row or column. A missing direction requests removal. */
export function editTableDimension(
  doc: HwpDocument,
  pos: CellCursor,
  axis: 'row' | 'col',
  after: boolean | undefined,
  beforeEdit: () => void,
  blocked: DistributionBlockedHandler
) {
  // The structural row and column APIs accept only a top-level table address.
  if ((pos.cellPath?.length ?? 0) > 1) return 'skipped';
  if (after === undefined) {
    const dims = readTableDimensions(doc, pos);
    if ((axis === 'row' ? dims.rowCount : dims.colCount) <= 1) return 'skipped';
  }
  const info = readCellInfo(doc, pos);
  const args = [pos.sectionIndex, pos.parentParaIndex, pos.controlIndex, info[axis]] as const;
  beforeEdit();
  const ok = runEditCall(() => {
    if (axis === 'row') {
      return after === undefined ? doc.deleteTableRow(...args) : doc.insertTableRow(...args, after);
    }
    return after === undefined ? doc.deleteTableColumn(...args) : doc.insertTableColumn(...args, after);
  }, blocked);
  return ok ? 'changed' : 'failed';
}

/** Moves to the neighboring cell and wraps at either end of a table. */
export function adjacentCell(doc: HwpDocument, pos: CellCursor, backward: boolean): CellCursor {
  const count = Math.max(1, readTableDimensions(doc, pos).cellCount);
  const path = pos.cellPath;
  const current = path?.at(-1)?.cellIndex ?? pos.cellIndex;
  const cellIndex = (current + (backward ? -1 : 1) + count) % count;
  const next = { ...pos, cellParaIndex: 0, charOffset: 0 };
  if (!path || path.length <= 1) next.cellIndex = cellIndex;
  if (path?.length) {
    next.cellPath = path.map((step, i) =>
      i === path.length - 1 ? { ...step, cellIndex, cellParaIndex: 0 } : step
    );
  }
  return next;
}
