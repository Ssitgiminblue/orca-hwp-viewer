import type { HwpDocument } from './vendor/rhwp/rhwp.js';
import { parseJsonSafe } from './engine';
import type { SearchMatch, SelectionRect, TableDimensions } from './types';

interface RawReplaceAllResponse {
  ok?: boolean;
  count?: number;
}

const MAX_MATCHES = 1000;

function collectMatchesInString(
  haystack: string,
  needle: string,
  caseSensitive: boolean
): number[] {
  if (!haystack || !needle) {
    return [];
  }
  const source = caseSensitive ? haystack : haystack.toLowerCase();
  const target = caseSensitive ? needle : needle.toLowerCase();
  const offsets: number[] = [];
  let idx = 0;
  while (idx <= source.length - target.length) {
    const found = source.indexOf(target, idx);
    if (found === -1) {
      break;
    }
    offsets.push(found);
    idx = found + Math.max(1, target.length);
  }
  return offsets;
}

export function findAllMatches(
  doc: HwpDocument,
  query: string,
  caseSensitive = false
): SearchMatch[] {
  if (!query) {
    return [];
  }

  const matches: SearchMatch[] = [];
  const sectionCount = doc.getSectionCount();

  for (let s = 0; s < sectionCount; s++) {
    const paraCount = doc.getParagraphCount(s);
    for (let p = 0; p < paraCount; p++) {
      const len = doc.getParagraphLength(s, p);
      if (len > 0) {
        const text = doc.getTextRange(s, p, 0, len);
        for (const offset of collectMatchesInString(text, query, caseSensitive)) {
          matches.push({
            sectionIndex: s,
            paragraphIndex: p,
            charOffset: offset,
            length: query.length
          });
          if (matches.length >= MAX_MATCHES) {
            return matches;
          }
        }
      }

      const ctrlPositions = parseJsonSafe<unknown[]>(doc.getControlTextPositions(s, p), []);
      const ctrlCount = Array.isArray(ctrlPositions) ? ctrlPositions.length : 0;
      for (let ci = 0; ci < ctrlCount; ci++) {
        // Skip equation controls (equations also report 1x1 dimensions)
        try {
          const eqRaw = doc.getEquationProperties(s, p, ci, 0, 0);
          if (eqRaw && eqRaw.includes('script')) {
            continue;
          }
        } catch {
          // Not an equation
        }

        let dims: TableDimensions | null = null;
        try {
          const rawDims = doc.getTableDimensions(s, p, ci);
          if (!rawDims || rawDims === 'null') continue;
          dims = JSON.parse(rawDims) as TableDimensions;
        } catch {
          continue;
        }
        const cellCount = Number(dims?.cellCount ?? 0);
        if (cellCount <= 0) continue;

        for (let cellIdx = 0; cellIdx < cellCount; cellIdx++) {
          let cellParaCount = 0;
          try {
            cellParaCount = doc.getCellParagraphCount(s, p, ci, cellIdx);
          } catch {
            continue;
          }
          for (let cp = 0; cp < cellParaCount; cp++) {
            let cellLen = 0;
            try {
              cellLen = doc.getCellParagraphLength(s, p, ci, cellIdx, cp);
            } catch {
              continue;
            }
            if (cellLen <= 0) continue;
            const cellText = doc.getTextInCell(s, p, ci, cellIdx, cp, 0, cellLen);
            for (const offset of collectMatchesInString(cellText, query, caseSensitive)) {
              matches.push({
                sectionIndex: s,
                paragraphIndex: p,
                charOffset: offset,
                length: query.length,
                cellContext: {
                  parentPara: p,
                  ctrlIdx: ci,
                  cellIdx,
                  cellPara: cp
                }
              });
              if (matches.length >= MAX_MATCHES) {
                return matches;
              }
            }
          }
        }
      }
    }
  }

  return matches;
}

export function getMatchHighlightRects(doc: HwpDocument, match: SearchMatch): SelectionRect[] {
  try {
    if (match.cellContext) {
      const c = match.cellContext;
      const raw = doc.getSelectionRectsInCell(
        match.sectionIndex,
        c.parentPara,
        c.ctrlIdx,
        c.cellIdx,
        c.cellPara,
        match.charOffset,
        c.cellPara,
        match.charOffset + match.length
      );
      return parseJsonSafe<SelectionRect[]>(raw, []);
    }
    const raw = doc.getSelectionRects(
      match.sectionIndex,
      match.paragraphIndex,
      match.charOffset,
      match.paragraphIndex,
      match.charOffset + match.length
    );
    return parseJsonSafe<SelectionRect[]>(raw, []);
  } catch {
    return [];
  }
}

export function getMatchPageIndex(doc: HwpDocument, match: SearchMatch): number {
  const rects = getMatchHighlightRects(doc, match);
  if (rects.length > 0 && typeof rects[0].pageIndex === 'number') {
    return rects[0].pageIndex;
  }
  const para = match.cellContext ? match.cellContext.parentPara : match.paragraphIndex;
  const res = parseJsonSafe<{ ok?: boolean; page?: number }>(
    doc.getPageOfPosition(match.sectionIndex, para),
    {}
  );
  return typeof res.page === 'number' ? res.page : 0;
}

export function replaceMatchAt(
  doc: HwpDocument,
  match: SearchMatch,
  replacement: string
): boolean {
  try {
    if (match.cellContext) {
      const c = match.cellContext;
      doc.deleteTextInCell(
        match.sectionIndex,
        c.parentPara,
        c.ctrlIdx,
        c.cellIdx,
        c.cellPara,
        match.charOffset,
        match.length
      );
      if (replacement) {
        doc.insertTextInCell(
          match.sectionIndex,
          c.parentPara,
          c.ctrlIdx,
          c.cellIdx,
          c.cellPara,
          match.charOffset,
          replacement
        );
      }
      return true;
    }

    doc.deleteText(match.sectionIndex, match.paragraphIndex, match.charOffset, match.length);
    if (replacement) {
      doc.insertText(match.sectionIndex, match.paragraphIndex, match.charOffset, replacement);
    }
    return true;
  } catch {
    return false;
  }
}

export function replaceAllMatches(
  doc: HwpDocument,
  query: string,
  replacement: string,
  caseSensitive = false
): number {
  if (!query) {
    return 0;
  }
  const matches = findAllMatches(doc, query, caseSensitive);
  if (matches.length === 0) {
    const res = parseJsonSafe<RawReplaceAllResponse>(
      doc.replaceAll(query, replacement, caseSensitive),
      {}
    );
    return res.ok ? Number(res.count ?? 0) : 0;
  }

  let count = 0;
  for (let i = matches.length - 1; i >= 0; i--) {
    if (replaceMatchAt(doc, matches[i], replacement)) {
      count++;
    }
  }
  return count;
}
