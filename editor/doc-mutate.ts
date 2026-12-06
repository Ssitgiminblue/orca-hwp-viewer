import type { HwpDocument } from './vendor/rhwp/rhwp.js';
import type { CursorPosition, ParaProps } from './types';
import {
  buildCharFormatPayload,
  clonePos,
  orderPair,
  sameCell,
  sameFootnote,
  sameHeaderFooter,
  type CharFormatInput
} from './cursor-utils';
import { atCellRange, atParagraph, paragraphAt, paragraphIndex } from './doc-position';
import { getParaLen } from './doc-query';
import { runEditCall, runEditCallWithResult, type DistributionBlockedHandler } from './edit-result';
import { countCodePoints } from './utils';

export function insertTextAt(
  doc: HwpDocument,
  pos: CursorPosition,
  text: string,
  onDistributionBlocked: DistributionBlockedHandler
): boolean {
  if (pos.kind === 'footnote') {
    return runEditCall(
      () =>
        doc.insertTextInFootnote(
          pos.sectionIndex,
          pos.parentParaIndex,
          pos.controlIndex,
          pos.fnParaIndex,
          pos.charOffset,
          text
        ),
      onDistributionBlocked
    );
  }
  if (pos.kind === 'headerFooter') {
    return runEditCall(
      () =>
        doc.insertTextInHeaderFooter(
          pos.sectionIndex,
          pos.isHeader,
          pos.applyTo,
          pos.hfParaIndex,
          pos.charOffset,
          text
        ),
      onDistributionBlocked
    );
  }
  return runEditCall(
    () =>
      atParagraph(
        pos,
        (...args) => doc.insertText(...args, pos.charOffset, text),
        (...args) => doc.insertTextInCell(...args, pos.charOffset, text),
        (...args) => doc.insertTextInCellByPath(...args, pos.charOffset, text)
      ),
    onDistributionBlocked
  );
}

export function deleteTextAt(
  doc: HwpDocument,
  pos: CursorPosition,
  count: number,
  onDistributionBlocked: DistributionBlockedHandler
): boolean {
  if (pos.kind === 'footnote') {
    return runEditCall(
      () =>
        doc.deleteTextInFootnote(
          pos.sectionIndex,
          pos.parentParaIndex,
          pos.controlIndex,
          pos.fnParaIndex,
          pos.charOffset,
          count
        ),
      onDistributionBlocked
    );
  }
  if (pos.kind === 'headerFooter') {
    return runEditCall(
      () =>
        doc.deleteTextInHeaderFooter(
          pos.sectionIndex,
          pos.isHeader,
          pos.applyTo,
          pos.hfParaIndex,
          pos.charOffset,
          count
        ),
      onDistributionBlocked
    );
  }
  return runEditCall(
    () =>
      atParagraph(
        pos,
        (...args) => doc.deleteText(...args, pos.charOffset, count),
        (...args) => doc.deleteTextInCell(...args, pos.charOffset, count),
        (...args) => doc.deleteTextInCellByPath(...args, pos.charOffset, count)
      ),
    onDistributionBlocked
  );
}

export function splitParagraphAt(
  doc: HwpDocument,
  pos: CursorPosition,
  onDistributionBlocked: DistributionBlockedHandler
): CursorPosition | null {
  if (pos.kind === 'footnote') {
    const result = runEditCallWithResult<{ fnParaIndex?: number }>(
      () =>
        doc.splitParagraphInFootnote(
          pos.sectionIndex,
          pos.parentParaIndex,
          pos.controlIndex,
          pos.fnParaIndex,
          pos.charOffset
        ),
      onDistributionBlocked
    );
    if (!result) return null;
    return paragraphAt(pos, result.fnParaIndex ?? pos.fnParaIndex + 1, 0);
  }
  if (pos.kind === 'headerFooter') {
    const result = runEditCallWithResult<{ hfParaIndex?: number }>(
      () =>
        doc.splitParagraphInHeaderFooter(
          pos.sectionIndex,
          pos.isHeader,
          pos.applyTo,
          pos.hfParaIndex,
          pos.charOffset
        ),
      onDistributionBlocked
    );
    if (!result) return null;
    return paragraphAt(pos, result.hfParaIndex ?? pos.hfParaIndex + 1, 0);
  }
  const result = runEditCallWithResult<{
    paraIdx?: number;
    cellParaIndex?: number;
    charOffset?: number;
  }>(
    () =>
      atParagraph(
        pos,
        (...args) => doc.splitParagraph(...args, pos.charOffset),
        (...args) => doc.splitParagraphInCell(...args, pos.charOffset),
        (...args) => doc.splitParagraphInCellByPath(...args, pos.charOffset)
      ),
    onDistributionBlocked
  );
  if (!result) return null;
  const index = pos.kind === 'body' ? result.paraIdx : result.cellParaIndex;
  return paragraphAt(pos, index ?? paragraphIndex(pos) + 1, 0);
}

