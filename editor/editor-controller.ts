import type { HwpDocument } from './vendor/rhwp/rhwp.js';
import { parseJsonSafe } from './engine';
import { SnapshotHistory } from './history';
import { PageViewport } from './renderer';
import type {
  CellInfo,
  CharProps,
  CursorPosition,
  CursorRect,
  HitTestResponse,
  LineInfo,
  ParaProps,
  SelectionRect,
  StyleItem,
  TableDimensions,
  TextAlignment
} from './types';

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

function samePos(a: CursorPosition | null, b: CursorPosition | null): boolean {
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

function sameCell(a: CursorPosition, b: CursorPosition): boolean {
  return (
    a.kind === 'cell' &&
    b.kind === 'cell' &&
    a.sectionIndex === b.sectionIndex &&
    a.parentParaIndex === b.parentParaIndex &&
    a.controlIndex === b.controlIndex &&
    a.cellIndex === b.cellIndex
  );
}

function orderPair(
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

function clonePos(p: CursorPosition): CursorPosition {
  return p.kind === 'body'
    ? { ...p }
    : { ...p, cellPath: p.cellPath ? p.cellPath.map((step) => ({ ...step })) : undefined };
}

export class EditorController {
  private readonly pagesEl: HTMLElement;
  private readonly viewport: PageViewport;
  private readonly imeEl: HTMLTextAreaElement;
  private readonly history = new SnapshotHistory();
  private readonly callbacks: EditorControllerCallbacks;

  private doc: HwpDocument | null = null;
  private editingEnabled = true;
  private caret: CursorPosition | null = null;
  private anchor: CursorPosition | null = null;
  private pendingCharFormat: (Partial<CharProps> & { fontId?: number }) | null = null;

  private dragging = false;
  private composing = false;
  private compositionStartOffset = 0;
  private compositionPrevLen = 0;
  private compositionText = '';
  private justEndedComposition = false;

  constructor(
    pagesEl: HTMLElement,
    viewport: PageViewport,
    imeEl: HTMLTextAreaElement,
    callbacks: EditorControllerCallbacks
  ) {
    this.pagesEl = pagesEl;
    this.viewport = viewport;
    this.imeEl = imeEl;
    this.callbacks = callbacks;

    this.pagesEl.addEventListener('mousedown', this.handleMouseDown);
    window.addEventListener('mousemove', this.handleMouseMove);
    window.addEventListener('mouseup', this.handleMouseUp);

    this.imeEl.addEventListener('compositionstart', this.handleCompositionStart);
    this.imeEl.addEventListener('compositionupdate', this.handleCompositionUpdate);
    this.imeEl.addEventListener('compositionend', this.handleCompositionEnd);
    this.imeEl.addEventListener('input', this.handleInput);
    this.imeEl.addEventListener('keydown', this.handleKeyDown);
    this.imeEl.addEventListener('copy', this.handleCopy);
    this.imeEl.addEventListener('cut', this.handleCut);
    this.imeEl.addEventListener('paste', this.handlePaste);
  }

  setDocument(doc: HwpDocument | null, editingEnabled: boolean): void {
    this.history.clear(this.doc);
    this.doc = doc;
    this.editingEnabled = editingEnabled;
    this.caret = null;
    this.anchor = null;
    this.pendingCharFormat = null;
    this.composing = false;
    this.compositionPrevLen = 0;
    this.imeEl.value = '';
    if (doc) {
      this.history.syncCapacity(doc);
    }
    this.refreshOverlaysAndToolbar();
  }

  setEditingEnabled(enabled: boolean): void {
    this.editingEnabled = enabled;
    if (!enabled) {
      this.pendingCharFormat = null;
      this.composing = false;
      this.imeEl.value = '';
    }
    this.refreshOverlaysAndToolbar();
  }

  setCaretFromSearch(pos: CursorPosition, length: number): void {
    this.pendingCharFormat = null;
    this.anchor = clonePos(pos);
    const focus = clonePos(pos);
    focus.charOffset += length;
    this.caret = focus;
    this.refreshOverlaysAndToolbar(true);
  }

  jumpToParagraph(sectionIndex: number, paragraphIndex: number): void {
    this.pendingCharFormat = null;
    const pos: CursorPosition = {
      kind: 'body',
      sectionIndex,
      paragraphIndex,
      charOffset: 0
    };
    this.caret = pos;
    this.anchor = clonePos(pos);
    this.refreshOverlaysAndToolbar(true);
  }

  clearHistory(): void {
    this.history.clear(this.doc);
    this.emitToolbarState();
  }

  undo(): boolean {
    if (!this.doc || !this.editingEnabled) return false;
    const res = this.history.undo(this.doc, this.caret);
    if (!res.ok) return false;
    this.pendingCharFormat = null;
    this.caret = res.caret;
    this.anchor = res.caret ? clonePos(res.caret) : null;
    this.afterDocumentMutation(0);
    return true;
  }

  redo(): boolean {
    if (!this.doc || !this.editingEnabled) return false;
    const res = this.history.redo(this.doc, this.caret);
    if (!res.ok) return false;
    this.pendingCharFormat = null;
    this.caret = res.caret;
    this.anchor = res.caret ? clonePos(res.caret) : null;
    this.afterDocumentMutation(0);
    return true;
  }

  applyFontFamily(fontName: string): void {
    const doc = this.doc;
    if (!doc || !this.editingEnabled || !fontName) return;
    if (!this.caret) {
      this.caret = { kind: 'body', sectionIndex: 0, paragraphIndex: 0, charOffset: 0 };
      this.anchor = clonePos(this.caret);
    }
    const fontId = doc.findOrCreateFontId(fontName);
    if (fontId < 0) return;
    this.applyCharFormatInternal({ fontId, fontFamily: fontName });
  }

  applyCharFormat(props: Partial<CharProps>): void {
    this.applyCharFormatInternal(props);
  }

  private applyCharFormatInternal(props: Partial<CharProps> & { fontId?: number }): void {
    const doc = this.doc;
    if (!doc || !this.editingEnabled) return;
    if (!this.caret) {
      this.caret = { kind: 'body', sectionIndex: 0, paragraphIndex: 0, charOffset: 0 };
      this.anchor = clonePos(this.caret);
    }

    if (!this.hasSelection()) {
      this.pendingCharFormat = {
        ...(this.pendingCharFormat ?? {}),
        ...props
      };
      this.refreshOverlaysAndToolbar();
      this.focusIme();
      return;
    }

    const wasmPayload: Record<string, unknown> = { ...props };
    if (typeof props.fontId === 'number') {
      delete wasmPayload.fontFamily;
    }
    const jsonPayload = JSON.stringify(wasmPayload);

    const anchor = this.anchor!;
    const caret = this.caret;
    if (
      anchor.kind === 'body' &&
      caret.kind === 'body' &&
      anchor.sectionIndex === caret.sectionIndex
    ) {
      const { start, end } = orderPair(anchor, caret);
      const startBody = start as { paragraphIndex: number; charOffset: number };
      const endBody = end as { paragraphIndex: number; charOffset: number };
      this.history.pushBeforeEdit(doc, caret);

      let anyOk = false;
      for (let p = startBody.paragraphIndex; p <= endBody.paragraphIndex; p++) {
        const len = doc.getParagraphLength(caret.sectionIndex, p);
        const sOff = p === startBody.paragraphIndex ? startBody.charOffset : 0;
        const eOff = p === endBody.paragraphIndex ? endBody.charOffset : len;
        if (eOff <= sOff) continue;
        if (
          this.runEditCall(() =>
            doc.applyCharFormat(caret.sectionIndex, p, sOff, eOff, jsonPayload)
          )
        ) {
          anyOk = true;
        }
      }
      if (anyOk) this.afterDocumentMutation(this.currentPageOf(caret));
      this.focusIme();
      return;
    }

    if (anchor.kind === 'cell' && caret.kind === 'cell' && sameCell(anchor, caret)) {
      const { start, end } = orderPair(anchor, caret);
      const startCell = start as { cellParaIndex: number; charOffset: number };
      const endCell = end as { cellParaIndex: number; charOffset: number };
      this.history.pushBeforeEdit(doc, caret);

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
          this.runEditCall(() =>
            doc.applyCharFormatInCell(
              caret.sectionIndex,
              caret.parentParaIndex,
              caret.controlIndex,
              caret.cellIndex,
              cp,
              sOff,
              eOff,
              jsonPayload
            )
          )
        ) {
          anyOk = true;
        }
      }
      if (anyOk) this.afterDocumentMutation(this.currentPageOf(caret));
      this.focusIme();
    }
  }

  toggleCharFlag(key: 'bold' | 'italic' | 'underline' | 'strikethrough'): void {
    const state = this.readCurrentCharProps();
    this.applyCharFormat({ [key]: !state[key] });
  }

  setAlignment(alignment: TextAlignment): void {
    this.applyParaFormat({ alignment });
  }

  setLineSpacing(lineSpacing: number): void {
    this.applyParaFormat({ lineSpacing });
  }

  applyParaFormat(props: Partial<ParaProps>): void {
    const doc = this.doc;
    if (!doc || !this.editingEnabled || !this.caret) return;

    this.history.pushBeforeEdit(doc, this.caret);
    const caret = this.caret;
    const ok = this.runEditCall(() => {
      if (caret.kind === 'body') {
        return doc.applyParaFormat(caret.sectionIndex, caret.paragraphIndex, JSON.stringify(props));
      }
      return doc.applyParaFormatInCell(
        caret.sectionIndex,
        caret.parentParaIndex,
        caret.controlIndex,
        caret.cellIndex,
        caret.cellParaIndex,
        JSON.stringify(props)
      );
    });
    if (ok) {
      this.afterDocumentMutation(this.currentPageOf(caret));
    }
    this.focusIme();
  }

  applyStyle(styleId: number): void {
    const doc = this.doc;
    if (!doc || !this.editingEnabled || !this.caret) return;

    this.history.pushBeforeEdit(doc, this.caret);
    const caret = this.caret;
    const ok = this.runEditCall(() => {
      if (caret.kind === 'body') {
        return doc.applyStyle(caret.sectionIndex, caret.paragraphIndex, styleId);
      }
      return doc.applyCellStyle(
        caret.sectionIndex,
        caret.parentParaIndex,
        caret.controlIndex,
        caret.cellIndex,
        caret.cellParaIndex,
        styleId
      );
    });
    if (ok) {
      this.afterDocumentMutation(this.currentPageOf(caret));
    }
    this.focusIme();
  }

  insertTable(rows: number, cols: number): void {
    const doc = this.doc;
    if (!doc || !this.editingEnabled) return;

    const target: CursorPosition = this.caret ?? {
      kind: 'body',
      sectionIndex: 0,
      paragraphIndex: 0,
      charOffset: 0
    };
    if (target.kind !== 'body') {
      return;
    }

    this.history.pushBeforeEdit(doc, target);
    const raw = doc.createTable(
      target.sectionIndex,
      target.paragraphIndex,
      target.charOffset,
      Math.max(1, Math.min(20, rows)),
      Math.max(1, Math.min(12, cols))
    );
    const parsed = parseJsonSafe<{ ok?: boolean; paraIdx?: number; controlIdx?: number }>(raw, {});
    if (!parsed.ok) {
      return;
    }
    const nextPos: CursorPosition = {
      kind: 'cell',
      sectionIndex: target.sectionIndex,
      parentParaIndex: parsed.paraIdx ?? target.paragraphIndex,
      controlIndex: parsed.controlIdx ?? 0,
      cellIndex: 0,
      cellParaIndex: 0,
      charOffset: 0
    };
    this.caret = nextPos;
    this.anchor = clonePos(nextPos);
    this.afterDocumentMutation(this.currentPageOf(nextPos));
    this.focusIme();
  }

  insertTableRow(below: boolean): void {
    const doc = this.doc;
    if (!doc || !this.editingEnabled || this.caret?.kind !== 'cell') return;
    const caret = this.caret;
    const info = parseJsonSafe<CellInfo>(
      doc.getCellInfo(caret.sectionIndex, caret.parentParaIndex, caret.controlIndex, caret.cellIndex),
      { row: 0, col: 0, rowSpan: 1, colSpan: 1 }
    );
    this.history.pushBeforeEdit(doc, caret);
    const ok = this.runEditCall(() =>
      doc.insertTableRow(
        caret.sectionIndex,
        caret.parentParaIndex,
        caret.controlIndex,
        info.row,
        below
      )
    );
    if (ok) this.afterDocumentMutation(this.currentPageOf(caret));
    this.focusIme();
  }

  deleteTableRow(): void {
    const doc = this.doc;
    if (!doc || !this.editingEnabled || this.caret?.kind !== 'cell') return;
    const caret = this.caret;
    const dims = parseJsonSafe<TableDimensions>(
      doc.getTableDimensions(caret.sectionIndex, caret.parentParaIndex, caret.controlIndex),
      { rowCount: 1, colCount: 1, cellCount: 1 }
    );
    if (dims.rowCount <= 1) return;
    const info = parseJsonSafe<CellInfo>(
      doc.getCellInfo(caret.sectionIndex, caret.parentParaIndex, caret.controlIndex, caret.cellIndex),
      { row: 0, col: 0, rowSpan: 1, colSpan: 1 }
    );
    this.history.pushBeforeEdit(doc, caret);
    const ok = this.runEditCall(() =>
      doc.deleteTableRow(
        caret.sectionIndex,
        caret.parentParaIndex,
        caret.controlIndex,
        info.row
      )
    );
    if (ok) {
      this.caret = {
        ...caret,
        cellIndex: 0,
        cellParaIndex: 0,
        charOffset: 0
      };
      this.anchor = clonePos(this.caret);
      this.afterDocumentMutation(this.currentPageOf(this.caret));
    }
    this.focusIme();
  }

  insertTableCol(right: boolean): void {
    const doc = this.doc;
    if (!doc || !this.editingEnabled || this.caret?.kind !== 'cell') return;
    const caret = this.caret;
    const info = parseJsonSafe<CellInfo>(
      doc.getCellInfo(caret.sectionIndex, caret.parentParaIndex, caret.controlIndex, caret.cellIndex),
      { row: 0, col: 0, rowSpan: 1, colSpan: 1 }
    );
    this.history.pushBeforeEdit(doc, caret);
    const ok = this.runEditCall(() =>
      doc.insertTableColumn(
        caret.sectionIndex,
        caret.parentParaIndex,
        caret.controlIndex,
        info.col,
        right
      )
    );
    if (ok) this.afterDocumentMutation(this.currentPageOf(caret));
    this.focusIme();
  }

  deleteTableCol(): void {
    const doc = this.doc;
    if (!doc || !this.editingEnabled || this.caret?.kind !== 'cell') return;
    const caret = this.caret;
    const dims = parseJsonSafe<TableDimensions>(
      doc.getTableDimensions(caret.sectionIndex, caret.parentParaIndex, caret.controlIndex),
      { rowCount: 1, colCount: 1, cellCount: 1 }
    );
    if (dims.colCount <= 1) return;
    const info = parseJsonSafe<CellInfo>(
      doc.getCellInfo(caret.sectionIndex, caret.parentParaIndex, caret.controlIndex, caret.cellIndex),
      { row: 0, col: 0, rowSpan: 1, colSpan: 1 }
    );
    this.history.pushBeforeEdit(doc, caret);
    const ok = this.runEditCall(() =>
      doc.deleteTableColumn(
        caret.sectionIndex,
        caret.parentParaIndex,
        caret.controlIndex,
        info.col
      )
    );
    if (ok) {
      this.caret = {
        ...caret,
        cellIndex: 0,
        cellParaIndex: 0,
        charOffset: 0
      };
      this.anchor = clonePos(this.caret);
      this.afterDocumentMutation(this.currentPageOf(this.caret));
    }
    this.focusIme();
  }

  getStyleList(): StyleItem[] {
    if (!this.doc) return [];
    return parseJsonSafe<StyleItem[]>(this.doc.getStyleList(), []);
  }

  dispose(): void {
    this.history.clear(this.doc);
    this.pagesEl.removeEventListener('mousedown', this.handleMouseDown);
    window.removeEventListener('mousemove', this.handleMouseMove);
    window.removeEventListener('mouseup', this.handleMouseUp);
    this.imeEl.removeEventListener('compositionstart', this.handleCompositionStart);
    this.imeEl.removeEventListener('compositionupdate', this.handleCompositionUpdate);
    this.imeEl.removeEventListener('compositionend', this.handleCompositionEnd);
    this.imeEl.removeEventListener('input', this.handleInput);
    this.imeEl.removeEventListener('keydown', this.handleKeyDown);
    this.imeEl.removeEventListener('copy', this.handleCopy);
    this.imeEl.removeEventListener('cut', this.handleCut);
    this.imeEl.removeEventListener('paste', this.handlePaste);
  }

  private handleMouseDown = (event: MouseEvent): void => {
    if (event.button !== 0 || !this.doc) return;
    const target = event.target as Element | null;
    if (target?.closest('a[data-external-href]')) return;

    const coords = this.viewport.clientPointToPageCoords(event.clientX, event.clientY);
    if (!coords) return;

    const hit = this.hitTestToCursor(coords.pageIndex, coords.x, coords.y);
    if (!hit) return;

    this.pendingCharFormat = null;
    if (event.shiftKey && this.anchor) {
      this.caret = hit;
    } else {
      this.anchor = clonePos(hit);
      this.caret = hit;
      this.dragging = true;
    }

    this.refreshOverlaysAndToolbar();
    this.focusIme();
    event.preventDefault();
  };

  private handleMouseMove = (event: MouseEvent): void => {
    if (!this.dragging || !this.doc) return;
    const coords = this.viewport.clientPointToPageCoords(event.clientX, event.clientY);
    if (!coords) return;
    const hit = this.hitTestToCursor(coords.pageIndex, coords.x, coords.y);
    if (!hit || samePos(hit, this.caret)) return;
    this.caret = hit;
    this.refreshOverlaysAndToolbar();
  };

  private handleMouseUp = (): void => {
    this.dragging = false;
  };

  private handleCompositionStart = (): void => {
    if (!this.doc || !this.editingEnabled || !this.caret) return;
    this.composing = true;
    this.history.pushBeforeEdit(this.doc, this.caret);
    if (this.hasSelection()) {
      this.caret = this.deleteSelection(this.doc);
      this.anchor = clonePos(this.caret);
    }
    this.compositionStartOffset = this.caret.charOffset;
    this.compositionPrevLen = 0;
    this.compositionText = '';
  };

  private handleCompositionUpdate = (event: CompositionEvent): void => {
    if (!this.composing || !this.doc || !this.editingEnabled || !this.caret) return;
    const text = event.data ?? '';
    this.applyCompositionText(text);
  };

  private handleCompositionEnd = (event: CompositionEvent): void => {
    if (!this.composing || !this.doc || !this.editingEnabled || !this.caret) {
      this.composing = false;
      return;
    }
    const finalText = event.data ?? this.imeEl.value ?? this.compositionText;
    if (finalText !== this.compositionText) {
      this.applyCompositionText(finalText);
    }
    if (this.pendingCharFormat && finalText.length > 0) {
      this.applyPendingFormat(this.doc, this.caret, this.compositionStartOffset, finalText.length);
    }
    this.composing = false;
    this.compositionPrevLen = 0;
    this.compositionText = '';
    this.imeEl.value = '';
    this.justEndedComposition = true;
    queueMicrotask(() => {
      this.justEndedComposition = false;
    });
    this.callbacks.onMutated(this.currentPageOf(this.caret));
  };

  private applyCompositionText(text: string): void {
    const doc = this.doc;
    const caret = this.caret;
    if (!doc || !caret) return;

    if (this.compositionPrevLen > 0) {
      this.deleteAt(doc, { ...caret, charOffset: this.compositionStartOffset }, this.compositionPrevLen);
    }
    if (text.length > 0) {
      this.insertAt(doc, { ...caret, charOffset: this.compositionStartOffset }, text);
    }
    this.compositionPrevLen = text.length;
    this.compositionText = text;
    caret.charOffset = this.compositionStartOffset + text.length;
    this.anchor = clonePos(caret);
    this.viewport.syncDocumentPages(doc, this.currentPageOf(caret));
    this.refreshOverlaysAndToolbar(true);
  }

  private handleInput = (): void => {
    if (this.composing) return;
    if (this.justEndedComposition) {
      this.justEndedComposition = false;
      this.imeEl.value = '';
      return;
    }
    const text = this.imeEl.value;
    this.imeEl.value = '';
    if (!text || !this.doc || !this.editingEnabled || !this.caret) {
      return;
    }

    this.history.pushBeforeEdit(this.doc, this.caret, 'typing');
    if (this.hasSelection()) {
      this.caret = this.deleteSelection(this.doc);
    }
    const insertStart = this.caret.charOffset;
    const ok = this.insertAt(this.doc, this.caret, text);
    if (ok) {
      this.caret.charOffset = insertStart + text.length;
      if (this.pendingCharFormat) {
        this.applyPendingFormat(this.doc, this.caret, insertStart, text.length);
      }
      this.anchor = clonePos(this.caret);
      this.afterDocumentMutation(this.currentPageOf(this.caret));
    }
  };

  private handleKeyDown = (event: KeyboardEvent): void => {
    // Allow OS IME composition keys to pass through untouched
    if (event.isComposing || event.keyCode === 229) {
      return;
    }

    const mod = event.metaKey || event.ctrlKey;
    const keyLower = event.key.toLowerCase();

    if (mod && keyLower === 's') {
      // Do NOT preventDefault so Orca host handles Cmd/Ctrl+S after flush
      this.callbacks.onRequestFlush();
      return;
    }
    if (mod && keyLower === 'f') {
      event.preventDefault();
      this.callbacks.onOpenFind(false);
      return;
    }
    if (mod && (keyLower === 'h' || (event.shiftKey && keyLower === 'f'))) {
      event.preventDefault();
      this.callbacks.onOpenFind(true);
      return;
    }

    if (!this.doc) return;

    if (mod && keyLower === 'z') {
      event.preventDefault();
      if (event.shiftKey) {
        this.redo();
      } else {
        this.undo();
      }
      return;
    }
    if (mod && keyLower === 'y') {
      event.preventDefault();
      this.redo();
      return;
    }
    if (mod && keyLower === 'a') {
      event.preventDefault();
      this.selectCurrentContainer();
      return;
    }
    if (mod && keyLower === 'b') {
      event.preventDefault();
      this.toggleCharFlag('bold');
      return;
    }
    if (mod && keyLower === 'i') {
      event.preventDefault();
      this.toggleCharFlag('italic');
      return;
    }
    if (mod && keyLower === 'u') {
      event.preventDefault();
      this.toggleCharFlag('underline');
      return;
    }

    if (!this.caret) return;

    if (
      event.key === 'ArrowLeft' ||
      event.key === 'ArrowRight' ||
      event.key === 'ArrowUp' ||
      event.key === 'ArrowDown' ||
      event.key === 'Home' ||
      event.key === 'End'
    ) {
      event.preventDefault();
      this.moveCaretByKey(event.key, event.shiftKey);
      return;
    }

    if (!this.editingEnabled) {
      return;
    }

    if (event.key === 'Enter') {
      event.preventDefault();
      this.handleEnter();
    } else if (event.key === 'Backspace') {
      event.preventDefault();
      this.handleBackspace();
    } else if (event.key === 'Delete') {
      event.preventDefault();
      this.handleDelete();
    } else if (event.key === 'Tab') {
      event.preventDefault();
      this.handleTab(event.shiftKey);
    }
  };

  private handleCopy = (event: ClipboardEvent): void => {
    const text = this.readSelectedPlainText();
    if (!text) return;
    event.preventDefault();
    if (event.clipboardData) {
      event.clipboardData.setData('text/plain', text);
    } else if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text);
    }
  };

  private handleCut = (event: ClipboardEvent): void => {
    const text = this.readSelectedPlainText();
    if (!text) return;
    event.preventDefault();
    if (event.clipboardData) {
      event.clipboardData.setData('text/plain', text);
    }
    if (this.doc && this.editingEnabled && this.caret && this.hasSelection()) {
      this.history.pushBeforeEdit(this.doc, this.caret);
      this.caret = this.deleteSelection(this.doc);
      this.anchor = clonePos(this.caret);
      this.afterDocumentMutation(this.currentPageOf(this.caret));
    }
  };

  private handlePaste = (event: ClipboardEvent): void => {
    if (this.composing || !this.doc || !this.editingEnabled || !this.caret) return;
    const html = event.clipboardData?.getData('text/html') ?? '';
    const plain = event.clipboardData?.getData('text/plain') ?? '';
    if (!html && !plain) return;

    event.preventDefault();
    this.history.pushBeforeEdit(this.doc, this.caret);
    if (this.hasSelection()) {
      this.caret = this.deleteSelection(this.doc);
    }

    if (html) {
      try {
        const resRaw =
          this.caret.kind === 'body'
            ? this.doc.pasteHtml(
                this.caret.sectionIndex,
                this.caret.paragraphIndex,
                this.caret.charOffset,
                html
              )
            : this.doc.pasteHtmlInCell(
                this.caret.sectionIndex,
                this.caret.parentParaIndex,
                this.caret.controlIndex,
                this.caret.cellIndex,
                this.caret.cellParaIndex,
                this.caret.charOffset,
                html
              );
        const parsed = parseJsonSafe<{ ok?: boolean; charOffset?: number }>(resRaw, {});
        if (parsed.ok) {
          if (typeof parsed.charOffset === 'number') {
            this.caret.charOffset = parsed.charOffset;
          }
          this.anchor = clonePos(this.caret);
          this.afterDocumentMutation(this.currentPageOf(this.caret));
          return;
        }
      } catch {
        // Fall back to plain-text paste
      }
    }

    const lines = plain.replace(/\r\n/g, '\n').split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (lines[i]) {
        this.insertAt(this.doc, this.caret, lines[i]);
        this.caret.charOffset += lines[i].length;
      }
      if (i < lines.length - 1) {
        const splitPos = this.splitAt(this.doc, this.caret);
        if (splitPos) {
          this.caret = splitPos;
        }
      }
    }
    this.anchor = clonePos(this.caret);
    this.afterDocumentMutation(this.currentPageOf(this.caret));
  };

  private handleEnter(): void {
    const doc = this.doc;
    if (!doc || !this.caret) return;
    this.pendingCharFormat = null;
    this.history.pushBeforeEdit(doc, this.caret);
    if (this.hasSelection()) {
      this.caret = this.deleteSelection(doc);
    }
    const next = this.splitAt(doc, this.caret);
    if (next) {
      this.caret = next;
      this.anchor = clonePos(next);
      this.afterDocumentMutation(this.currentPageOf(next));
    }
  }

  private handleBackspace(): void {
    const doc = this.doc;
    if (!doc || !this.caret) return;
    this.pendingCharFormat = null;
    this.history.pushBeforeEdit(doc, this.caret);

    if (this.hasSelection()) {
      this.caret = this.deleteSelection(doc);
      this.anchor = clonePos(this.caret);
      this.afterDocumentMutation(this.currentPageOf(this.caret));
      return;
    }

    if (this.caret.charOffset > 0) {
      const nextOff = this.caret.charOffset - 1;
      const ok = this.deleteAt(doc, { ...this.caret, charOffset: nextOff }, 1);
      if (ok) {
        this.caret.charOffset = nextOff;
        this.anchor = clonePos(this.caret);
        this.afterDocumentMutation(this.currentPageOf(this.caret));
      }
      return;
    }

    const merged = this.mergePrev(doc, this.caret);
    if (merged) {
      this.caret = merged;
      this.anchor = clonePos(merged);
      this.afterDocumentMutation(this.currentPageOf(merged));
    }
  }

  private handleDelete(): void {
    const doc = this.doc;
    if (!doc || !this.caret) return;
    this.pendingCharFormat = null;
    this.history.pushBeforeEdit(doc, this.caret);

    if (this.hasSelection()) {
      this.caret = this.deleteSelection(doc);
      this.anchor = clonePos(this.caret);
      this.afterDocumentMutation(this.currentPageOf(this.caret));
      return;
    }

    const len = this.getParaLen(doc, this.caret);
    if (this.caret.charOffset < len) {
      const ok = this.deleteAt(doc, this.caret, 1);
      if (ok) {
        this.anchor = clonePos(this.caret);
        this.afterDocumentMutation(this.currentPageOf(this.caret));
      }
      return;
    }

    if (this.caret.kind === 'body') {
      const paraCount = doc.getParagraphCount(this.caret.sectionIndex);
      if (this.caret.paragraphIndex + 1 < paraCount) {
        const merged = this.mergePrev(doc, {
          ...this.caret,
          paragraphIndex: this.caret.paragraphIndex + 1,
          charOffset: 0
        });
        if (merged) {
          this.caret = merged;
          this.anchor = clonePos(merged);
          this.afterDocumentMutation(this.currentPageOf(merged));
        }
      }
    } else {
      const cellParaCount = doc.getCellParagraphCount(
        this.caret.sectionIndex,
        this.caret.parentParaIndex,
        this.caret.controlIndex,
        this.caret.cellIndex
      );
      if (this.caret.cellParaIndex + 1 < cellParaCount) {
        const merged = this.mergePrev(doc, {
          ...this.caret,
          cellParaIndex: this.caret.cellParaIndex + 1,
          charOffset: 0
        });
        if (merged) {
          this.caret = merged;
          this.anchor = clonePos(merged);
          this.afterDocumentMutation(this.currentPageOf(merged));
        }
      }
    }
  }

  private handleTab(shift: boolean): void {
    const doc = this.doc;
    if (!doc || !this.caret) return;
    if (this.caret.kind === 'cell') {
      const dims = parseJsonSafe<TableDimensions>(
        doc.getTableDimensions(
          this.caret.sectionIndex,
          this.caret.parentParaIndex,
          this.caret.controlIndex
        ),
        { rowCount: 1, colCount: 1, cellCount: 1 }
      );
      const total = Math.max(1, dims.cellCount);
      const nextIdx = (this.caret.cellIndex + (shift ? -1 : 1) + total) % total;
      this.caret = {
        ...this.caret,
        cellIndex: nextIdx,
        cellParaIndex: 0,
        charOffset: 0
      };
      this.anchor = clonePos(this.caret);
      this.refreshOverlaysAndToolbar(true);
      return;
    }

    if (!shift) {
      this.history.pushBeforeEdit(doc, this.caret);
      if (this.hasSelection()) {
        this.caret = this.deleteSelection(doc);
      }
      if (this.insertAt(doc, this.caret, '    ')) {
        this.caret.charOffset += 4;
        this.anchor = clonePos(this.caret);
        this.afterDocumentMutation(this.currentPageOf(this.caret));
      }
    }
  }

  private moveCaretByKey(key: string, extendSelection: boolean): void {
    const doc = this.doc;
    const cur = this.caret;
    if (!doc || !cur) return;

    this.pendingCharFormat = null;
    let next = clonePos(cur);

    if (key === 'ArrowLeft') {
      if (next.charOffset > 0) {
        next.charOffset -= 1;
      } else if (next.kind === 'body' && next.paragraphIndex > 0) {
        next.paragraphIndex -= 1;
        next.charOffset = this.getParaLen(doc, next);
      } else if (next.kind === 'cell' && next.cellParaIndex > 0) {
        next.cellParaIndex -= 1;
        next.charOffset = this.getParaLen(doc, next);
      }
    } else if (key === 'ArrowRight') {
      const len = this.getParaLen(doc, next);
      if (next.charOffset < len) {
        next.charOffset += 1;
      } else if (next.kind === 'body' && next.paragraphIndex + 1 < doc.getParagraphCount(next.sectionIndex)) {
        next.paragraphIndex += 1;
        next.charOffset = 0;
      } else if (
        next.kind === 'cell' &&
        next.cellParaIndex + 1 <
          doc.getCellParagraphCount(
            next.sectionIndex,
            next.parentParaIndex,
            next.controlIndex,
            next.cellIndex
          )
      ) {
        next.cellParaIndex += 1;
        next.charOffset = 0;
      }
    } else if (key === 'Home' || key === 'End') {
      const line = this.getLineInfo(doc, next);
      next.charOffset = key === 'Home' ? line.charStart : line.charEnd;
    } else if (key === 'ArrowUp' || key === 'ArrowDown') {
      const rect = this.getCursorRect(doc, next);
      if (rect) {
        const deltaY = key === 'ArrowUp' ? -Math.max(10, rect.height * 0.9) : rect.height + 6;
        const hit = this.hitTestToCursor(rect.pageIndex, rect.x, Math.max(0, rect.y + deltaY));
        if (hit) {
          next = hit;
        }
      }
    }

    this.caret = next;
    if (!extendSelection) {
      this.anchor = clonePos(next);
    }
    this.refreshOverlaysAndToolbar(true);
  }

  private selectCurrentContainer(): void {
    const doc = this.doc;
    if (!doc) return;
    if (this.caret?.kind === 'cell') {
      const c = this.caret;
      const paraCount = Math.max(
        1,
        doc.getCellParagraphCount(c.sectionIndex, c.parentParaIndex, c.controlIndex, c.cellIndex)
      );
      const lastPara = paraCount - 1;
      const lastLen = doc.getCellParagraphLength(
        c.sectionIndex,
        c.parentParaIndex,
        c.controlIndex,
        c.cellIndex,
        lastPara
      );
      this.anchor = { ...c, cellParaIndex: 0, charOffset: 0 };
      this.caret = { ...c, cellParaIndex: lastPara, charOffset: lastLen };
      this.refreshOverlaysAndToolbar();
      return;
    }

    const sec = this.caret?.sectionIndex ?? 0;
    const paraCount = Math.max(1, doc.getParagraphCount(sec));
    const lastPara = paraCount - 1;
    const lastLen = doc.getParagraphLength(sec, lastPara);
    this.anchor = { kind: 'body', sectionIndex: sec, paragraphIndex: 0, charOffset: 0 };
    this.caret = { kind: 'body', sectionIndex: sec, paragraphIndex: lastPara, charOffset: lastLen };
    this.refreshOverlaysAndToolbar();
  }

  private hitTestToCursor(pageIndex: number, x: number, y: number): CursorPosition | null {
    if (!this.doc) return null;
    try {
      const raw = this.doc.hitTest(pageIndex, x, y);
      const parsed = parseJsonSafe<HitTestResponse | null>(raw, null);
      if (!parsed) return null;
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
    } catch {
      return null;
    }
  }

  private getParaLen(doc: HwpDocument, pos: CursorPosition): number {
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

  private getLineInfo(doc: HwpDocument, pos: CursorPosition): LineInfo {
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
      return parseJsonSafe<LineInfo>(raw, {
        lineIndex: 0,
        lineCount: 1,
        charStart: 0,
        charEnd: this.getParaLen(doc, pos)
      });
    } catch {
      return { lineIndex: 0, lineCount: 1, charStart: 0, charEnd: this.getParaLen(doc, pos) };
    }
  }

  private insertAt(doc: HwpDocument, pos: CursorPosition, text: string): boolean {
    return this.runEditCall(() => {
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
    });
  }

  private deleteAt(doc: HwpDocument, pos: CursorPosition, count: number): boolean {
    return this.runEditCall(() => {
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
    });
  }

  private splitAt(doc: HwpDocument, pos: CursorPosition): CursorPosition | null {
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
      const res = parseJsonSafe<{ ok?: boolean; paraIdx?: number; cellParaIndex?: number; error?: string }>(
        raw,
        {}
      );
      if (!res.ok) {
        this.checkDistributionError(res.error);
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
      this.checkDistributionError(error);
      return null;
    }
  }

  private mergePrev(doc: HwpDocument, pos: CursorPosition): CursorPosition | null {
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
        this.checkDistributionError(res.error);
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
      this.checkDistributionError(error);
      return null;
    }
  }

  private deleteSelection(doc: HwpDocument): CursorPosition {
    const caret = this.caret!;
    const anchor = this.anchor!;
    const { start, end } = orderPair(anchor, caret);

    if (
      start.kind === 'body' &&
      end.kind === 'body' &&
      start.sectionIndex === end.sectionIndex
    ) {
      this.runEditCall(() =>
        doc.deleteRange(
          start.sectionIndex,
          start.paragraphIndex,
          start.charOffset,
          end.paragraphIndex,
          end.charOffset
        )
      );
      return clonePos(start);
    }

    if (start.kind === 'cell' && end.kind === 'cell' && sameCell(start, end)) {
      this.runEditCall(() =>
        doc.deleteRangeInCell(
          start.sectionIndex,
          start.parentParaIndex,
          start.controlIndex,
          start.cellIndex,
          start.cellParaIndex,
          start.charOffset,
          end.cellParaIndex,
          end.charOffset
        )
      );
      return clonePos(start);
    }

    return clonePos(start);
  }

  private applyPendingFormat(
    doc: HwpDocument,
    pos: CursorPosition,
    startOffset: number,
    length: number
  ): void {
    const fmt = this.pendingCharFormat;
    if (!fmt || length <= 0) return;
    const wasmPayload: Record<string, unknown> = { ...fmt };
    if (typeof fmt.fontId === 'number') {
      delete wasmPayload.fontFamily;
    }
    const jsonPayload = JSON.stringify(wasmPayload);
    this.runEditCall(() => {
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
    });
  }

  private hasSelection(): boolean {
    return Boolean(this.caret && this.anchor && !samePos(this.caret, this.anchor));
  }

  private readSelectedPlainText(): string {
    if (!this.doc || !this.caret || !this.anchor || !this.hasSelection()) {
      return '';
    }
    const { start, end } = orderPair(this.anchor, this.caret);
    try {
      if (start.kind === 'body' && end.kind === 'body' && start.sectionIndex === end.sectionIndex) {
        const res = parseJsonSafe<{ ok?: boolean; text?: string }>(
          this.doc.copySelection(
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
          this.doc.copySelectionInCell(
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

  private getCursorRect(doc: HwpDocument, pos: CursorPosition): CursorRect | null {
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

  private getSelectionRects(doc: HwpDocument): SelectionRect[] {
    if (!this.hasSelection()) return [];
    const { start, end } = orderPair(this.anchor!, this.caret!);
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

  private currentPageOf(pos: CursorPosition): number {
    if (!this.doc) return 0;
    const rect = this.getCursorRect(this.doc, pos);
    return rect?.pageIndex ?? 0;
  }

  private afterDocumentMutation(dirtyFromPage: number): void {
    if (!this.doc) return;
    this.viewport.syncDocumentPages(this.doc, dirtyFromPage);
    this.refreshOverlaysAndToolbar(true);
    this.callbacks.onMutated(dirtyFromPage);
  }

  private refreshOverlaysAndToolbar(scrollIntoView = false): void {
    if (!this.doc || !this.caret) {
      this.viewport.setOverlays({ caret: null, selections: [] });
      this.emitToolbarState();
      return;
    }
    const caretRect = this.getCursorRect(this.doc, this.caret);
    const selections = this.getSelectionRects(this.doc);
    this.viewport.setOverlays({
      caret: this.editingEnabled ? caretRect : null,
      selections
    });

    if (caretRect) {
      if (scrollIntoView) {
        this.viewport.scrollToPageRect(caretRect);
      }
      const box = this.viewport.getCaretViewportRect(caretRect);
      if (box) {
        this.imeEl.style.left = `${Math.round(box.left)}px`;
        this.imeEl.style.top = `${Math.round(box.top + box.height)}px`;
      }
    }
    this.emitToolbarState();
  }

  private readCurrentCharProps(): CharProps {
    const doc = this.doc;
    const pos = this.caret;
    if (!doc || !pos) return {};
    try {
      const raw =
        pos.kind === 'body'
          ? doc.getCharPropertiesAt(pos.sectionIndex, pos.paragraphIndex, pos.charOffset)
          : doc.getCellCharPropertiesAt(
              pos.sectionIndex,
              pos.parentParaIndex,
              pos.controlIndex,
              pos.cellIndex,
              pos.cellParaIndex,
              pos.charOffset
            );
      return {
        ...parseJsonSafe<CharProps>(raw, {}),
        ...(this.pendingCharFormat ?? {})
      };
    } catch {
      return { ...(this.pendingCharFormat ?? {}) };
    }
  }

  private readCurrentParaProps(): ParaProps {
    const doc = this.doc;
    const pos = this.caret;
    if (!doc || !pos) return {};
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

  private readCurrentStyleId(): number {
    const doc = this.doc;
    const pos = this.caret;
    if (!doc || !pos || pos.kind !== 'body') return 0;
    try {
      const raw = doc.getStyleAt(pos.sectionIndex, pos.paragraphIndex);
      return parseJsonSafe<{ id?: number }>(raw, {}).id ?? 0;
    } catch {
      return 0;
    }
  }

  private formatCursorLabel(): string {
    if (!this.caret) return '위치 없음';
    if (this.caret.kind === 'body') {
      return `${this.caret.sectionIndex + 1}구역 ${this.caret.paragraphIndex + 1}문단 · ${this.caret.charOffset}자`;
    }
    let cellLabel = `${this.caret.cellIndex + 1}셀`;
    if (this.doc) {
      try {
        const info = JSON.parse(
          this.doc.getCellInfo(
            this.caret.sectionIndex,
            this.caret.parentParaIndex,
            this.caret.controlIndex,
            this.caret.cellIndex
          )
        ) as Partial<CellInfo>;
        if (typeof info.row === 'number' && typeof info.col === 'number') {
          cellLabel = `표 ${info.row + 1}행 ${info.col + 1}열`;
        }
      } catch {
        // Keep fallback cell index label
      }
    }
    return `${cellLabel} · ${this.caret.cellParaIndex + 1}문단 ${this.caret.charOffset}자`;
  }

  private emitToolbarState(): void {
    this.callbacks.onToolbarStateChange({
      hasCaret: this.caret !== null,
      hasSelection: this.hasSelection(),
      inTable: this.caret?.kind === 'cell',
      canUndo: this.history.canUndo(),
      canRedo: this.history.canRedo(),
      editingEnabled: this.editingEnabled,
      charProps: this.readCurrentCharProps(),
      paraProps: this.readCurrentParaProps(),
      styleId: this.readCurrentStyleId(),
      cursorLabel: this.formatCursorLabel()
    });
  }

  private focusIme(): void {
    this.imeEl.focus({ preventScroll: true });
  }

  private runEditCall(fn: () => string): boolean {
    try {
      const raw = fn();
      const parsed = parseJsonSafe<{ ok?: boolean; error?: string }>(raw, { ok: true });
      if (parsed.ok === false) {
        this.checkDistributionError(parsed.error);
        return false;
      }
      return true;
    } catch (error) {
      this.checkDistributionError(error);
      return false;
    }
  }

  private checkDistributionError(error: unknown): void {
    const msg =
      error instanceof Error ? error.message : typeof error === 'string' ? error : '';
    if (/배포용|distribution|읽기\s*전용|read-?only/i.test(msg)) {
      this.callbacks.onDistributionBlocked();
    }
  }
}
