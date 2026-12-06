import type { CursorRect, SelectionRect } from './types';

/** Create a positioned highlight with a minimum visible size. */
function highlight(rect: SelectionRect, className: string): HTMLElement {
  const el = document.createElement('div');
  el.className = className;
  el.style.left = `${rect.x}px`;
  el.style.top = `${rect.y}px`;
  el.style.width = `${Math.max(2, rect.width)}px`;
  el.style.height = `${Math.max(4, rect.height)}px`;
  return el;
}

/** Draw search, selection, and caret layers in stacking order. */
export function drawPageOverlays(
  slots: readonly { overlayEl: HTMLElement }[],
  matches: readonly SelectionRect[],
  activePage: number,
  selections: readonly SelectionRect[],
  caret: CursorRect | null
): void {
  for (const { overlayEl } of slots) overlayEl.replaceChildren();
  for (const rect of matches) {
    const className = rect.pageIndex === activePage
      ? 'hwp-search-rect hwp-search-rect-active'
      : 'hwp-search-rect';
    slots[rect.pageIndex]?.overlayEl.appendChild(highlight(rect, className));
  }
  for (const rect of selections) {
    slots[rect.pageIndex]?.overlayEl.appendChild(highlight(rect, 'hwp-selection-rect'));
  }
  if (caret && slots[caret.pageIndex]) {
    const el = document.createElement('div');
    el.className = 'hwp-caret';
    el.style.left = `${caret.x}px`;
    el.style.top = `${caret.y}px`;
    el.style.height = `${Math.max(12, caret.height)}px`;
    slots[caret.pageIndex].overlayEl.appendChild(el);
  }
}