export function mergePrevParagraph(
  doc: HwpDocument,
  pos: CursorPosition,
  onDistributionBlocked: DistributionBlockedHandler
): CursorPosition | null {
  if (pos.kind === 'footnote') {
    if (pos.fnParaIndex === 0) return null;
    const result = runEditCallWithResult<{ fnParaIndex?: number; charOffset?: number }>(
      () =>
        doc.mergeParagraphInFootnote(
          pos.sectionIndex,
          pos.parentParaIndex,
          pos.controlIndex,
          pos.fnParaIndex
        ),
      onDistributionBlocked
    );
    if (!result) return null;
    return paragraphAt(pos, result.fnParaIndex ?? pos.fnParaIndex - 1, Number(result.charOffset ?? 0));
  }
  if (pos.kind === 'headerFooter') {
    if (pos.hfParaIndex === 0) return null;
    const result = runEditCallWithResult<{ hfParaIndex?: number; charOffset?: number }>(
      () =>
        doc.mergeParagraphInHeaderFooter(
          pos.sectionIndex,
          pos.isHeader,
          pos.applyTo,
          pos.hfParaIndex
        ),
      onDistributionBlocked
    );
    if (!result) return null;
    return paragraphAt(pos, result.hfParaIndex ?? pos.hfParaIndex - 1, Number(result.charOffset ?? 0));
  }
  if (pos.kind === 'body' && pos.paragraphIndex === 0) return null;
  if (pos.kind === 'cell' && pos.cellParaIndex === 0) return null;
  const result = runEditCallWithResult<{
    paraIdx?: number;
    cellParaIndex?: number;
    charOffset?: number;
  }>(
    () =>
      atParagraph(
        pos,
        (...args) => doc.mergeParagraph(...args),
        (...args) => doc.mergeParagraphInCell(...args),
        (...args) => doc.mergeParagraphInCellByPath(...args)
      ),
    onDistributionBlocked
  );
  if (!result) return null;
  const index = pos.kind === 'body' ? result.paraIdx : result.cellParaIndex;
  return paragraphAt(pos, index ?? paragraphIndex(pos) - 1, Number(result.charOffset ?? 0));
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
        atCellRange(
          start,
          end,
          (...args) => doc.deleteRangeInCell(...args),
          (...args) => doc.deleteRangeInCellByPath(...args)
        ),
      onDistributionBlocked
    );
    return clonePos(start);
  }

  if (start.kind === 'footnote' && end.kind === 'footnote' && sameFootnote(start, end)) {
    if (start.fnParaIndex === end.fnParaIndex) {
      if (end.charOffset > start.charOffset) {
        deleteTextAt(doc, start, end.charOffset - start.charOffset, onDistributionBlocked);
      }
      return clonePos(start);
    }

    const startTail = Math.max(0, getParaLen(doc, start) - start.charOffset);
    if (startTail > 0) {
      deleteTextAt(doc, start, startTail, onDistributionBlocked);
    }
    if (end.charOffset > 0) {
      deleteTextAt(doc, { ...end, charOffset: 0 }, end.charOffset, onDistributionBlocked);
    }
    for (let p = end.fnParaIndex - 1; p > start.fnParaIndex; p--) {
      const midPos = paragraphAt(start, p, 0);
      const midLen = getParaLen(doc, midPos);
      if (midLen > 0) {
        deleteTextAt(doc, midPos, midLen, onDistributionBlocked);
      }
    }
    for (let p = end.fnParaIndex; p > start.fnParaIndex; p--) {
      if (!mergePrevParagraph(doc, paragraphAt(start, p, 0), onDistributionBlocked)) {
        break;
      }
    }
    return clonePos(start);
  }

  if (start.kind === 'headerFooter' && end.kind === 'headerFooter' && sameHeaderFooter(start, end)) {
    runEditCall(
      () =>
        doc.replaceRangeInHeaderFooter(
          start.sectionIndex,
          start.isHeader,
          start.applyTo,
          start.hfParaIndex,
          start.charOffset,
          end.hfParaIndex,
          end.charOffset,
          ''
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
  if (length <= 0 || pos.kind === 'footnote') {
    return false;
  }
  const payload = buildCharFormatPayload(props);
  if (pos.kind === 'headerFooter') {
    return runEditCall(
      () =>
        doc.applyCharFormatInHeaderFooter(
          pos.sectionIndex,
          pos.isHeader,
          pos.applyTo,
          pos.hfParaIndex,
          startOffset,
          pos.hfParaIndex,
          startOffset + length,
          payload
        ),
      onDistributionBlocked
    );
  }
  return runEditCall(
    () =>
      atParagraph(
        pos,
        (...args) => doc.applyCharFormat(...args, startOffset, startOffset + length, payload),
        (...args) => doc.applyCharFormatInCell(...args, startOffset, startOffset + length, payload),
        (...args) => doc.applyCharFormatInCellByPath(...args, startOffset, startOffset + length, payload)
      ),
    onDistributionBlocked
  );
}

export function applyCharFormatToSelection(
  doc: HwpDocument,
  anchor: CursorPosition,
  caret: CursorPosition,
  props: CharFormatInput,
  onBeforeMutate: () => void,
  onDistributionBlocked: DistributionBlockedHandler
): boolean {
  const { start, end } = orderPair(anchor, caret);
  if (start.kind === 'headerFooter' && end.kind === 'headerFooter' && sameHeaderFooter(start, end)) {
    onBeforeMutate();
    return runEditCall(
      () =>
        doc.applyCharFormatInHeaderFooter(
          start.sectionIndex,
          start.isHeader,
          start.applyTo,
          start.hfParaIndex,
          start.charOffset,
          end.hfParaIndex,
          end.charOffset,
          buildCharFormatPayload(props)
        ),
      onDistributionBlocked
    );
  }
  if (
    !(start.kind === 'body' && end.kind === 'body' && start.sectionIndex === end.sectionIndex) &&
    !sameCell(start, end)
  )
    return false;

  onBeforeMutate();
  let anyOk = false;
  for (let i = paragraphIndex(start); i <= paragraphIndex(end); i++) {
    const pos = paragraphAt(start, i, 0);
    const from = i === paragraphIndex(start) ? start.charOffset : 0;
    const to = i === paragraphIndex(end) ? end.charOffset : getParaLen(doc, pos);
    if (applyCharFormatSpan(doc, pos, from, to - from, props, onDistributionBlocked)) anyOk = true;
  }
  return anyOk;
}

export function pasteContentAt(
  doc: HwpDocument,
  startPos: CursorPosition,
  html: string,
  plain: string,
  onDistributionBlocked: DistributionBlockedHandler
): CursorPosition {
  let caret = clonePos(startPos);

  if (html && startPos.kind !== 'footnote' && startPos.kind !== 'headerFooter') {
    let blocked = false;
    const parsed = runEditCallWithResult<{ charOffset?: number }>(
      () =>
        atParagraph(
          startPos,
          (...args) => doc.pasteHtml(...args, startPos.charOffset, html),
          (...args) => doc.pasteHtmlInCell(...args, startPos.charOffset, html),
          (...args) => doc.pasteHtmlInCellByPath(...args, startPos.charOffset, html)
        ),
      () => {
        blocked = true;
        onDistributionBlocked();
      }
    );
    if (blocked) return caret;
    if (parsed) {
      if (typeof parsed.charOffset === 'number') caret.charOffset = parsed.charOffset;
      return caret;
    }
  }

  const lines = plain.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]) {
      if (!insertTextAt(doc, caret, lines[i], onDistributionBlocked)) break;
      caret.charOffset += countCodePoints(lines[i]);
    }
    if (i < lines.length - 1) {
      const splitPos = splitParagraphAt(doc, caret, onDistributionBlocked);
      if (!splitPos) break;
      caret = splitPos;
    }
  }
  return caret;
}

