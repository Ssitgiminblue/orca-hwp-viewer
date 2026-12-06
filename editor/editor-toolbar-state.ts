import type { HwpDocument } from './vendor/rhwp/rhwp.js';
import type { CursorPosition, CharProps, ParaProps } from './types';
import { formatCursorPositionLabel, hasSelectionRange, type CharFormatInput } from './cursor-utils';
import { readCellInfoOrNull, readCharPropsAt, readSelectionCharProps } from './doc-query';

export interface ToolbarState {
  hasCaret: boolean;
  hasSelection: boolean;
  inTable: boolean;
  canUndo: boolean;
  canRedo: boolean;
  editingEnabled: boolean;
  charProps: CharProps;
  paraProps: ParaProps;
  styleId: number;
  cursorLabel: string;
}

export interface EditorControllerCallbacks {
  onMutated: (dirtyFromPage: number) => void;
  onToolbarStateChange: (state: ToolbarState) => void;
  onDistributionBlocked: () => void;
  onOpenFind: (withReplace: boolean) => void;
  onRequestFlush: () => void;
}

/** Reads the formatting reflected by the caret or the selected text. */
export function toolbarCharProps(
  doc: HwpDocument | null,
  caret: CursorPosition | null,
  anchor: CursorPosition | null,
  pending: CharFormatInput | null
): CharProps {
  if (!doc || !caret) return {};
  if (anchor && hasSelectionRange(anchor, caret)) return readSelectionCharProps(doc, anchor, caret);
  return readCharPropsAt(doc, caret, pending);
}

/** Formats the toolbar location, including row and column when known. */
export function cursorLabel(doc: HwpDocument | null, caret: CursorPosition | null): string {
  const cellInfo = doc && caret?.kind === 'cell' ? readCellInfoOrNull(doc, caret) : null;
  return formatCursorPositionLabel(caret, cellInfo);
}
