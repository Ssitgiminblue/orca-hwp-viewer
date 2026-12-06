import type { HwpDocument } from './vendor/rhwp/rhwp.js';
import { clonePos, type CharFormatInput } from './cursor-utils';
import { applyCharFormatSpan, deleteTextAt, insertTextAt } from './doc-ops';
import type { CursorPosition } from './types';
import { countCodePoints } from './utils';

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
  splitParagraph?(doc: HwpDocument, caret: CursorPosition): CursorPosition | null;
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
  private lastCommittedText = '';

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
    this.justEndedComposition = false;
    this.lastCommittedText = '';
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
    this.justEndedComposition = false;
    this.lastCommittedText = '';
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
      this.justEndedComposition = false;
      this.lastCommittedText = '';
      return;
    }
    const rawValue = this.imeEl.value;
    const finalText = event.data ?? rawValue ?? this.compositionText;
    const trailingText =
      event.data != null && rawValue.length > finalText.length && rawValue.startsWith(finalText)
        ? rawValue.slice(finalText.length)
        : '';

    if (finalText !== this.compositionText) {
      this.applyCompositionText(finalText);
    }
    const pending = this.host.getPendingCharFormat();
    const activeCaret = this.host.getCaret() ?? caret;
    const finalLen = countCodePoints(finalText);
    if (pending && finalLen > 0) {
      applyCharFormatSpan(
        doc,
        activeCaret,
        this.compositionStartOffset,
        finalLen,
        pending,
        this.host.onDistributionBlocked
      );
    }
    this.composing = false;
    this.compositionPrevLen = 0;
    this.compositionText = '';
    this.imeEl.value = '';
    this.justEndedComposition = true;
    this.lastCommittedText = finalText;
    queueMicrotask(() => {
      this.justEndedComposition = false;
      this.lastCommittedText = '';
    });
    this.host.onCompositionCommit(activeCaret);
    if (trailingText) {
      this.insertPlainText(trailingText, false);
    }
  };

  private applyCompositionText(text: string): void {
    const doc = this.host.getDocument();
    const caret = this.host.getCaret();
    if (!doc || !caret) return;

    const textLen = countCodePoints(text);
    if (this.compositionPrevLen > 0) {
      deleteTextAt(
        doc,
        { ...caret, charOffset: this.compositionStartOffset },
        this.compositionPrevLen,
        this.host.onDistributionBlocked
      );
    }
    let committedLen = 0;
    if (textLen > 0) {
      const inserted = insertTextAt(
        doc,
        { ...caret, charOffset: this.compositionStartOffset },
        text,
        this.host.onDistributionBlocked
      );
      if (inserted) {
        committedLen = textLen;
        const pending = this.host.getPendingCharFormat();
        if (pending) {
          applyCharFormatSpan(
            doc,
            caret,
            this.compositionStartOffset,
            textLen,
            pending,
            this.host.onDistributionBlocked
          );
        }
      }
    }
    this.compositionPrevLen = committedLen;
    this.compositionText = committedLen > 0 ? text : '';
    caret.charOffset = this.compositionStartOffset + committedLen;
    this.host.setCaretAndAnchor(caret, clonePos(caret));
    this.host.onCompositionPreview(doc, caret);
  }

  private handleInput = (event: Event): void => {
    const inputEvent = event as InputEvent;
    if (this.composing || inputEvent.isComposing) return;

    const inputType = inputEvent.inputType ?? '';
    if (inputType === 'insertFromComposition' || inputType === 'insertCompositionText') {
      this.imeEl.value = '';
      this.justEndedComposition = false;
      this.lastCommittedText = '';
      return;
    }

    const rawValue = this.imeEl.value;
    this.imeEl.value = '';
    const text = rawValue || (inputType === 'insertText' ? (inputEvent.data ?? '') : '');

    if (this.justEndedComposition) {
      this.justEndedComposition = false;
      const committed = this.lastCommittedText;
      this.lastCommittedText = '';
      if (
        inputType !== 'insertText' &&
        inputType !== 'insertLineBreak' &&
        (!text || text === committed)
      ) {
        return;
      }
    }

    const isLineBreak = inputType === 'insertLineBreak' || inputType === 'insertParagraph';
    this.insertPlainText(text || (isLineBreak ? '\n' : ''), isLineBreak);
  };

  private insertPlainText(rawText: string, forceLineBreak: boolean): void {
    const doc = this.host.getDocument();
    const initialCaret = this.host.getCaret();
    if ((!rawText && !forceLineBreak) || !doc || !this.host.isEditingEnabled() || !initialCaret) {
      return;
    }

    this.host.pushHistory(doc, initialCaret, 'typing');
    let caret: CursorPosition = this.host.hasSelection()
      ? this.host.deleteSelection(doc)
      : initialCaret;

    const segments = rawText.split(/\r\n|\r|\n/);
    const pending = this.host.getPendingCharFormat();
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i];
      if (segment.length > 0) {
        const insertStart = caret.charOffset;
        if (!insertTextAt(doc, caret, segment, this.host.onDistributionBlocked)) {
          return;
        }
        const segLen = countCodePoints(segment);
        caret.charOffset = insertStart + segLen;
        if (pending) {
          applyCharFormatSpan(
            doc,
            caret,
            insertStart,
            segLen,
            pending,
            this.host.onDistributionBlocked
          );
        }
      }
      if (i < segments.length - 1) {
        const nextPos: CursorPosition | null = this.host.splitParagraph?.(doc, caret) ?? null;
        if (!nextPos) break;
        caret = nextPos;
      }
    }

    this.host.setCaretAndAnchor(caret, clonePos(caret));
    this.host.onTextInserted(caret);
  }
}
