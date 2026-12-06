import type { HwpDocument } from './vendor/rhwp/rhwp.js';
import type { CursorPosition } from './types';
import type { PageViewport } from './renderer';
import { getCursorRect, getSelectionRects } from './doc-query';

/** Aligns the caret, selection, and IME textarea to the rendered document. */
export function refreshCaretOverlay(
  viewport: PageViewport,
  imeEl: HTMLTextAreaElement,
  doc: HwpDocument | null,
  caret: CursorPosition | null,
  anchor: CursorPosition | null,
  editingEnabled: boolean,
  scrollIntoView: boolean
): void {
  if (!doc || !caret) {
    viewport.setOverlays({ caret: null, selections: [] });
    return;
  }
  const caretRect = getCursorRect(doc, caret);
  const selections = getSelectionRects(doc, anchor, caret);
  viewport.setOverlays({
    caret: editingEnabled ? caretRect : null,
    selections
  });

  if (caretRect) {
    if (scrollIntoView) {
      viewport.scrollToPageRect(caretRect);
    }
    const box = viewport.getCaretViewportRect(caretRect);
    if (box) {
      imeEl.style.left = `${Math.round(box.left)}px`;
      imeEl.style.top = `${Math.round(box.top + box.height)}px`;
    }
  }
}
