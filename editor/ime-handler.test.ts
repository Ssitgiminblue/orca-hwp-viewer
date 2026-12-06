import { assert, test } from 'orca/testing';
import { ImeInputHandler } from './ime-handler';
import type { CursorPosition } from './types';
import type { HwpDocument } from './vendor/rhwp/rhwp.js';

interface FakeTextarea {
  value: string;
  listeners: Map<string, Set<(event: unknown) => void>>;
  addEventListener(type: string, fn: (event: unknown) => void): void;
  removeEventListener(type: string, fn: (event: unknown) => void): void;
  dispatch(type: string, event?: Record<string, unknown>): void;
}

function createFakeTextarea(): FakeTextarea {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  return {
    value: '',
    listeners,
    addEventListener(type, fn) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, event = {}) {
      for (const fn of listeners.get(type) ?? []) {
        fn(event);
      }
    }
  };
}

function createHarness() {
  const textarea = createFakeTextarea();
  const paragraphs: string[][] = [[]];
  let caret: CursorPosition = {
    kind: 'body',
    sectionIndex: 0,
    paragraphIndex: 0,
    charOffset: 0
  };
  let splitCount = 0;

  const doc = {
    insertText(_sec: number, para: number, offset: number, text: string) {
      const chars = paragraphs[para];
      chars.splice(offset, 0, ...Array.from(text));
      return '{"ok":true}';
    },
    deleteText(_sec: number, para: number, offset: number, count: number) {
      paragraphs[para].splice(offset, count);
      return '{"ok":true}';
    },
    splitParagraph(_sec: number, para: number, offset: number) {
      splitCount += 1;
      const tail = paragraphs[para].splice(offset);
      paragraphs.splice(para + 1, 0, tail);
      return JSON.stringify({ ok: true, paraIdx: para + 1, charOffset: 0 });
    }
  } as unknown as HwpDocument;

  const handler = new ImeInputHandler(textarea as unknown as HTMLTextAreaElement, {
    getDocument: () => doc,
    isEditingEnabled: () => true,
    getCaret: () => ({ ...caret }),
    setCaretAndAnchor: (nextCaret) => {
      caret = { ...nextCaret };
    },
    hasSelection: () => false,
    deleteSelection: () => ({ ...caret }),
    getPendingCharFormat: () => null,
    pushHistory: () => {},
    onDistributionBlocked: () => {},
    onCompositionPreview: () => {},
    onCompositionCommit: () => {},
    onTextInserted: () => {},
    splitParagraph: (_d, pos) => {
      splitCount += 1;
      const p = pos.kind === 'body' ? pos.paragraphIndex : 0;
      const tail = paragraphs[p].splice(pos.charOffset);
      paragraphs.splice(p + 1, 0, tail);
      return {
        kind: 'body',
        sectionIndex: 0,
        paragraphIndex: p + 1,
        charOffset: 0
      };
    }
  });

  const textOf = (para = 0) => paragraphs[para].join('');
  return {
    textarea,
    handler,
    getCaret: () => caret,
    getSplitCount: () => splitCount,
    textOf
  };
}

test('preserves parentheses and brackets typed immediately after Hangul compositionend', () => {
  const { textarea, handler, getCaret, textOf } = createHarness();
  try {
    // User types "("
    textarea.value = '(';
    textarea.dispatch('input', { inputType: 'insertText', data: '(', isComposing: false });

    // User composes "한" -> "글" then immediately presses ")" while composing "글"
    textarea.dispatch('compositionstart');
    textarea.value = 'ㅎ';
    textarea.dispatch('compositionupdate', { data: 'ㅎ' });
    textarea.value = '하';
    textarea.dispatch('compositionupdate', { data: '하' });
    textarea.value = '한';
    textarea.dispatch('compositionupdate', { data: '한' });
    textarea.dispatch('compositionend', { data: '한' });

    textarea.dispatch('compositionstart');
    textarea.value = 'ㄱ';
    textarea.dispatch('compositionupdate', { data: 'ㄱ' });
    textarea.value = '글';
    textarea.dispatch('compositionupdate', { data: '글' });
    textarea.dispatch('compositionend', { data: '글' });

    // Browser fires synchronous `input` for ")" before queueMicrotask runs
    textarea.value = ')';
    textarea.dispatch('input', { inputType: 'insertText', data: ')', isComposing: false });

    // Then "[" -> "대" -> "괄호" -> "]"
    textarea.value = '[';
    textarea.dispatch('input', { inputType: 'insertText', data: '[', isComposing: false });

    for (const syllable of ['대', '괄', '호']) {
      textarea.dispatch('compositionstart');
      textarea.value = syllable;
      textarea.dispatch('compositionupdate', { data: syllable });
      textarea.dispatch('compositionend', { data: syllable });
    }
    textarea.value = ']';
    textarea.dispatch('input', { inputType: 'insertText', data: ']', isComposing: false });

    assert.equal(textOf(), '(한글)[대괄호]');
    assert.equal(getCaret().charOffset, 9);
  } finally {
    handler.dispose();
  }
});

