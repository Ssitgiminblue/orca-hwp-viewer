import type { HwpDocument } from './vendor/rhwp/rhwp.js';
import type { CursorPosition } from './types';
import { atParagraph, paragraphAt, paragraphIndex } from './doc-position';
import {
  getCursorRect,
  getLineInfo,
  getParaLen,
  hitTestToCursor,
  readFootnoteInfo,
  readHeaderFooterInfo
} from './doc-query';
import { clonePos } from './cursor-utils';

/** Counts paragraphs in the section, cell, footnote, or header/footer that owns this cursor. */
function paragraphCount(doc: HwpDocument, pos: CursorPosition): number {
  if (pos.kind === 'footnote') {
    const info = readFootnoteInfo(doc, pos);
    return typeof info?.paraCount === 'number' ? info.paraCount : info?.texts?.length ?? 0;
  }
  if (pos.kind === 'headerFooter') {
    return readHeaderFooterInfo(doc, pos.sectionIndex, pos.isHeader, pos.applyTo)?.paraCount ?? 0;
  }
  return atParagraph(
    pos,
    (section) => doc.getParagraphCount(section),
    (section, parent, control, cell) => doc.getCellParagraphCount(section, parent, control, cell),
    (...args) => doc.getCellParagraphCountByPath(...args)
  );
}

/** Returns the next paragraph start within the same section or cell. */
export function nextParagraphStart(doc: HwpDocument, pos: CursorPosition): CursorPosition | null {
  const index = paragraphIndex(pos) + 1;
  return index < paragraphCount(doc, pos) ? paragraphAt(pos, index, 0) : null;
}

/** Resolves a navigation key without modifying the current selection. */
export function moveCaretByKey(doc: HwpDocument, cur: CursorPosition, key: string): CursorPosition {
  const next = clonePos(cur);
  switch (key) {
    case 'ArrowLeft':
      if (next.charOffset > 0) return { ...next, charOffset: next.charOffset - 1 };
      if (paragraphIndex(next) > 0) {
        const prev = paragraphAt(next, paragraphIndex(next) - 1, 0);
        prev.charOffset = getParaLen(doc, prev);
        return prev;
      }
      break;
    case 'ArrowRight':
      if (next.charOffset < getParaLen(doc, next)) return { ...next, charOffset: next.charOffset + 1 };
      return nextParagraphStart(doc, next) ?? next;
    case 'Home':
    case 'End': {
      const line = getLineInfo(doc, next);
      return { ...next, charOffset: key === 'Home' ? line.charStart : line.charEnd };
    }
    case 'ArrowUp':
    case 'ArrowDown': {
      const rect = getCursorRect(doc, next);
      if (!rect) break;
      const dy = key === 'ArrowUp' ? -Math.max(10, rect.height * 0.9) : rect.height + 6;
      return hitTestToCursor(doc, rect.pageIndex, rect.x, Math.max(0, rect.y + dy)) ?? next;
    }
  }
  return next;
}

/** Selects the paragraphs of the current section or cell. */
export function selectCurrentContainer(doc: HwpDocument, pos: CursorPosition | null) {
  const current: CursorPosition = pos ?? {
    kind: 'body',
    sectionIndex: 0,
    paragraphIndex: 0,
    charOffset: 0
  };
  const caret = paragraphAt(current, Math.max(0, paragraphCount(doc, current) - 1), 0);
  caret.charOffset = getParaLen(doc, caret);
  return { anchor: paragraphAt(current, 0, 0), caret };
}
