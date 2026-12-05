import type { HwpDocument } from './vendor/rhwp/rhwp.js';
import {
  clonePos,
  formatCursorPositionLabel,
  hasSelectionRange,
  samePos,
  type CharFormatInput
} from './cursor-utils';
import {
  applyCharFormatToSelection,
  deleteSelectionRange,
  deleteTextAt,
  getCursorRect,
  getLineInfo,
  getParaLen,
  getSelectionRects,
  hitTestToCursor,
  insertTextAt,
  mergePrevParagraph,
  pasteContentAt,
  readCellInfo,
  readCellInfoOrNull,
  readCharPropsAt,
  readParaPropsAt,
  readSelectedPlainText,
  readSelectionCharProps,
  readStyleIdAt,
  readTableDimensions,
  runEditCall,
  splitParagraphAt
} from './doc-ops';
import { parseJsonSafe } from './engine';
import { SnapshotHistory } from './history';
import { ImeInputHandler } from './ime-handler';
import { PageViewport } from './renderer';
import type {
  CharProps,
  CursorPosition,
  ParaProps,
  StyleItem,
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

export class EditorController {
  private readonly pagesEl: HTMLElement;
  private readonly viewport: PageViewport;
  private readonly imeEl: HTMLTextAreaElement;
  private readonly history = new SnapshotHistory();
  private readonly callbacks: EditorControllerCallbacks;
  private readonly ime: ImeInputHandler;

  private doc: HwpDocument | null = null;
  private editingEnabled = true;
  private caret: CursorPosition | null = null;
  private anchor: CursorPosition | null = null;
  private pendingCharFormat: CharFormatInput | null = null;
  private dragging = false;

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

    this.ime = new ImeInputHandler(imeEl, {
      getDocument: () => this.doc,
      isEditingEnabled: () => this.editingEnabled,
      getCaret: () => this.caret,
      setCaretAndAnchor: (caret, anchor) => {
        this.caret = caret;
        this.anchor = anchor;
      },
      hasSelection: () => this.hasSelection(),
      deleteSelection: (doc) => this.deleteSelection(doc),
      getPendingCharFormat: () => this.pendingCharFormat,
      pushHistory: (doc, caret, coalesceKey) => this.history.pushBeforeEdit(doc, caret, coalesceKey),
      onDistributionBlocked: () => this.callbacks.onDistributionBlocked(),
      onCompositionPreview: (doc, caret) => {
        this.viewport.syncDocumentPages(doc, this.currentPageOf(caret));
        this.refreshOverlaysAndToolbar(true);
      },
      onCompositionCommit: (caret) => {
        this.afterDocumentMutation(this.currentPageOf(caret));
      },
      onTextInserted: (caret) => {
        this.afterDocumentMutation(this.currentPageOf(caret));
      }
    });

    this.pagesEl.addEventListener('mousedown', this.handleMouseDown);
    window.addEventListener('mousemove', this.handleMouseMove);
    window.addEventListener('mouseup', this.handleMouseUp);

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
    this.ime.reset();
    if (doc) {
      this.history.syncCapacity(doc);
    }
    this.refreshOverlaysAndToolbar();
  }

  setEditingEnabled(enabled: boolean): void {
    this.editingEnabled = enabled;
    if (!enabled) {
      this.pendingCharFormat = null;
      this.ime.reset();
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

  private applyCharFormatInternal(props: CharFormatInput): void {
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

    this.pendingCharFormat = null;
    const anchor = this.anchor!;
    const caret = this.caret;
    const anyOk = applyCharFormatToSelection(
      doc,
      anchor,
      caret,
      props,
      () => this.history.pushBeforeEdit(doc, caret),
      this.callbacks.onDistributionBlocked
    );
    if (anyOk) {
      const dirtyFromPage = Math.min(this.currentPageOf(anchor), this.currentPageOf(caret));
      this.afterDocumentMutation(dirtyFromPage);
    }
    this.focusIme();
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
    const payload = JSON.stringify(props);
    const ok = runEditCall(
      () =>
        caret.kind === 'body'
          ? doc.applyParaFormat(caret.sectionIndex, caret.paragraphIndex, payload)
          : doc.applyParaFormatInCell(
              caret.sectionIndex,
              caret.parentParaIndex,
              caret.controlIndex,
              caret.cellIndex,
              caret.cellParaIndex,
              payload
            ),
      this.callbacks.onDistributionBlocked
    );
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
    const ok = runEditCall(
      () =>
        caret.kind === 'body'
          ? doc.applyStyle(caret.sectionIndex, caret.paragraphIndex, styleId)
          : doc.applyCellStyle(
              caret.sectionIndex,
              caret.parentParaIndex,
              caret.controlIndex,
              caret.cellIndex,
              caret.cellParaIndex,
              styleId
            ),
      this.callbacks.onDistributionBlocked
    );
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
    const info = readCellInfo(doc, caret);
    this.history.pushBeforeEdit(doc, caret);
    const ok = runEditCall(
      () =>
        doc.insertTableRow(
          caret.sectionIndex,
          caret.parentParaIndex,
          caret.controlIndex,
          info.row,
          below
        ),
      this.callbacks.onDistributionBlocked
    );
    if (ok) this.afterDocumentMutation(this.currentPageOf(caret));
    this.focusIme();
  }

  deleteTableRow(): void {
    const doc = this.doc;
    if (!doc || !this.editingEnabled || this.caret?.kind !== 'cell') return;
    const caret = this.caret;
    const dims = readTableDimensions(doc, caret);
    if (dims.rowCount <= 1) return;
    const info = readCellInfo(doc, caret);
    this.history.pushBeforeEdit(doc, caret);
    const ok = runEditCall(
      () =>
        doc.deleteTableRow(
          caret.sectionIndex,
          caret.parentParaIndex,
          caret.controlIndex,
          info.row
        ),
      this.callbacks.onDistributionBlocked
    );
    if (ok) {
      this.caret = { ...caret, cellIndex: 0, cellParaIndex: 0, charOffset: 0 };
      this.anchor = clonePos(this.caret);
      this.afterDocumentMutation(this.currentPageOf(this.caret));
    }
    this.focusIme();
  }

  insertTableCol(right: boolean): void {
    const doc = this.doc;
    if (!doc || !this.editingEnabled || this.caret?.kind !== 'cell') return;
    const caret = this.caret;
    const info = readCellInfo(doc, caret);
    this.history.pushBeforeEdit(doc, caret);
    const ok = runEditCall(
      () =>
        doc.insertTableColumn(
          caret.sectionIndex,
          caret.parentParaIndex,
          caret.controlIndex,
          info.col,
          right
        ),
      this.callbacks.onDistributionBlocked
    );
    if (ok) this.afterDocumentMutation(this.currentPageOf(caret));
    this.focusIme();
  }

  deleteTableCol(): void {
    const doc = this.doc;
    if (!doc || !this.editingEnabled || this.caret?.kind !== 'cell') return;
    const caret = this.caret;
    const dims = readTableDimensions(doc, caret);
    if (dims.colCount <= 1) return;
    const info = readCellInfo(doc, caret);
    this.history.pushBeforeEdit(doc, caret);
    const ok = runEditCall(
      () =>
        doc.deleteTableColumn(
          caret.sectionIndex,
          caret.parentParaIndex,
          caret.controlIndex,
          info.col
        ),
      this.callbacks.onDistributionBlocked
    );
    if (ok) {
      this.caret = { ...caret, cellIndex: 0, cellParaIndex: 0, charOffset: 0 };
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
    this.ime.dispose();
    this.pagesEl.removeEventListener('mousedown', this.handleMouseDown);
    window.removeEventListener('mousemove', this.handleMouseMove);
    window.removeEventListener('mouseup', this.handleMouseUp);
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

    const hit = hitTestToCursor(this.doc, coords.pageIndex, coords.x, coords.y);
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
    const hit = hitTestToCursor(this.doc, coords.pageIndex, coords.x, coords.y);
    if (!hit || samePos(hit, this.caret)) return;
    this.caret = hit;
    this.refreshOverlaysAndToolbar();
  };

  private handleMouseUp = (): void => {
    this.dragging = false;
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
    if (!this.doc) return;
    const text = readSelectedPlainText(this.doc, this.anchor, this.caret);
    if (!text) return;
    event.preventDefault();
    if (event.clipboardData) {
      event.clipboardData.setData('text/plain', text);
    } else if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text);
    }
  };

  private handleCut = (event: ClipboardEvent): void => {
    if (!this.doc) return;
    const text = readSelectedPlainText(this.doc, this.anchor, this.caret);
    if (!text) return;
    event.preventDefault();
    if (event.clipboardData) {
      event.clipboardData.setData('text/plain', text);
    }
    if (this.editingEnabled && this.caret && this.hasSelection()) {
      this.history.pushBeforeEdit(this.doc, this.caret);
      this.caret = this.deleteSelection(this.doc);
      this.anchor = clonePos(this.caret);
      this.afterDocumentMutation(this.currentPageOf(this.caret));
    }
  };

  private handlePaste = (event: ClipboardEvent): void => {
    if (this.ime.isComposing() || !this.doc || !this.editingEnabled || !this.caret) return;
    const html = event.clipboardData?.getData('text/html') ?? '';
    const plain = event.clipboardData?.getData('text/plain') ?? '';
    if (!html && !plain) return;

    event.preventDefault();
    this.history.pushBeforeEdit(this.doc, this.caret);
    if (this.hasSelection()) {
      this.caret = this.deleteSelection(this.doc);
    }

    this.caret = pasteContentAt(
      this.doc,
      this.caret,
      html,
      plain,
      this.callbacks.onDistributionBlocked
    );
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
    const next = splitParagraphAt(doc, this.caret, this.callbacks.onDistributionBlocked);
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
      const ok = deleteTextAt(
        doc,
        { ...this.caret, charOffset: nextOff },
        1,
        this.callbacks.onDistributionBlocked
      );
      if (ok) {
        this.caret.charOffset = nextOff;
        this.anchor = clonePos(this.caret);
        this.afterDocumentMutation(this.currentPageOf(this.caret));
      }
      return;
    }

    const merged = mergePrevParagraph(doc, this.caret, this.callbacks.onDistributionBlocked);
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

    const len = getParaLen(doc, this.caret);
    if (this.caret.charOffset < len) {
      const ok = deleteTextAt(doc, this.caret, 1, this.callbacks.onDistributionBlocked);
      if (ok) {
        this.anchor = clonePos(this.caret);
        this.afterDocumentMutation(this.currentPageOf(this.caret));
      }
      return;
    }

    let nextParaPos: CursorPosition | null = null;
    if (this.caret.kind === 'body') {
      if (this.caret.paragraphIndex + 1 < doc.getParagraphCount(this.caret.sectionIndex)) {
        nextParaPos = {
          ...this.caret,
          paragraphIndex: this.caret.paragraphIndex + 1,
          charOffset: 0
        };
      }
    } else {
      const cellParaCount = doc.getCellParagraphCount(
        this.caret.sectionIndex,
        this.caret.parentParaIndex,
        this.caret.controlIndex,
        this.caret.cellIndex
      );
      if (this.caret.cellParaIndex + 1 < cellParaCount) {
        nextParaPos = {
          ...this.caret,
          cellParaIndex: this.caret.cellParaIndex + 1,
          charOffset: 0
        };
      }
    }

    if (nextParaPos) {
      const merged = mergePrevParagraph(doc, nextParaPos, this.callbacks.onDistributionBlocked);
      if (merged) {
        this.caret = merged;
        this.anchor = clonePos(merged);
        this.afterDocumentMutation(this.currentPageOf(merged));
      }
    }
  }

  private handleTab(shift: boolean): void {
    const doc = this.doc;
    if (!doc || !this.caret) return;
    if (this.caret.kind === 'cell') {
      const dims = readTableDimensions(doc, this.caret);
      const total = Math.max(1, dims.cellCount);
      const nextIdx = (this.caret.cellIndex + (shift ? -1 : 1) + total) % total;
      this.caret = { ...this.caret, cellIndex: nextIdx, cellParaIndex: 0, charOffset: 0 };
      this.anchor = clonePos(this.caret);
      this.refreshOverlaysAndToolbar(true);
      return;
    }

    if (!shift) {
      this.history.pushBeforeEdit(doc, this.caret);
      if (this.hasSelection()) {
        this.caret = this.deleteSelection(doc);
      }
      if (insertTextAt(doc, this.caret, '    ', this.callbacks.onDistributionBlocked)) {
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
        next.charOffset = getParaLen(doc, next);
      } else if (next.kind === 'cell' && next.cellParaIndex > 0) {
        next.cellParaIndex -= 1;
        next.charOffset = getParaLen(doc, next);
      }
    } else if (key === 'ArrowRight') {
      const len = getParaLen(doc, next);
      if (next.charOffset < len) {
        next.charOffset += 1;
      } else if (
        next.kind === 'body' &&
        next.paragraphIndex + 1 < doc.getParagraphCount(next.sectionIndex)
      ) {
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
      const line = getLineInfo(doc, next);
      next.charOffset = key === 'Home' ? line.charStart : line.charEnd;
    } else if (key === 'ArrowUp' || key === 'ArrowDown') {
      const rect = getCursorRect(doc, next);
      if (rect) {
        const deltaY = key === 'ArrowUp' ? -Math.max(10, rect.height * 0.9) : rect.height + 6;
        const hit = hitTestToCursor(doc, rect.pageIndex, rect.x, Math.max(0, rect.y + deltaY));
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
    this.pendingCharFormat = null;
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

  private deleteSelection(doc: HwpDocument): CursorPosition {
    return deleteSelectionRange(
      doc,
      this.anchor!,
      this.caret!,
      this.callbacks.onDistributionBlocked
    );
  }

  private hasSelection(): boolean {
    return hasSelectionRange(this.anchor, this.caret);
  }

  private currentPageOf(pos: CursorPosition): number {
    if (!this.doc) return 0;
    return getCursorRect(this.doc, pos)?.pageIndex ?? 0;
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
    const caretRect = getCursorRect(this.doc, this.caret);
    const selections = getSelectionRects(this.doc, this.anchor, this.caret);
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
    if (!this.doc || !this.caret) return {};
    if (this.hasSelection() && this.anchor) {
      return readSelectionCharProps(this.doc, this.anchor, this.caret);
    }
    return readCharPropsAt(this.doc, this.caret, this.pendingCharFormat);
  }

  private formatCursorLabel(): string {
    if (!this.caret) return formatCursorPositionLabel(null);
    if (this.caret.kind === 'body') return formatCursorPositionLabel(this.caret);
    const cellInfo = this.doc ? readCellInfoOrNull(this.doc, this.caret) : null;
    return formatCursorPositionLabel(this.caret, cellInfo);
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
      paraProps: this.doc && this.caret ? readParaPropsAt(this.doc, this.caret) : {},
      styleId: this.doc && this.caret ? readStyleIdAt(this.doc, this.caret) : 0,
      cursorLabel: this.formatCursorLabel()
    });
  }

  private focusIme(): void {
    this.imeEl.focus({ preventScroll: true });
  }
}
