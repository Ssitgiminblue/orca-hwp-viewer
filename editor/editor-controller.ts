import { copySelectedText } from './editor-clipboard';
import { refreshCaretOverlay } from './caret-overlay';
import { applyParagraphFormat, applyParagraphStyle } from './doc-mutate';
import { editorKeyCommand } from './editor-keyboard';
import { moveCaretByKey, nextParagraphStart, selectCurrentContainer } from './caret-navigation';
import { adjacentCell, insertTable, editTableDimension } from './table-ops';
import type { HwpDocument } from './vendor/rhwp/rhwp.js';
import { clonePos, hasSelectionRange, samePos, type CharFormatInput } from './cursor-utils';
import {
  applyCharFormatToSelection,
  deleteSelectionRange,
  deleteTextAt,
  getCursorRect,
  getParaLen,
  hitTestHeaderFooterZone,
  hitTestToCursor,
  insertTextAt,
  mergePrevParagraph,
  pasteContentAt,
  readHeaderFooterInfo,
  readParaPropsAt,
  readSelectedPlainText,
  readStyleIdAt,
  runEditCall,
  splitParagraphAt
} from './doc-ops';
import { parseJsonSafe } from './engine';
import { SnapshotHistory } from './history';
import { ImeInputHandler } from './ime-handler';
import type { PageViewport } from './renderer';
import type { CharProps, CursorPosition, ParaProps, StyleItem, TextAlignment } from './types';

export type { EditorControllerCallbacks, ToolbarState } from './editor-toolbar-state';
import { toolbarCharProps, cursorLabel, type EditorControllerCallbacks } from './editor-toolbar-state';

export class EditorController {
  private readonly history = new SnapshotHistory();
  private readonly ime: ImeInputHandler;

  private doc: HwpDocument | null = null;
  private editingEnabled = true;
  private caret: CursorPosition | null = null;
  private anchor: CursorPosition | null = null;
  private pendingCharFormat: CharFormatInput | null = null;
  private dragging = false;

