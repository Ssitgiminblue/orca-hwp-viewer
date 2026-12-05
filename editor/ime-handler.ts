import type { HwpDocument } from './vendor/rhwp/rhwp.js';
import { clonePos, type CharFormatInput } from './cursor-utils';
import { applyCharFormatSpan, deleteTextAt, insertTextAt } from './doc-ops';
import type { CursorPosition } from './types';

export interface ImeHost {
  getDocument(): HwpDocument | null;
  isEditingEnabled(): boolean;
  getCaret(): CursorPosition | null;
  setCaretAndAnchor(caret: CursorPosition, anchor: CursorPosition): void;
  hasSelection(): boolean;
  deleteSelection(doc: HwpDocument): CursorPosition;
  getPendingCharFormat(): CharFormatInput | null;
  pushHistory(doc: HwpDocument, caret: CursorPosition, coalesceKey?: string): void;
  onDistributionBlocked(): void;
  onCompositionPreview(doc: HwpDocument, caret: CursorPosition): void;
  onCompositionCommit(caret: CursorPosition): void;
  onTextInserted(caret: CursorPosition): void;
}

/**
 * Manages Korean IME composition lifecycle and non-IME text input events on the
 * hidden textarea without double-inserting committed syllables.
 */
export class ImeInputHandler {
  private readonly imeEl: HTMLTextAreaElement;
  private readonly host: ImeHost;

  private composing = false;
  private compositionStartOffset = 0;
  private compositionPrevLen = 0;
  private compositionText = '';
  private justEndedComposition = false;

  constructor(imeEl: HTMLTextAreaElement, host: ImeHost) {
    this.imeEl = imeEl;
    this.host = host;

    this.imeEl.addEventListener('compositionstart', this.handleCompositionStart);
    this.imeEl.addEventListener('compositionupdate', this.handleCompositionUpdate);
    this.imeEl.addEventListener('compositionend', this.handleCompositionEnd);
    this.imeEl.addEventListener('input', this.handleInput);
  }

  isComposing(): boolean {
    return this.composing;
  }

  reset(): void {
    this.composing = false;
    this.compositionPrevLen = 0;
    this.compositionText = '';
    this.imeEl.value = '';
  }

  dispose(): void {
    this.imeEl.removeEventListener('compositionstart', this.handleCompositionStart);
    this.imeEl.removeEventListener('compositionupdate', this.handleCompositionUpdate);
    this.imeEl.removeEventListener('compositionend', this.handleCompositionEnd);
    this.imeEl.removeEventListener('input', this.handleInput);
  }

  private handleCompositionStart = (): void => {
    const doc = this.host.getDocument();
    let caret = this.host.getCaret();
    if (!doc || !this.host.isEditingEnabled() || !caret) return;

    this.composing = true;
    this.host.pushHistory(doc, caret);
    if (this.host.hasSelection()) {
      caret = this.host.deleteSelection(doc);
      this.host.setCaretAndAnchor(caret, clonePos(caret));
    }
    this.compositionStartOffset = caret.charOffset;
    this.compositionPrevLen = 0;
    this.compositionText = '';
  };

  private handleCompositionUpdate = (event: CompositionEvent): void => {
    if (!this.composing || !this.host.getDocument() || !this.host.isEditingEnabled() || !this.host.getCaret()) {
      return;
    }
    this.applyCompositionText(event.data ?? '');
  };

  private handleCompositionEnd = (event: CompositionEvent): void => {
    const doc = this.host.getDocument();
    const caret = this.host.getCaret();
    if (!this.composing || !doc || !this.host.isEditingEnabled() || !caret) {
      this.composing = false;
      return;
    }
    const finalText = event.data ?? this.imeEl.value ?? this.compositionText;
    if (finalText !== this.compositionText) {
      this.applyCompositionText(finalText);
    }
    const pending = this.host.getPendingCharFormat();
    const activeCaret = this.host.getCaret() ?? caret;
    if (pending && finalText.length > 0) {
      applyCharFormatSpan(
        doc,
        activeCaret,
        this.compositionStartOffset,
        finalText.length,
        pending,
        this.host.onDistributionBlocked
      );
    }
    this.composing = false;
    this.compositionPrevLen = 0;
    this.compositionText = '';
    this.imeEl.value = '';
    this.justEndedComposition = true;
    queueMicrotask(() => {
      this.justEndedComposition = false;
    });
    this.host.onCompositionCommit(activeCaret);
  };

  private applyCompositionText(text: string): void {
    const doc = this.host.getDocument();
    const caret = this.host.getCaret();
    if (!doc || !caret) return;

    if (this.compositionPrevLen > 0) {
      deleteTextAt(
        doc,
        { ...caret, charOffset: this.compositionStartOffset },
        this.compositionPrevLen,
        this.host.onDistributionBlocked
      );
    }
    if (text.length > 0) {
      const inserted = insertTextAt(
        doc,
        { ...caret, charOffset: this.compositionStartOffset },
        text,
        this.host.onDistributionBlocked
      );
      const pending = this.host.getPendingCharFormat();
      if (inserted && pending) {
        applyCharFormatSpan(
          doc,
          caret,
          this.compositionStartOffset,
          text.length,
          pending,
          this.host.onDistributionBlocked
        );
      }
    }
    this.compositionPrevLen = text.length;
    this.compositionText = text;
    caret.charOffset = this.compositionStartOffset + text.length;
    this.host.setCaretAndAnchor(caret, clonePos(caret));
    this.host.onCompositionPreview(doc, caret);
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
    const doc = this.host.getDocument();
    let caret = this.host.getCaret();
    if (!text || !doc || !this.host.isEditingEnabled() || !caret) {
      return;
    }

    this.host.pushHistory(doc, caret, 'typing');
    if (this.host.hasSelection()) {
      caret = this.host.deleteSelection(doc);
    }
    const insertStart = caret.charOffset;
    const ok = insertTextAt(doc, caret, text, this.host.onDistributionBlocked);
    if (ok) {
      caret.charOffset = insertStart + text.length;
      const pending = this.host.getPendingCharFormat();
      if (pending) {
        applyCharFormatSpan(
          doc,
          caret,
          insertStart,
          text.length,
          pending,
          this.host.onDistributionBlocked
        );
      }
      this.host.setCaretAndAnchor(caret, clonePos(caret));
      this.host.onTextInserted(caret);
    }
  };
}
