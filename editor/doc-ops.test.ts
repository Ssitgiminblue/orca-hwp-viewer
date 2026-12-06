import { copySelectedText } from './editor-clipboard';
import { assert, test } from 'orca/testing';
import { moveCaretByKey, nextParagraphStart, selectCurrentContainer } from './caret-navigation';
import { applyCharFormatSpan, applyCharFormatToSelection, runEditCall } from './doc-ops';
import { runEditCallWithResult } from './edit-result';
import { insertTable } from './table-ops';
import type { BodyCursor, CellCursor } from './types';
import type { HwpDocument } from './vendor/rhwp/rhwp.js';

const body: BodyCursor = { kind: 'body', sectionIndex: 0, paragraphIndex: 0, charOffset: 1 };
const nested: CellCursor = {
  kind: 'cell',
  sectionIndex: 0,
  parentParaIndex: 1,
  controlIndex: 2,
  cellIndex: 0,
  cellParaIndex: 0,
  charOffset: 2,
  cellPath: [
    { controlIndex: 2, cellIndex: 0, cellParaIndex: 3 },
    { controlIndex: 1, cellIndex: 2, cellParaIndex: 0 }
  ]
};

test('edit result distinguishes valid payloads, malformed responses, and protected documents', () => {
  let blocked = 0;
  const onBlocked = () => {
    blocked++;
  };
  const result = runEditCallWithResult<{ offset: number }>(() => '{"ok":true,"offset":4}', onBlocked);
  assert.equal(result?.offset, 4);
  assert.equal(
    runEditCallWithResult(() => 'invalid', onBlocked),
    null
  );
  assert.equal(
    runEditCall(() => '', onBlocked),
    true
  );
  assert.equal(
    runEditCallWithResult(() => '{"ok":false,"error":"missing"}', onBlocked),
    null
  );
  assert.equal(blocked, 0);
  assert.equal(
    runEditCallWithResult(() => '{"ok":false,"error":"read-only"}', onBlocked),
    null
  );
  const doc = {
    createTable() {
      throw new Error('distribution');
    }
  } as unknown as HwpDocument;
  assert.equal(insertTable(doc, body, 2, 2, onBlocked), null);
  assert.equal(blocked, 2);
});

test('nested span and selection formatting send the correct leaf paragraph without changing the cursor', () => {
  const calls: unknown[] = [];
  const doc = {
    getCellParagraphLengthByPath: () => 5,
    applyCharFormatInCellByPath(
      s: number,
      parent: number,
      path: string,
      from: number,
      to: number,
      props: string
    ) {
      calls.push([s, parent, JSON.parse(path), from, to, JSON.parse(props)]);
      return '{"ok":true}';
    }
  } as unknown as HwpDocument;
  const end = { ...nested, cellParaIndex: 1, charOffset: 1 };
  const format = { bold: true };
  const blocked = () => {
    throw new Error('unexpected blocked edit');
  };
  assert.equal(applyCharFormatSpan(doc, nested, 1, 0, format, blocked), false);
  assert.equal(applyCharFormatSpan(doc, nested, 1, 2, format, blocked), true);
  let snapshots = 0;
  assert.equal(
    applyCharFormatToSelection(doc, end, nested, format, () => snapshots++, blocked),
    true
  );
  const path = nested.cellPath!;
  assert.deepEqual(calls, [
    [0, 1, path, 1, 3, format],
    [0, 1, path, 2, 5, format],
    [0, 1, [path[0], { ...path[1], cellParaIndex: 1 }], 0, 1, format]
  ]);
  assert.equal(path[1].cellParaIndex, 0);
  assert.equal(snapshots, 1);
  const adjacent = { ...end, cellPath: [path[0], { ...path[1], cellIndex: 3 }] };
  assert.equal(
    applyCharFormatToSelection(doc, nested, adjacent, format, () => snapshots++, blocked),
    false
  );
  assert.equal(snapshots, 1);
});

test('caret navigation stops at cell boundaries and keeps nested selection endpoints in sync', () => {
  const doc = {
    getCellParagraphCountByPath: () => 2,
    getCellParagraphLengthByPath: (_s: number, _p: number, path: string) =>
      JSON.parse(path)[1].cellParaIndex === 0 ? 2 : 4
  } as unknown as HwpDocument;
  const next = moveCaretByKey(doc, nested, 'ArrowRight');
  assert.equal(next.kind, 'cell');
  const expected = {
    ...nested,
    cellParaIndex: 1,
    charOffset: 0,
    cellPath: [nested.cellPath![0], { ...nested.cellPath![1], cellParaIndex: 1 }]
  };
  assert.deepEqual(next, expected);
  assert.equal(nextParagraphStart(doc, next), null);
  assert.deepEqual(moveCaretByKey(doc, next, 'ArrowLeft'), nested);
  const selection = selectCurrentContainer(doc, next);
  assert.deepEqual(selection.anchor, { ...nested, charOffset: 0 });
  assert.deepEqual(selection.caret, { ...expected, charOffset: 4 });
});

test('clipboard fallback cuts only after a successful asynchronous write', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const writes: string[] = [];
  let deny = false;
  let copies = 0;
  let prevented = 0;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      clipboard: {
        async writeText(text: string) {
          if (deny) throw new Error('denied');
          writes.push(text);
        }
      }
    }
  });
  const event = {
    preventDefault() {
      prevented++;
    }
  } as ClipboardEvent;
  try {
    copySelectedText(event, 'first', () => copies++);
    assert.equal(copies, 0);
    await Promise.resolve();
    assert.equal(copies, 1);
    deny = true;
    copySelectedText(event, 'second', () => copies++);
    await Promise.resolve();
    assert.equal(copies, 1);
    assert.deepEqual(writes, ['first']);
    assert.equal(prevented, 2);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'navigator', descriptor);
    else Reflect.deleteProperty(globalThis, 'navigator');
  }
});