  constructor(
    private readonly pagesEl: HTMLElement,
    private readonly viewport: PageViewport,
    private readonly imeEl: HTMLTextAreaElement,
    private readonly callbacks: EditorControllerCallbacks
  ) {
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
      },
      splitParagraph: (doc, caret) => splitParagraphAt(doc, caret, this.callbacks.onDistributionBlocked)
    });

    this.pagesEl.addEventListener('mousedown', this.handleMouseDown);
    this.pagesEl.addEventListener('dblclick', this.handleDoubleClick);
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

  runExternalMutation(mutate: (doc: HwpDocument) => boolean): boolean {
    const doc = this.doc;
    if (!doc || !this.editingEnabled) {
      return false;
    }
    const snapshotId = doc.saveSnapshot();
    let changed = false;
    try {
      changed = mutate(doc);
    } catch (error) {
      try {
        doc.discardSnapshot(snapshotId);
      } catch {
        // Ignore if already evicted by WASM snapshot cache
      }
      throw error;
    }
    if (!changed) {
      try {
        doc.discardSnapshot(snapshotId);
      } catch {
        // Ignore if already evicted by WASM snapshot cache
      }
      return false;
    }
    this.history.commitPreparedSnapshot(doc, snapshotId, this.caret);
    this.pendingCharFormat = null;
    this.refreshOverlaysAndToolbar(false);
    return true;
  }

  undo(): boolean {
    return this.restoreHistory('undo');
  }
  redo(): boolean {
    return this.restoreHistory('redo');
  }

  private restoreHistory(direction: 'undo' | 'redo'): boolean {
    if (!this.doc || !this.editingEnabled) return false;
    const res = this.history[direction](this.doc, this.caret);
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
    const state = toolbarCharProps(this.doc, this.caret, this.anchor, this.pendingCharFormat);
    this.applyCharFormat({ [key]: !state[key] });
  }

  setAlignment(alignment: TextAlignment): void {
    this.applyParaFormat({ alignment });
  }

  setLineSpacing(lineSpacing: number): void {
    this.applyParaFormat({ lineSpacing });
  }

  applyParaFormat(props: Partial<ParaProps>): void {
    this.applyAtCaret((doc, caret) => applyParagraphFormat(doc, caret, props));
  }

  applyStyle(styleId: number): void {
    this.applyAtCaret((doc, caret) => applyParagraphStyle(doc, caret, styleId));
  }

  private applyAtCaret(edit: (doc: HwpDocument, caret: CursorPosition) => string): void {
    const doc = this.doc;
    const caret = this.caret;
    if (!doc || !this.editingEnabled || !caret) return;
    this.history.pushBeforeEdit(doc, caret);
    if (runEditCall(() => edit(doc, caret), this.callbacks.onDistributionBlocked)) {
      this.afterDocumentMutation(this.currentPageOf(caret));
    }
    this.focusIme();
  }

  insertTable(rows: number, cols: number): void {
    const doc = this.doc;
    if (!doc || !this.editingEnabled) return;

    const target = this.caret ?? { kind: 'body', sectionIndex: 0, paragraphIndex: 0, charOffset: 0 };
    if (target.kind !== 'body') return;

    this.history.pushBeforeEdit(doc, target);
    const next = insertTable(doc, target, rows, cols, this.callbacks.onDistributionBlocked);
    if (!next) return;
    this.finishCaretEdit(next);
    this.focusIme();
  }

  insertTableRow(below: boolean): void {
    this.editTable('row', below);
  }
  deleteTableRow(): void {
    this.editTable('row');
  }
  insertTableCol(right: boolean): void {
    this.editTable('col', right);
  }
  deleteTableCol(): void {
    this.editTable('col');
  }

  private editTable(axis: 'row' | 'col', after?: boolean): void {
    const doc = this.doc;
    const caret = this.caret;
    if (!doc || !this.editingEnabled || caret?.kind !== 'cell') return;
    const saveHistory = () => this.history.pushBeforeEdit(doc, caret);
    const status = editTableDimension(doc, caret, axis, after, saveHistory, this.callbacks.onDistributionBlocked);
    if (status === 'skipped') return;
    if (status === 'changed') {
      if (after === undefined)
        this.finishCaretEdit({
          ...caret,
          cellIndex: 0,
          cellParaIndex: 0,
          charOffset: 0,
          cellPath: undefined
        });
      else this.afterDocumentMutation(this.currentPageOf(caret));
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
    this.pagesEl.removeEventListener('dblclick', this.handleDoubleClick);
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

  private handleDoubleClick = (event: MouseEvent): void => {
    if (!this.doc || !this.editingEnabled) return;
    const coords = this.viewport.clientPointToPageCoords(event.clientX, event.clientY);
    if (!coords) return;

    const zone = hitTestHeaderFooterZone(this.doc, coords.pageIndex, coords.x, coords.y);
    if (!zone || readHeaderFooterInfo(this.doc, zone.sectionIndex, zone.isHeader, zone.applyTo)) {
      return;
    }

    const doc = this.doc;
    this.history.pushBeforeEdit(doc, this.caret);
    if (
      !runEditCall(
        () => doc.createHeaderFooter(zone.sectionIndex, zone.isHeader, zone.applyTo),
        this.callbacks.onDistributionBlocked
      )
    ) {
      return;
    }
    this.pendingCharFormat = null;
    this.finishCaretEdit({
      kind: 'headerFooter',
      sectionIndex: zone.sectionIndex,
      isHeader: zone.isHeader,
      applyTo: zone.applyTo,
      hfParaIndex: 0,
      charOffset: 0,
      pageIndex: coords.pageIndex
    });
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
    const command = editorKeyCommand(event, !!this.doc, !!this.caret, this.editingEnabled);
    switch (command) {
      case 'flush':
        return this.callbacks.onRequestFlush();
      case 'find':
      case 'replace':
        return this.callbacks.onOpenFind(command === 'replace');
      case 'undo':
      case 'redo':
        this[command]();
        return;
      case 'select':
        return this.selectCurrentContainer();
      case 'bold':
      case 'italic':
      case 'underline':
        return this.toggleCharFlag(command);
      case 'move':
        return this.moveCaretByKey(event.key, event.shiftKey);
      case 'Enter':
        return this.handleEnter();
      case 'Backspace':
      case 'Delete':
        return this.deleteAdjacent(command === 'Backspace');
      case 'Tab':
        return this.handleTab(event.shiftKey);
    }
  };

  private handleCopy = (event: ClipboardEvent): void => {
    if (this.doc) copySelectedText(event, readSelectedPlainText(this.doc, this.anchor, this.caret));
  };

  private handleCut = (event: ClipboardEvent): void => {
    const doc = this.doc;
    if (!doc || !this.anchor || !this.caret) return;
    const anchor = clonePos(this.anchor);
    const caret = clonePos(this.caret);
    const text = readSelectedPlainText(doc, anchor, caret);
    copySelectedText(event, text, () => {
      if (
        this.doc !== doc ||
        !this.editingEnabled ||
        !samePos(this.anchor, anchor) ||
        !samePos(this.caret, caret)
      )
        return;
      if (!event.clipboardData && readSelectedPlainText(doc, anchor, caret) !== text) return;
      this.history.pushBeforeEdit(doc, caret);
      this.finishCaretEdit(this.deleteSelection(doc));
    });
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

    this.caret = pasteContentAt(this.doc, this.caret, html, plain, this.callbacks.onDistributionBlocked);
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
    if (next) this.finishCaretEdit(next);
  }

  private deleteAdjacent(backward: boolean): void {
    const doc = this.doc;
    const caret = this.caret;
    if (!doc || !caret) return;
    this.pendingCharFormat = null;
    this.history.pushBeforeEdit(doc, caret);
    if (this.hasSelection()) {
      this.finishCaretEdit(this.deleteSelection(doc));
      return;
    }
    if (backward ? caret.charOffset > 0 : caret.charOffset < getParaLen(doc, caret)) {
      const pos = { ...caret, charOffset: caret.charOffset - (backward ? 1 : 0) };
      if (deleteTextAt(doc, pos, 1, this.callbacks.onDistributionBlocked)) this.finishCaretEdit(pos);
      return;
    }
    const target = backward ? caret : nextParagraphStart(doc, caret);
    if (!target) return;
    const merged = mergePrevParagraph(doc, target, this.callbacks.onDistributionBlocked);
    if (merged) this.finishCaretEdit(merged);
  }

  /** Collapses the selection at the edit result and refreshes the affected page. */
  private finishCaretEdit(pos: CursorPosition): void {
    this.caret = pos;
    this.anchor = clonePos(pos);
    this.afterDocumentMutation(this.currentPageOf(pos));
  }

  private handleTab(shift: boolean): void {
    const doc = this.doc;
    if (!doc || !this.caret) return;
    if (this.caret.kind === 'cell') {
      this.caret = adjacentCell(doc, this.caret, shift);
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
    const next = moveCaretByKey(doc, cur, key);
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
    ({ caret: this.caret, anchor: this.anchor } = selectCurrentContainer(doc, this.caret));
    this.refreshOverlaysAndToolbar();
  }

  private deleteSelection(doc: HwpDocument): CursorPosition {
    return deleteSelectionRange(doc, this.anchor!, this.caret!, this.callbacks.onDistributionBlocked);
  }

  private hasSelection(): boolean {
    return hasSelectionRange(this.anchor, this.caret);
  }

  private currentPageOf(pos: CursorPosition): number {
    if (!this.doc || pos.kind === 'headerFooter') return 0;
    return getCursorRect(this.doc, pos)?.pageIndex ?? 0;
  }

  private afterDocumentMutation(dirtyFromPage: number): void {
    if (!this.doc) return;
    this.viewport.syncDocumentPages(this.doc, dirtyFromPage);
    this.refreshOverlaysAndToolbar(true);
    this.callbacks.onMutated(dirtyFromPage);
  }

  private refreshOverlaysAndToolbar(scrollIntoView = false): void {
    refreshCaretOverlay(
      this.viewport,
      this.imeEl,
      this.doc,
      this.caret,
      this.anchor,
      this.editingEnabled,
      scrollIntoView
    );
    this.emitToolbarState();
  }

  private emitToolbarState(): void {
    this.callbacks.onToolbarStateChange({
      hasCaret: this.caret !== null,
      hasSelection: this.hasSelection(),
      inTable: this.caret?.kind === 'cell',
      canUndo: this.history.canUndo(),
      canRedo: this.history.canRedo(),
      editingEnabled: this.editingEnabled,
      charProps: toolbarCharProps(this.doc, this.caret, this.anchor, this.pendingCharFormat),
      paraProps: this.doc && this.caret ? readParaPropsAt(this.doc, this.caret) : {},
      styleId: this.doc && this.caret ? readStyleIdAt(this.doc, this.caret) : 0,
      cursorLabel: cursorLabel(this.doc, this.caret)
    });
  }

  private focusIme(): void {
    this.imeEl.focus({ preventScroll: true });
  }
}