/** Applies paragraph properties at a body, cell, nested cell, footnote, or header/footer cursor. */
export function applyParagraphFormat(doc: HwpDocument, pos: CursorPosition, props: Partial<ParaProps>) {
  const payload = JSON.stringify(props);
  if (pos.kind === 'footnote') {
    return doc.applyParaFormatInFootnote(
      pos.sectionIndex,
      pos.parentParaIndex,
      pos.controlIndex,
      pos.fnParaIndex,
      payload
    );
  }
  if (pos.kind === 'headerFooter') {
    return doc.applyParaFormatInHf(
      pos.sectionIndex,
      pos.isHeader,
      pos.applyTo,
      pos.hfParaIndex,
      payload
    );
  }
  return atParagraph(
    pos,
    (...args) => doc.applyParaFormat(...args, payload),
    (...args) => doc.applyParaFormatInCell(...args, payload),
    (...args) => doc.applyParaFormatInCellByPath(...args, payload)
  );
}

/** Applies a named style using the engine's body or cell style command. */
export function applyParagraphStyle(doc: HwpDocument, pos: CursorPosition, styleId: number) {
  if (pos.kind === 'footnote' || pos.kind === 'headerFooter') return '{"ok":false}';
  if (pos.kind === 'body') return doc.applyStyle(pos.sectionIndex, pos.paragraphIndex, styleId);
  return doc.applyCellStyle(
    pos.sectionIndex,
    pos.parentParaIndex,
    pos.controlIndex,
    pos.cellIndex,
    pos.cellParaIndex,
    styleId
  );
}
