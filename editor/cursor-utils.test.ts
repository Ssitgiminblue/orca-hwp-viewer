import { assert, test } from 'orca/testing';
import {
  buildCharFormatPayload,
  clonePos,
  clonePosOrNull,
  formatCursorPositionLabel,
  hasSelectionRange,
  hitTestResponseToCursor,
  isDistributionErrorMessage,
  orderPair,
  sameCell,
  samePos
} from './cursor-utils';
import type { BodyCursor, CellCursor } from './types';

test('samePos, sameCell, and hasSelectionRange compare body and cell cursors accurately', () => {
  const b1: BodyCursor = { kind: 'body', sectionIndex: 0, paragraphIndex: 1, charOffset: 2 };
  const b2: BodyCursor = { kind: 'body', sectionIndex: 0, paragraphIndex: 1, charOffset: 2 };
  const b3: BodyCursor = { kind: 'body', sectionIndex: 0, paragraphIndex: 1, charOffset: 5 };
  const c1: CellCursor = {
    kind: 'cell',
    sectionIndex: 0,
    parentParaIndex: 2,
    controlIndex: 0,
    cellIndex: 1,
    cellParaIndex: 0,
    charOffset: 3
  };
  const c2: CellCursor = { ...c1, cellParaIndex: 1, charOffset: 0 };
  const cOther: CellCursor = { ...c1, cellIndex: 2 };

  assert.equal(samePos(b1, b2), true);
  assert.equal(samePos(b1, b3), false);
  assert.equal(samePos(b1, c1), false);
  assert.equal(samePos(b1, null), false);

  assert.equal(sameCell(c1, c2), true);
  assert.equal(sameCell(c1, cOther), false);
  assert.equal(sameCell(b1, c1), false);

  assert.equal(hasSelectionRange(b1, b2), false);
  assert.equal(hasSelectionRange(b1, b3), true);
  assert.equal(hasSelectionRange(null, b3), false);
});

test('orderPair normalizes forward and backward selections in body and cell containers', () => {
  const early: BodyCursor = { kind: 'body', sectionIndex: 0, paragraphIndex: 1, charOffset: 2 };
  const late: BodyCursor = { kind: 'body', sectionIndex: 0, paragraphIndex: 3, charOffset: 0 };
  assert.deepEqual(orderPair(early, late), { start: early, end: late });
  assert.deepEqual(orderPair(late, early), { start: early, end: late });

  const cellEarly: CellCursor = {
    kind: 'cell',
    sectionIndex: 0,
    parentParaIndex: 0,
    controlIndex: 0,
    cellIndex: 2,
    cellParaIndex: 0,
    charOffset: 1
  };
  const cellLate: CellCursor = { ...cellEarly, cellParaIndex: 1, charOffset: 0 };
  assert.deepEqual(orderPair(cellLate, cellEarly), { start: cellEarly, end: cellLate });
});

test('clonePos deep-clones cellPath steps without sharing mutable references', () => {
  const original: CellCursor = {
    kind: 'cell',
    sectionIndex: 0,
    parentParaIndex: 1,
    controlIndex: 0,
    cellIndex: 0,
    cellParaIndex: 0,
    charOffset: 4,
    cellPath: [{ controlIndex: 0, cellIndex: 1, cellParaIndex: 0 }]
  };
  const copy = clonePos(original) as CellCursor;
  copy.charOffset = 9;
  copy.cellPath![0].cellIndex = 99;

  assert.equal(original.charOffset, 4);
  assert.equal(original.cellPath![0].cellIndex, 1);
  assert.equal(clonePosOrNull(null), null);
});

test('hitTestResponseToCursor maps body and cell hit-test payloads', () => {
  assert.equal(hitTestResponseToCursor(null), null);

  assert.deepEqual(
    hitTestResponseToCursor({ sectionIndex: 1, paragraphIndex: 4, charOffset: 7 }),
    { kind: 'body', sectionIndex: 1, paragraphIndex: 4, charOffset: 7 }
  );

  assert.deepEqual(
    hitTestResponseToCursor({
      sectionIndex: 0,
      paragraphIndex: 2,
      parentParaIndex: 2,
      controlIndex: 1,
      cellIndex: 3,
      cellParaIndex: 1,
      charOffset: 5,
      cellPath: [{ controlIndex: 1, cellIndex: 3, cellParaIndex: 1 }]
    }),
    {
      kind: 'cell',
      sectionIndex: 0,
      parentParaIndex: 2,
      controlIndex: 1,
      cellIndex: 3,
      cellParaIndex: 1,
      charOffset: 5,
      cellPath: [{ controlIndex: 1, cellIndex: 3, cellParaIndex: 1 }]
    }
  );
});

test('buildCharFormatPayload omits fontFamily when numeric fontId is provided', () => {
  const withId = JSON.parse(
    buildCharFormatPayload({ fontId: 4, fontFamily: '함초롬바탕', bold: true })
  ) as Record<string, unknown>;
  assert.equal(withId.fontId, 4);
  assert.equal(withId.bold, true);
  assert.equal('fontFamily' in withId, false);

  const withoutId = JSON.parse(
    buildCharFormatPayload({ fontFamily: '함초롬돋움', fontSize: 1200 })
  ) as Record<string, unknown>;
  assert.equal(withoutId.fontFamily, '함초롬돋움');
  assert.equal(withoutId.fontSize, 1200);
});

test('isDistributionErrorMessage and formatCursorPositionLabel handle edge cases', () => {
  assert.equal(isDistributionErrorMessage('배포용 문서는 편집할 수 없습니다'), true);
  assert.equal(isDistributionErrorMessage(new Error('Document is read-only')), true);
  assert.equal(isDistributionErrorMessage('network timeout'), false);

  assert.equal(formatCursorPositionLabel(null), '위치 없음');
  assert.equal(
    formatCursorPositionLabel({ kind: 'body', sectionIndex: 0, paragraphIndex: 2, charOffset: 5 }),
    '1구역 3문단 · 5자'
  );
  const cellPos: CellCursor = {
    kind: 'cell',
    sectionIndex: 0,
    parentParaIndex: 0,
    controlIndex: 0,
    cellIndex: 4,
    cellParaIndex: 1,
    charOffset: 2
  };
  assert.equal(
    formatCursorPositionLabel(cellPos, { row: 1, col: 2 }),
    '표 2행 3열 · 2문단 2자'
  );
  assert.equal(formatCursorPositionLabel(cellPos, null), '5셀 · 2문단 2자');
});