test('suppresses WebKit insertFromComposition duplicate input after compositionend', () => {
  const { textarea, handler, getCaret, textOf } = createHarness();
  try {
    textarea.dispatch('compositionstart');
    textarea.value = '한';
    textarea.dispatch('compositionupdate', { data: '한' });
    textarea.dispatch('compositionend', { data: '한' });

    textarea.value = '한';
    textarea.dispatch('input', { inputType: 'insertFromComposition', data: '한', isComposing: false });
    textarea.value = '[';
    textarea.dispatch('input', { inputType: 'insertText', data: '[', isComposing: false });

    assert.equal(textOf(), '한[');
    assert.equal(getCaret().charOffset, 2);
  } finally {
    handler.dispose();
  }
});

test('suppresses legacy empty-inputType duplicate matching committed text while keeping brackets', () => {
  const { textarea, handler, textOf } = createHarness();
  try {
    textarea.dispatch('compositionstart');
    textarea.value = '한';
    textarea.dispatch('compositionupdate', { data: '한' });
    textarea.dispatch('compositionend', { data: '한' });

    textarea.value = '한';
    textarea.dispatch('input', { inputType: '', isComposing: false });
    assert.equal(textOf(), '한');

    textarea.dispatch('compositionstart');
    textarea.value = '글';
    textarea.dispatch('compositionupdate', { data: '글' });
    textarea.dispatch('compositionend', { data: '글' });
    textarea.value = ']';
    textarea.dispatch('input', { inputType: '', isComposing: false });
    assert.equal(textOf(), '한글]');
  } finally {
    handler.dispose();
  }
});

test('preserves trailing bracket already appended in textarea value at compositionend', () => {
  const { textarea, handler, getCaret, textOf } = createHarness();
  try {
    textarea.dispatch('compositionstart');
    textarea.value = '한';
    textarea.dispatch('compositionupdate', { data: '한' });
    textarea.value = '한[';
    textarea.dispatch('compositionend', { data: '한' });

    assert.equal(textOf(), '한[');
    assert.equal(getCaret().charOffset, 2);
  } finally {
    handler.dispose();
  }
});

test('splits paragraph when Enter arrives as insertLineBreak immediately after Hangul compositionend', () => {
  const { textarea, handler, getCaret, getSplitCount, textOf } = createHarness();
  try {
    textarea.dispatch('compositionstart');
    textarea.value = '한';
    textarea.dispatch('compositionupdate', { data: '한' });
    textarea.dispatch('compositionend', { data: '한' });

    textarea.value = '\n';
    textarea.dispatch('input', { inputType: 'insertLineBreak', isComposing: false });

    assert.equal(getSplitCount(), 1);
    assert.equal(textOf(0), '한');
    assert.equal(textOf(1), '');
    assert.equal(getCaret().kind, 'body');
    if (getCaret().kind === 'body') {
      assert.equal((getCaret() as { paragraphIndex: number }).paragraphIndex, 1);
      assert.equal(getCaret().charOffset, 0);
    }
  } finally {
    handler.dispose();
  }
});

test('advances caret by Unicode scalar count when inserting astral-plane emoji', () => {
  const { textarea, handler, getCaret, textOf } = createHarness();
  try {
    textarea.value = '😀(';
    textarea.dispatch('input', { inputType: 'insertText', data: '😀(', isComposing: false });
    assert.equal(textOf(), '😀(');
    assert.equal(getCaret().charOffset, 2);
  } finally {
    handler.dispose();
  }
});
